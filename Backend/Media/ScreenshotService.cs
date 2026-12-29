using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using ObsKit.NET;
using ObsKit.NET.Native.Types;
using ObsKit.NET.Video;
using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Core.Models;
using Segra.Backend.Platform;
using Segra.Backend.Games;
using Segra.Backend.Recorder;
using Segra.Backend.Shared;
using Segra.Backend.Windows.Storage;
using Serilog;

namespace Segra.Backend.Media
{
    internal sealed record Screenshot(string FileName, string FilePath, DateTime CreatedAt,
        string Title, string? Game, long FileSizeBytes, bool IsImported, string? MediaId)
    {
        public string FileSize => ContentService.FormatFileSize(FileSizeBytes);
        public string? SourceVideoId { get; init; }
        public string? SourceVideoFileName { get; init; }
        public bool HasCustomTitle { get; init; }
        public Guid? SelectionId { get; init; }
        public bool AmbiguousLink { get; init; }
        internal string? Digest { get; init; }
        internal DateTime CreatedUtc { get; init; }
    }

    internal static partial class ScreenshotService
    {
        internal const int MaxUploadBytes = 128 * 1024 * 1024;
        internal const int PngHeaderBytes = 24;
        private static readonly object _libraryLock = new();
        private static readonly SemaphoreSlim _importLock = new(1, 1);
        private static readonly char[] _invalidNameChars = Path.GetInvalidFileNameChars();
        private static readonly byte[] _pngHeader = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
        private static readonly Regex _captureName = new(
            @"^(?<game>.+) - (?<date>\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}\.\d{3}) - [0-9a-f]{8}$",
            RegexOptions.Compiled | RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
        private const string CaptureDateFormat = "yyyy-MM-dd_HH-mm-ss";
        private const string CapturesFileName = ".captures.json";
        // The key is the current relative path. During a move, keep both paths and the title until the rename commits.
        internal sealed record Capture(string? MediaId, string? Game, string? PendingPath = null, string? PendingTitle = null,
            bool Named = false, bool RenamePending = false, bool ResetNamePending = false, string? SourceVideoId = null, string? SourceVideoFileName = null,
            string? Digest = null, string? OriginalKey = null, bool? KeepLocationForMode = null);

        private static string DirectoryPath => Path.Combine(Settings.Instance.ContentFolder, FolderNames.Screenshots);
        internal const string ImportedFolderName = "Imported";
        private const string TitlesFileName = ".titles.json";
        private const string GamesFileName = ".games.json";
        private static StringComparison PathComparison =>
            OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

        internal sealed record OutputFrame(byte[] Pixels, uint Width, uint Height, bool IsHdr)
        {
            public DateTime CapturedAtUtc { get; } = DateTime.UtcNow;
        }

        internal static async Task<OutputFrame> CaptureOutputFrameAsync(uint width, uint height, bool isHdr)
        {
            var ready = new TaskCompletionSource<OutputFrame>(TaskCreationOptions.RunContinuationsAsynchronously);
            int frameClaimed = 0;
            using var subscription = Obs.SubscribeRawVideo(isHdr ? VideoFormat.P010 : VideoFormat.BGRA,
                width, height, CopyFrame, range: isHdr ? VideoRangeType.Default : VideoRangeType.Full);

            return await ready.Task.WaitAsync(TimeSpan.FromSeconds(2));

            void CopyFrame(in RawVideoFrame frame)
            {
                if (Interlocked.Exchange(ref frameClaimed, 1) != 0)
                    return;

                try
                {
                    int rowBytes = checked((int)frame.Width * (isHdr ? 2 : 4));
                    int rows = (int)frame.Height;
                    int chromaRows = isHdr ? rows / 2 : 0;
                    byte[] pixels = GC.AllocateUninitializedArray<byte>(checked(rowBytes * (rows + chromaRows)));
                    CopyPlane(in frame, 0, rows, rowBytes, pixels);
                    if (isHdr)
                        CopyPlane(in frame, 1, chromaRows, rowBytes, pixels.AsSpan(rowBytes * rows));

                    ready.TrySetResult(new OutputFrame(pixels, frame.Width, frame.Height, isHdr));
                }
                catch (Exception ex)
                {
                    ready.TrySetException(ex);
                }
            }
        }

        private static void CopyPlane(in RawVideoFrame frame, int plane, int rows, int rowBytes, Span<byte> destination)
        {
            int stride = (int)frame.GetLinesize(plane);
            var source = frame.GetPlane(plane, (uint)rows);
            if (source.IsEmpty || stride < rowBytes)
                throw new InvalidDataException("OBS returned an incomplete screenshot frame.");

            if (stride == rowBytes)
            {
                source.CopyTo(destination);
                return;
            }

            for (int y = 0; y < rows; y++)
                source.Slice(y * stride, rowBytes).CopyTo(destination.Slice(y * rowBytes, rowBytes));
        }

        internal static Task<string> SaveOutputFrameAsync(OutputFrame frame, string game) =>
            SaveAsync(game, path => EncodePngAsync(frame, path), frameTimeUtc:
                Settings.Instance.ClipUseRecordingEndTime ? frame.CapturedAtUtc : null);

        internal static async Task<Bookmark?> SavePlayerFrameAsync(Stream png, long length, string? game, CancellationToken cancellationToken,
            string? sourceVideoId = null, double? frameTime = null, string? livePath = null)
        {
            byte[] header = new byte[PngHeaderBytes];
            await png.ReadExactlyAsync(header, cancellationToken);
            uint width = BinaryPrimitives.ReadUInt32BigEndian(header.AsSpan(16));
            uint height = BinaryPrimitives.ReadUInt32BigEndian(header.AsSpan(20));
            if (!header.AsSpan(0, _pngHeader.Length).SequenceEqual(_pngHeader)
                || width == 0 || height == 0 || (ulong)width * height > 64_000_000)
            {
                throw new InvalidDataException("Invalid screenshot PNG.");
            }

            var library = AppState.Instance.Content;
            var source = library.FirstOrDefault(c => c.Id == sourceVideoId);
            // Snapshot IDs live only in the player. The recording keeps its path when it enters the library.
            bool liveSource = sourceVideoId?.StartsWith("live-", StringComparison.Ordinal) == true && !string.IsNullOrEmpty(livePath);
            Content? SavedSession() => AppState.Instance.Content.FirstOrDefault(c =>
                c.Type == Content.ContentType.Session && string.Equals(c.FilePath, livePath, PathComparison));
            var recording = AppState.Instance.Recording;
            if (liveSource)
            {
                var snapshot = MessageService.LiveContent;
                source = SavedSession() ?? (snapshot?.Id == sourceVideoId && string.Equals(snapshot?.FilePath, livePath, PathComparison)
                    ? snapshot : null) ?? new Content
                    {
                        Id = sourceVideoId!,
                        FilePath = livePath!,
                        RecordingStartedAt = string.Equals(recording?.FilePath, livePath, PathComparison)
                            ? recording?.StartTime.ToUniversalTime() : null
                    };
            }

            Task<string> SaveImage(DateTime? frameTimeUtc = null) => SaveAsync(game, async path =>
            {
                await using var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, useAsync: true);
                await file.WriteAsync(header, cancellationToken);
                await png.CopyToAsync(file, cancellationToken);
                if (file.Length != length)
                    throw new EndOfStreamException("Screenshot upload was incomplete.");
            }, source, frameTimeUtc);

            if (source == null || frameTime is not double seconds || !double.IsFinite(seconds)
                || seconds < 0 || seconds >= TimeSpan.MaxValue.TotalSeconds)
            {
                await SaveImage();
                return null;
            }

            var position = TimeSpan.FromSeconds(seconds);
            var direct = new Bookmark { Type = BookmarkType.ScreenshotSaved, Time = position };
            IEnumerable<Bookmark> FrameBookmarks(IEnumerable<Bookmark> markers, TimeSpan maxTime)
            {
                foreach (var marker in markers)
                {
                    if (source.GetReplayStart(marker) is not TimeSpan start) continue;
                    var time = start + position;
                    if (time >= TimeSpan.Zero && time <= maxTime &&
                        (marker.ClipStart is not TimeSpan from || (time >= from && time <= marker.Time)))
                        yield return new Bookmark { Type = BookmarkType.ScreenshotSaved, Time = time };
                }
            }

            bool projectReplay = source.Type == Content.ContentType.Buffer && position <= source.Duration;
            Bookmark? liveMark = null;
            if (projectReplay && recording != null)
                liveMark = FrameBookmarks(recording.GetBookmarks(), TimeSpan.MaxValue).FirstOrDefault();

            using var pending = liveSource && source.Id == sourceVideoId
                ? recording?.BeginSnapshotLink(source, direct, out _)
                : liveMark == null ? null : recording?.BeginLinkedBookmark(liveMark);
            var frameTimeUtc = Settings.Instance.ClipUseRecordingEndTime
                ? RecordedFrameTime.Resolve(source, position, library, recording) : null;
            string mediaId = await SaveImage(frameTimeUtc);
            direct.MediaId = mediaId;
            pending?.Complete(mediaId);
            if (liveSource && pending != null) source.ApplyBookmark(direct.Id, direct);
            var target = liveSource ? SavedSession() : source;
            if (target != null && (!liveSource || pending == null))
                await ContentService.AddBookmarks(target.Id, [direct]);

            if (!projectReplay) return direct;
            foreach (var session in library.Where(c => c.Type == Content.ContentType.Session))
            {
                var marks = FrameBookmarks(session.GetBookmarks(), session.Duration).ToList();
                foreach (var mark in marks)
                    mark.MediaId = mediaId;
                if (marks.Count > 0)
                    await ContentService.AddBookmarks(session.Id, marks);
            }
            return direct;
        }

        private static async Task<string> SaveAsync(string? game, Func<string, Task> writePng, Content? source = null,
            DateTime? frameTimeUtc = null)
        {
            using var work = BackgroundWork.Begin(writesLibrary: false);
            string directory = Path.GetFullPath(DirectoryPath);
            string id = Guid.NewGuid().ToString("N");
            string stem = (frameTimeUtc?.ToLocalTime() ?? DateTime.Now).ToString(CaptureDateFormat, CultureInfo.InvariantCulture);
            var capture = new Capture(id, string.IsNullOrWhiteSpace(game) ? null : game,
                SourceVideoId: source?.Id, SourceVideoFileName: Path.GetFileName(source?.FilePath));

            await WriteImageAsync(directory, writePng, tempPath =>
            {
                var titles = ReadMap<string>(directory, TitlesFileName);
                var captures = ReadMap<Capture>(directory, CapturesFileName);
                RecoverMoves(directory, captures, titles);
                var file = new FileInfo(tempPath);
                if (frameTimeUtc is DateTime recordedAt)
                {
                    file.LastWriteTimeUtc = recordedAt;
                    if (OperatingSystem.IsWindows()) file.CreationTimeUtc = recordedAt;
                }
                MoveCapture(file, directory, stem, capture, captures, titles);
                Log.Information("Screenshot saved: {FileName}", file.Name);
                if (Settings.Instance.CopyScreenshotsToClipboard)
                {
                    _ = ClipboardService.CopySavedScreenshotAsync(file.FullName);
                }
            }, nativeCapture: true);
            _ = Task.Run(() => OBSService.PlaySound("screenshot"));
            RefreshAfterFileChange();
            return id;
        }

        private static string CaptureNamePrefix(string? game)
        {
            string prefix = new string((game ?? "").Take(60)
                .Select(c => _invalidNameChars.Contains(c) || char.IsControl(c) || c == '\\' ? '_' : c).ToArray()).Trim(' ', '.');
            return prefix.Length == 0 ? "Screenshot" : prefix;
        }

        private static string GetCaptureFolder(string root, string? game) =>
            Settings.Instance.GameSubfolders ? GetGameFolder(root, game) : root;

        internal static string GetGameFolder(string root, string? game)
        {
            // Imported is reserved for pictures picked from disk, including copies of native captures.
            string folderName = StorageService.SanitizeGameNameForFolder(game?.Replace('\\', '_') ?? "Unknown");
            if (folderName.Length > 255 || (!OperatingSystem.IsWindows() && System.Text.Encoding.UTF8.GetByteCount(folderName) > 255))
                folderName = CaptureNamePrefix(folderName);
            if (string.Equals(folderName, ImportedFolderName, PathComparison))
                folderName += " (game)";
            return Path.Combine(root, folderName);
        }

        private static void PublishImage(FileInfo source, string destination)
        {
            string folder = Path.GetDirectoryName(destination)!;
            if (new DirectoryInfo(folder).LinkTarget != null)
                throw new IOException($"The screenshot folder is a link: {folder}");
            Directory.CreateDirectory(folder);
            source.MoveTo(destination);
        }

        private static async Task WriteImageAsync(string directory, Func<string, Task> writeFile, Action<string> publish,
            bool nativeCapture = false)
        {
            if (new DirectoryInfo(directory).LinkTarget != null)
                throw new IOException($"The screenshot folder is a link: {directory}");
            Directory.CreateDirectory(directory);
            string tempPath = Path.Combine(directory, $".{Guid.NewGuid():N}.tmp");
            try
            {
                await writeFile(tempPath);
                lock (_libraryLock)
                {
                    // Choose the final directory after encoding, in case Game Subfolders changed meanwhile.
                    publish(tempPath);
                }
            }
            catch
            {
                try
                {
                    lock (_libraryLock)
                    {
                        // Once registered, a completely encoded frame can be published after a restart.
                        if (!nativeCapture || !File.Exists(tempPath) ||
                            !ReadMap<Capture>(directory, CapturesFileName).ContainsKey(Path.GetFileName(tempPath)))
                            File.Delete(tempPath);
                    }
                }
                catch (Exception ex) { Log.Warning(ex, "Could not remove unfinished screenshot"); }
                throw;
            }
        }

        internal static async Task PickAndImportAsync(int importId)
        {
            if (!await _importLock.WaitAsync(0))
                return;

            try
            {
                var files = await PlatformServices.Dialogs.PickFilesAsync(
                    "Import Screenshots", "Images (PNG, JPEG, WebP)", "png", "jpg", "jpeg", "webp");
                if (files == null || files.Length == 0)
                    return;

                string folder = Path.Combine(DirectoryPath, ImportedFolderName);
                int imported = 0;
                for (int i = 0; i < files.Length; i++)
                {
                    string file = files[i];
                    await ImportService.SendProgress(importId, new
                    {
                        id = importId,
                        progress = 100d * i / files.Length,
                        fileName = Path.GetFileName(file),
                        totalFiles = files.Length,
                        currentFileIndex = i + 1,
                        status = "importing"
                    });
                    try
                    {
                        await ImportImageAsync(file, folder);
                        imported++;
                    }
                    catch (Exception ex)
                    {
                        Log.Warning(ex, "Could not import screenshot {FileName}", Path.GetFileName(file));
                    }
                }

                if (imported > 0)
                    RefreshAfterFileChange();

                await ImportService.SendProgress(importId, new
                {
                    id = importId,
                    progress = 100,
                    fileName = $"{imported} of {files.Length} screenshots",
                    totalFiles = files.Length,
                    currentFileIndex = files.Length,
                    status = imported == files.Length ? "done" : "error"
                }, finished: true);

                if (imported < files.Length)
                {
                    await MessageService.ShowModal("Screenshot import",
                        $"Imported {imported} of {files.Length} images. Check that the remaining files are readable PNG, JPEG or WebP images.", "warning");
                }
            }
            finally
            {
                _importLock.Release();
            }
        }

        private static async Task ImportImageAsync(string sourcePath, string folder)
        {
            string ext = Path.GetExtension(sourcePath);
            string name = Path.GetFileNameWithoutExtension(sourcePath);
            string destination = Path.Combine(folder, Path.GetFileName(sourcePath));
            for (int i = 2; File.Exists(destination); i++)
                destination = Path.Combine(folder, $"{name} ({i}){ext}");

            await using var source = new FileStream(sourcePath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, useAsync: true);
            byte[] header = new byte[16];
            await source.ReadExactlyAsync(header);
            bool valid = ImageType(sourcePath) switch
            {
                "image/png" => header.AsSpan().SequenceEqual(_pngHeader),
                "image/jpeg" => header[0] == 0xff && header[1] == 0xd8 && header[2] == 0xff,
                "image/webp" => header.AsSpan(0, 4).SequenceEqual("RIFF"u8) && header.AsSpan(8, 4).SequenceEqual("WEBP"u8),
                _ => false
            };
            if (!valid)
                throw new InvalidDataException("The file is not a supported image.");

            source.Position = 0;
            await WriteImageAsync(Path.GetDirectoryName(folder)!, async path =>
            {
                await using var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, useAsync: true);
                await source.CopyToAsync(file);
            }, tempPath => PublishImage(new FileInfo(tempPath), destination));
        }

        private static async Task EncodePngAsync(OutputFrame frame, string path)
        {
            var startInfo = new ProcessStartInfo(FFmpegService.GetFFmpegPath())
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardError = true
            };
            string[] inputArgs = ["-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pixel_format",
                frame.IsHdr ? "p010le" : "bgra", "-video_size", $"{frame.Width}x{frame.Height}"];
            foreach (string arg in inputArgs)
                startInfo.ArgumentList.Add(arg);

            if (frame.IsHdr)
            {
                string[] hdrInput = ["-colorspace", "bt2020nc", "-color_trc", "smpte2084",
                    "-color_primaries", "bt2020", "-color_range", "tv"];
                foreach (string arg in hdrInput)
                    startInfo.ArgumentList.Add(arg);
            }

            startInfo.ArgumentList.Add("-i");
            startInfo.ArgumentList.Add("pipe:0");
            if (frame.IsHdr)
            {
                startInfo.ArgumentList.Add("-vf");
                startInfo.ArgumentList.Add(FFmpegService.BuildHdrToSdrFilter());
            }

            string[] outputArgs = ["-frames:v", "1", "-c:v", "png", "-pix_fmt", "rgb24",
                "-f", "image2", "-update", "1", path];
            foreach (string arg in outputArgs)
                startInfo.ArgumentList.Add(arg);

            using var process = Process.Start(startInfo) ?? throw new IOException("Could not start FFmpeg.");
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            var error = process.StandardError.ReadToEndAsync();
            try
            {
                await process.StandardInput.BaseStream.WriteAsync(frame.Pixels, timeout.Token);
                process.StandardInput.Close();
                await process.WaitForExitAsync(timeout.Token);
            }
            finally
            {
                if (!process.HasExited)
                    process.Kill();
            }

            if (process.ExitCode != 0 || !File.Exists(path))
                throw new IOException($"Could not encode screenshot: {await error}");
        }

        internal static void RefreshLibrary(bool sendToFrontend = true) => RefreshLibrary(sendToFrontend, null);

        private static void RefreshLibrary(bool sendToFrontend, (string From, string To)? renamed)
        {
            lock (_libraryLock)
            {
                string directory = Path.GetFullPath(DirectoryPath);
                try
                {
                    var titles = TryReadMap<string>(directory, TitlesFileName);
                    var games = TryReadMap<string>(directory, GamesFileName);
                    var captures = TryReadMap<Capture>(directory, CapturesFileName);
                    if (captures != null && titles != null)
                        RecoverMoves(directory, captures, titles);
                    var legacyGames = new Dictionary<string, string>(StringComparer.Ordinal);

                    // For frames captured in the same second, migrate the earliest legacy name first.
                    var files = EnumerateImages(directory).OrderBy(file => file.Name, StringComparer.Ordinal)
                        .ThenBy(file => file.FullName, StringComparer.Ordinal).ToArray();
                    // Each image keeps its UI identity across a rename, even when two files share a legacy bookmark ID.
                    var selections = AppState.Instance.Screenshots.Where(s => s.SelectionId.HasValue)
                        .ToDictionary(s => s.FilePath, StringComparer.FromComparison(PathComparison));
                    var digests = files.ToDictionary(file => FileKey(directory, file.FullName),
                        file => ReadDigest(file, selections.GetValueOrDefault(file.FullName)), StringComparer.FromComparison(PathComparison));
                    HashSet<string> conflicts = [];
                    if (captures != null && titles != null)
                    {
                        try { RestorePreviousCaptures(directory, files, digests, captures); }
                        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
                        {
                            Log.Warning(ex, "Could not restore the previous screenshot index");
                        }
                        conflicts = ReconcileCaptures(directory, files, digests, captures);
                    }
                    if (_changedImages.Count > 1024)
                        foreach (string oldKey in _changedImages.Keys)
                            if (!selections.ContainsKey(oldKey) && !File.Exists(oldKey)) _changedImages.TryRemove(oldKey, out _);
                    if (renamed is { } move && selections.Remove(move.From, out var selection))
                        selections[move.To] = selection;
                    var screenshots = files.Select(file =>
                    {
                        string path = file.FullName;
                        string key = FileKey(directory, path);
                        var digest = digests[key];
                        var item = ReadScreenshot(file, directory, titles, games, digest == null ? null : captures, legacyGames);
                        return item with
                        {
                            Digest = digest,
                            CreatedUtc = file.CreationTimeUtc,
                            AmbiguousLink = conflicts.Contains(key),
                            SelectionId = selections.TryGetValue(path, out var previous) && previous.MediaId == item.MediaId && previous.Digest == digest
                                ? previous.SelectionId : Guid.NewGuid()
                        };
                    })
                        .OrderByDescending(screenshot => screenshot.CreatedAt)
                        .ThenBy(screenshot => screenshot.FileName, StringComparer.Ordinal)
                        .ToArray();
                    AppState.Instance.SetScreenshots(screenshots, sendToFrontend);
                }
                catch (Exception ex)
                {
                    Log.Warning(ex, "Could not read screenshots from {Directory}", directory);
                }
            }
        }

        private static IEnumerable<FileInfo> EnumerateImages(string directory)
        {
            var root = new DirectoryInfo(directory);
            if (!root.Exists || root.LinkTarget != null)
                yield break;

            var options = new EnumerationOptions { AttributesToSkip = FileAttributes.ReparsePoint };
            // Only the root and its direct children are part of the screenshot library.
            foreach (var folder in root.EnumerateDirectories("*", options).Prepend(root))
                foreach (var file in folder.EnumerateFiles("*", options))
                    if (ImageType(file.Name) != null)
                        yield return file;
        }

        private static bool NeedsGameLookup(string prefix) => prefix.Contains('_') || prefix.Length == 60;

        private static string ResolveLegacyGame(string prefix, Dictionary<string, string> cache)
        {
            if (!NeedsGameLookup(prefix))
                return prefix;
            if (cache.TryGetValue(prefix, out string? game))
                return game;

            var names = Settings.Instance.Games.Select(g => g.Name)
                .Concat(GameUtils.GetGameList().Select(g => g.Name));
            int separator = prefix.IndexOf('_');
            string start = separator < 0 ? prefix : prefix[..separator];
            var candidates = names.Where(n => n.StartsWith(start, StringComparison.Ordinal) && CaptureNamePrefix(n) == prefix)
                .Distinct().Take(2).ToArray();
            return cache[prefix] = candidates.Length == 1 ? candidates[0] : prefix;
        }

        private static string FileKey(string root, string path) => PathUtils.Normalize(Path.GetRelativePath(root, path));

        private static Screenshot ReadScreenshot(FileInfo file, string root, Dictionary<string, string>? titles,
            Dictionary<string, string>? games, Dictionary<string, Capture>? captures, Dictionary<string, string> legacyGames)
        {
            string? subfolder = string.Equals(file.DirectoryName, root, PathComparison) ? null : file.Directory!.Name;
            bool imported = string.Equals(subfolder, ImportedFolderName, PathComparison);
            string title = Path.GetFileNameWithoutExtension(file.Name);
            string? game = imported ? null : subfolder;
            string key = FileKey(root, file.FullName);
            Capture? capture = imported ? null : captures?.GetValueOrDefault(key);
            string? stem = null;
            if (!imported && capture?.Named != true && ImageType(file.Name) == "image/png" && _captureName.Match(title) is { Success: true } legacy &&
                captures != null && !captures.Values.Any(item => item.MediaId == file.Name && item.OriginalKey != null) &&
                DateTime.TryParseExact(legacy.Groups["date"].Value, "yyyy-MM-dd HH-mm-ss.fff",
                    CultureInfo.InvariantCulture, DateTimeStyles.None, out var taken))
            {
                string prefix = legacy.Groups["game"].Value;
                game = games?.GetValueOrDefault(file.Name) ?? (prefix == "Screenshot" ? null : ResolveLegacyGame(prefix, legacyGames));
                if (capture == null && !captures.Values.Any(item => item.MediaId == file.Name))
                    capture = new Capture(file.Name, game);
                stem = taken.ToString(CaptureDateFormat, CultureInfo.InvariantCulture);
            }
            else if (capture != null && capture.KeepLocationForMode != Settings.Instance.GameSubfolders &&
                !string.Equals(file.DirectoryName, GetCaptureFolder(root, capture.Game), PathComparison))
            {
                stem = capture.Named ? title : ReplayStem(file.Name);
            }

            if (capture != null)
            {
                game = capture.Game;
                title = capture.Named ? title : game ?? "Screenshot";
                if (stem != null && captures != null && titles != null && games != null)
                {
                    try
                    {
                        MoveCapture(file, root, stem, capture, captures, titles);
                        if (capture.Named) title = Path.GetFileNameWithoutExtension(file.Name);
                    }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                    {
                        Log.Warning(ex, "Could not organize screenshot {FileName}", file.Name);
                    }
                }
            }

            key = FileKey(root, file.FullName);
            bool hasCustomTitle = capture == null || capture.Named;
            if (titles != null && titles.TryGetValue(key, out string? savedTitle) && !string.IsNullOrWhiteSpace(savedTitle))
            {
                title = savedTitle;
                hasCustomTitle = true;
                if (captures != null && captures.GetValueOrDefault(key)?.PendingPath == null)
                {
                    try
                    {
                        RenameImage(file, root, savedTitle, capture, captures, titles);
                        title = Path.GetFileNameWithoutExtension(file.Name);
                    }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException)
                    {
                        Log.Warning(ex, "Could not apply the saved screenshot title to {FileName}", file.Name);
                    }
                }
            }

            return new Screenshot(file.Name, file.FullName, file.LastWriteTimeUtc,
                title, game, file.Length, imported, capture?.MediaId)
            { HasCustomTitle = hasCustomTitle, SourceVideoId = capture?.SourceVideoId, SourceVideoFileName = capture?.SourceVideoFileName };
        }

        private static string? ReplayStem(string name)
        {
            if (ImageType(name) != "image/png" || name.Length < 23 ||
                !DateTime.TryParseExact(name[..19], CaptureDateFormat, CultureInfo.InvariantCulture, DateTimeStyles.None, out _))
                return null;
            string suffix = name[19..^4];
            return suffix.Length == 0 || Regex.IsMatch(suffix, @"^ \([1-9][0-9]*\)$") ? name[..19] : null;
        }

        private static void MoveCapture(FileInfo file, string root, string stem, Capture capture,
            Dictionary<string, Capture> captures, Dictionary<string, string> titles, bool? customName = null)
        {
            string digest = Digest(file.FullName);
            if (capture.Digest != null && digest != capture.Digest)
                throw new IOException("The screenshot was replaced before it could be moved.");
            capture = capture with { Digest = digest, KeepLocationForMode = customName.HasValue ? capture.KeepLocationForMode : null };
            bool rename = customName.HasValue;
            string folder = rename ? file.DirectoryName! : GetCaptureFolder(root, capture.Game);
            if (new DirectoryInfo(folder).LinkTarget != null)
                throw new IOException($"The screenshot folder is a link: {folder}");
            string extension = file.Extension.Equals(".tmp", StringComparison.OrdinalIgnoreCase) ? ".png" : file.Extension;
            string destination = Path.Combine(folder, stem + extension);
            string target = FileKey(root, destination);
            for (int i = rename ? 1 : 2; !string.Equals(destination, file.FullName, PathComparison) &&
                (Path.Exists(destination) || new FileInfo(destination).LinkTarget != null ||
                captures.ContainsKey(target)); i++)
            {
                destination = Path.Combine(folder, FormattableString.Invariant($"{stem} ({i}){extension}"));
                target = FileKey(root, destination);
            }

            string source = FileKey(root, file.FullName);
            if (rename && capture.MediaId == null && !titles.ContainsKey(source) && !captures.ContainsKey(target))
            {
                if (file.FullName != destination) PublishImage(file, destination);
                return;
            }
            var pending = capture with
            {
                PendingPath = target,
                PendingTitle = titles.GetValueOrDefault(source),
                RenamePending = rename,
                ResetNamePending = customName == false
            };
            // A name can be reused only after its old identity has been reconciled.
            captures[source] = pending;
            WriteMap(root, CapturesFileName, captures);

            string oldFolder = file.DirectoryName!;
            if (!string.Equals(file.FullName, destination, StringComparison.Ordinal))
                PublishImage(file, destination);
            FinishMove(root, source, pending, captures, titles);
            if (!string.Equals(oldFolder, folder, PathComparison))
                RemoveEmptyGameFolder(oldFolder, root);
        }

        private static void FinishMove(string root, string source, Capture pending,
            Dictionary<string, Capture> captures, Dictionary<string, string> titles)
        {
            string target = pending.PendingPath!;
            bool titlesChanged = titles.Remove(source, out string? sourceTitle);
            string? title = pending.PendingTitle ?? sourceTitle;
            if (title != null && !pending.RenamePending)
            {
                titles[target] = title;
                titlesChanged = true;
            }
            else
                titlesChanged |= titles.Remove(target);
            if (titlesChanged)
                WriteMap(root, TitlesFileName, titles);

            captures.Remove(source);
            if (pending.MediaId != null)
                captures[target] = pending with
                {
                    PendingPath = null,
                    PendingTitle = null,
                    Named = pending.RenamePending ? !pending.ResetNamePending : pending.Named,
                    RenamePending = false,
                    ResetNamePending = false
                };
            WriteMap(root, CapturesFileName, captures);
        }

        private static void RecoverMoves(string root, Dictionary<string, Capture> captures, Dictionary<string, string> titles)
        {
            foreach (var (source, pending) in captures.Where(pair => pair.Value.PendingPath != null).ToArray())
            {
                try { RecoverMove(root, source, pending, captures, titles); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    Log.Warning(ex, "Could not resume screenshot {Source}", source);
                }
            }
        }

        private static void RecoverMove(string root, string source, Capture pending,
            Dictionary<string, Capture> captures, Dictionary<string, string> titles)
        {
            var file = new FileInfo(Path.Combine(root, source));
            var target = new FileInfo(Path.Combine(root, pending.PendingPath!));
            string? stem = ReplayStem(target.Name);
            bool staging = string.Equals(file.DirectoryName, root, PathComparison) && file.Name.Length == 37 &&
                file.Name.StartsWith('.') && file.Name.EndsWith(".tmp", StringComparison.Ordinal) &&
                Guid.TryParseExact(file.Name.Substring(1, 32), "N", out _);
            string? targetType = GetScreenshotContentType(target.FullName, root);
            if (targetType == null || file.LinkTarget != null)
                return;
            if (staging ? stem == null : GetScreenshotContentType(file.FullName, root) != targetType)
                return;
            if (pending.RenamePending && !string.Equals(file.DirectoryName, target.DirectoryName, PathComparison))
                return;
            if (!pending.RenamePending && ((stem == null && !pending.Named) ||
                string.Equals(file.Directory!.Name, ImportedFolderName, PathComparison) ||
                string.Equals(target.Directory!.Name, ImportedFolderName, PathComparison)))
                return;

            bool sourceExists = FileExistsForRecovery(file.FullName);
            if (pending.Digest != null && (sourceExists ? Digest(file.FullName) != pending.Digest :
                FileExistsForRecovery(target.FullName) && Digest(target.FullName) != pending.Digest))
                throw new IOException("A different image now occupies the interrupted move.");
            if (sourceExists && string.Equals(file.FullName, target.FullName, PathComparison))
            {
                if (file.FullName != target.FullName) PublishImage(file, target.FullName);
                FinishMove(root, source, pending, captures, titles);
            }
            else if (!sourceExists && FileExistsForRecovery(target.FullName) &&
                (!captures.TryGetValue(pending.PendingPath!, out var owner) || owner.MediaId == pending.MediaId))
            {
                FinishMove(root, source, pending, captures, titles);
                if (file.Directory!.Exists)
                    RemoveEmptyGameFolder(file.DirectoryName!, root);
            }
            else if (sourceExists && staging)
                MoveCapture(file, root, stem!, pending, captures, titles);
            else
            {
                // The original is still in place, or was removed externally. Never adopt an occupied target.
                if (sourceExists && pending.MediaId != null)
                    captures[source] = pending with { PendingPath = null, PendingTitle = null, RenamePending = false, ResetNamePending = false };
                else
                    captures.Remove(source);
                WriteMap(root, CapturesFileName, captures);
            }
        }

        // File.Exists also returns false for an inaccessible file. Leave those moves pending until we can inspect them.
        private static bool FileExistsForRecovery(string path)
        {
            try { return (File.GetAttributes(path) & FileAttributes.Directory) == 0; }
            catch (FileNotFoundException) { return false; }
            catch (DirectoryNotFoundException) { return false; }
        }

        private static void RemoveEmptyGameFolder(string folder, string root)
        {
            if (!string.Equals(folder, root, PathComparison) && !Directory.EnumerateFileSystemEntries(folder).Any())
                Directory.Delete(folder);
        }

        internal static string? ImageType(string path) =>
            Path.GetExtension(path).ToLowerInvariant() switch
            {
                ".png" => "image/png",
                ".jpg" or ".jpeg" => "image/jpeg",
                ".webp" => "image/webp",
                _ => null
            };

        internal static string? GetScreenshotContentType(string path)
        {
            string root = Path.GetFullPath(DirectoryPath);
            return GetScreenshotContentType(path, root);
        }

        private static string? GetScreenshotContentType(string path, string root)
        {
            var file = new FileInfo(path);
            var folder = file.Directory;
            if (folder == null || file.LinkTarget != null || new DirectoryInfo(root).LinkTarget != null)
                return null;

            bool inRoot = string.Equals(folder.FullName, root, PathComparison);
            bool inChild = string.Equals(folder.Parent?.FullName, root, PathComparison) && folder.LinkTarget == null;
            return inRoot || inChild ? ImageType(path) : null;
        }

        internal static void RenameSelection(string path, string title, Guid? selection)
        {
            lock (_libraryLock)
            {
                string directory = Path.GetFullPath(DirectoryPath);
                if (!Path.IsPathFullyQualified(path) || GetScreenshotContentType(path, directory) == null || !File.Exists(path))
                    throw new FileNotFoundException("The screenshot is no longer in the library.", path);

                var titles = ReadMap<string>(directory, TitlesFileName);
                var captures = ReadMap<Capture>(directory, CapturesFileName);
                RecoverMoves(directory, captures, titles);
                var file = new FileInfo(path);
                string oldPath = file.FullName;
                var capture = captures.GetValueOrDefault(FileKey(directory, oldPath));
                var current = RequireCurrent(oldPath, selection);
                VerifyCapture(capture, current);
                // A locked legacy capture may still be using its original filename as its bookmark ID.
                if (capture == null && AppState.Instance.Screenshots.FirstOrDefault(s =>
                    string.Equals(s.FilePath, oldPath, PathComparison)) is { MediaId: not null } legacy)
                    capture = new Capture(legacy.MediaId, legacy.Game);
                capture = (capture ?? new Capture(null, null)) with { Digest = current.Digest };
                RenameImage(file, directory, title, capture, captures, titles);
                RefreshLibrary(true, (oldPath, file.FullName));
            }
        }

        private static void RenameImage(FileInfo file, string root, string title, Capture? capture,
            Dictionary<string, Capture> captures, Dictionary<string, string> titles)
        {
            if (string.IsNullOrWhiteSpace(title))
            {
                string datedName = file.LastWriteTime.ToString(CaptureDateFormat, CultureInfo.InvariantCulture);
                MoveCapture(file, root, datedName, capture ?? new Capture(null, null), captures, titles, customName: false);
                return;
            }
            string stem = ContentService.SanitizeFileName(title).Replace("\\", "").TrimEnd(' ', '.');
            if (stem.EndsWith(file.Extension, StringComparison.OrdinalIgnoreCase))
                stem = stem[..^file.Extension.Length].TrimEnd(' ', '.');
            if (string.IsNullOrWhiteSpace(stem))
                throw new ArgumentException("Enter a valid file name.");
            if (OperatingSystem.IsWindows() && Regex.IsMatch(stem, @"^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(\.|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
                stem = "_" + stem;
            MoveCapture(file, root, stem, capture ?? new Capture(null, null), captures, titles, customName: true);
        }

        internal static Task DeleteAsync(string path, Guid? selection) =>
            DeleteWithPolicyAsync(path, selection, ManualDeletion.Current);

        internal static async Task DeleteWithPolicyAsync(string path, Guid? selection, ManualDeletion policy)
        {
            bool captured;
            lock (_libraryLock)
                captured = DeleteFile(path, RequireCurrent(path, selection), policy);
            await RefreshAfterDeleteAsync(captured);
        }

        internal static Task<string[]> DeleteSelectedAsync(string[] keys) =>
            DeleteSelectedWithPolicyAsync(keys, ManualDeletion.Current);

        internal static async Task<string[]> DeleteSelectedWithPolicyAsync(string[] keys, ManualDeletion policy)
        {
            var selected = keys.ToHashSet(StringComparer.Ordinal);
            var failed = new List<string>();
            bool captured = false;
            lock (_libraryLock)
            {
                foreach (var item in AppState.Instance.Screenshots)
                {
                    if (item.SelectionId == null || !selected.Remove(item.SelectionId.ToString()!)) continue;
                    try
                    {
                        captured |= DeleteFile(item.FilePath, item, policy);
                    }
                    catch (Exception ex)
                    {
                        failed.Add(item.SelectionId.ToString()!);
                        Log.Warning(ex, "Could not delete selected screenshot {File}", item.FilePath);
                    }
                }
            }
            await RefreshAfterDeleteAsync(captured);
            return [.. failed, .. selected];
        }

        private static async Task RefreshAfterDeleteAsync(bool captured)
        {
            if (captured)
                await SettingsService.LoadContentFromFolderIntoState();
            else
                RefreshAfterFileChange();
        }

        // Caller holds _libraryLock through file removal and bookmark cleanup.
        private static bool DeleteFile(string path, Screenshot current, ManualDeletion policy)
        {
            string directory = Path.GetFullPath(DirectoryPath);
            if (!Path.IsPathFullyQualified(path) || GetScreenshotContentType(path, directory) == null)
                throw new InvalidDataException("Not a library screenshot");

            var titles = ReadMap<string>(directory, TitlesFileName);
            var captures = ReadMap<Capture>(directory, CapturesFileName);
            RecoverMoves(directory, captures, titles);
            // A stale UI path may have been reorganized while the viewer was open.
            if (!File.Exists(path))
                throw new FileNotFoundException("The screenshot is no longer at this location.", path);
            string folder = Path.GetDirectoryName(Path.GetFullPath(path))!;
            string key = FileKey(directory, path);
            VerifyCapture(captures.GetValueOrDefault(key), current);
            string? mediaId = current.MediaId;
            if (!policy.IsCurrent || current.Digest == null) throw new IOException("The removal setting or screenshot changed.");
            if (!policy.IsPermanent)
            {
                var oldGame = mediaId == null ? null : ReadMap<string>(directory, GamesFileName).GetValueOrDefault(mediaId);
                var index = captures.GetValueOrDefault(key);
                if (index?.PendingPath != null) throw new IOException("A screenshot move is still in progress.");
                MediaTrash.StoreScreenshot(path, current.Digest, new TrashMetadata(current.Title, current.Game,
                    index, titles.GetValueOrDefault(key), oldGame, current.IsImported), policy);
            }
            else if (!VideoFile.RemoveChecked(path, file => Convert.ToHexString(SHA256.HashData(file)) == current.Digest))
                throw new IOException("The screenshot has been replaced.");
            bool captured = mediaId != null;
            bool wasIndexed = captures.Remove(key);
            bool lastCapture = captured && !EnumerateImages(directory).Any(other =>
                !string.Equals(other.DirectoryName, Path.Combine(directory, ImportedFolderName), PathComparison) &&
                string.Equals(captures.GetValueOrDefault(FileKey(directory, other.FullName))?.MediaId ?? other.Name,
                    mediaId, PathComparison));
            if (lastCapture && policy.IsPermanent)
                ContentService.RemoveBookmarksForDeletedMedia(BookmarkType.ScreenshotSaved, mediaId!);
            try
            {
                if (wasIndexed)
                    WriteMap(directory, CapturesFileName, captures);
                if (titles.Remove(key))
                    WriteMap(directory, TitlesFileName, titles);
                if (lastCapture)
                {
                    var games = ReadMap<string>(directory, GamesFileName);
                    if (games.Remove(mediaId!))
                        WriteMap(directory, GamesFileName, games);
                }
                if (captured && policy.Mode != ManualDeleteMode.Windows)
                    RemoveEmptyGameFolder(folder, directory);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
            {
                Log.Warning(ex, "Could not clean up the deleted screenshot's metadata or folder");
            }
            return captured;
        }

        private static Dictionary<string, T>? TryReadMap<T>(string directory, string fileName)
        {
            try { return ReadMap<T>(directory, fileName); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
            {
                Log.Warning(ex, "Could not read screenshot metadata {File}", fileName);
                return null;
            }
        }

        private static Dictionary<string, T> ReadMap<T>(string directory, string fileName)
        {
            if (new DirectoryInfo(directory).LinkTarget != null)
                throw new IOException($"The screenshot folder is a link: {directory}");
            string cached = Path.Combine(MetadataDirectory(directory), fileName);
            var result = ReadMapFile<T>(cached);
            string legacy = Path.Combine(directory, fileName);
            if (new FileInfo(legacy).LinkTarget != null)
                throw new IOException($"The screenshot metadata is a link: {legacy}");
            if (FileExistsForRecovery(legacy))
            {
                foreach (var (key, value) in ReadMapFile<T>(legacy))
                    result.TryAdd(key, value);
                WriteMap(directory, fileName, result);
                File.Delete(legacy);
            }
            return result;
        }

        private static Dictionary<string, T> ReadMapFile<T>(string path)
        {
            var result = new Dictionary<string, T>(StringComparer.FromComparison(PathComparison));
            string json;
            try { json = File.ReadAllText(path); }
            catch (FileNotFoundException) { return result; }
            catch (DirectoryNotFoundException) { return result; }

            var saved = JsonSerializer.Deserialize<Dictionary<string, T>>(json)
                ?? throw new JsonException($"Empty screenshot metadata: {path}");
            foreach (var (name, value) in saved)
                result[name] = value ?? throw new JsonException($"Missing screenshot metadata: {name}");
            return result;
        }

        internal static string MetadataDirectory(string root, string? cache = null)
        {
            // Maps contain relative image paths. Keep separate libraries independent when switching content folders.
            string path = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
            if (OperatingSystem.IsWindows()) path = path.ToUpperInvariant();
            string key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(path)));
            return Path.Combine(cache ?? FolderNames.CacheFolder, FolderNames.Metadata, FolderNames.Screenshots, key);
        }

        private static void WriteMap<T>(string directory, string fileName, Dictionary<string, T> values)
        {
            directory = MetadataDirectory(directory);
            if (fileName == TitlesFileName && values.Count == 0)
            {
                if (Directory.Exists(directory)) File.Delete(Path.Combine(directory, fileName));
                return;
            }
            Directory.CreateDirectory(directory);
            string tempPath = Path.Combine(directory, $".{Guid.NewGuid():N}.tmp");
            try
            {
                File.WriteAllText(tempPath, JsonSerializer.Serialize(values));
                File.Move(tempPath, Path.Combine(directory, fileName), overwrite: true);
            }
            finally
            {
                File.Delete(tempPath);
            }
        }

        private static void RefreshAfterFileChange()
        {
            RefreshLibrary();
            try
            {
                StorageService.UpdateFolderSizeInState();
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Could not refresh storage usage after screenshot change");
            }
        }
    }
}
