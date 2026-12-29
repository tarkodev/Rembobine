using Serilog;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Media;
using Segra.Backend.Shared;
using Segra.Backend.Core.Models;
using Segra.Backend.Windows.Storage;

namespace Segra.Backend.Recorder
{
    internal class RecoveryService
    {
        private static readonly Dictionary<string, OrphanedFile> _pendingRecoveries = new();
        private static readonly HashSet<string> InProgress = new();

        public static Task CheckForOrphanedFilesAsync() => ScanAsync(review: false);
        internal static Task ReviewAsync() => ScanAsync(review: true);

        private static async Task ScanAsync(bool review)
        {
            try
            {
                await MigrationService.WaitForMigrationsAsync();
                var found = FindOrphanedVideoFiles();
                foreach (var file in found)
                {
                    if (!review && file.Ignored) continue;
                    file.Embedded ??= await EmbeddedMetadataService.ReadAsync(file.FilePath);
                }
                lock (_pendingRecoveries)
                {
                    // A dismissed review or an external file replacement must not leave
                    // a stale action attached to the next file at the same path.
                    foreach (var pair in _pendingRecoveries.ToArray())
                        if (!InProgress.Contains(pair.Key) && !found.Any(f => f.SameOriginal(pair.Value)))
                            _pendingRecoveries.Remove(pair.Key);
                    foreach (var file in found)
                    {
                        if (!review && file.Ignored) continue;
                        if (_pendingRecoveries.Values.Any(p => VideoAccess.Same(p.FilePath, file.FilePath))) continue;
                        _pendingRecoveries.Add(Guid.NewGuid().ToString(), file);
                    }
                }
                await SendSnapshotAsync(review);
            }
            catch (Exception ex)
            {
                Log.Error(ex, "Unable to check for interrupted recordings");
                if (review) await SendSnapshotAsync(true, "Could not check the recording folder. Try again.");
            }
        }

        // Prompts survive a late first window, a WebView reload and a disconnected progress UI.
        internal static Task SendPendingAsync() => SendSnapshotAsync(review: false);

        private static Task SendSnapshotAsync(bool review, string? error = null)
        {
            lock (_pendingRecoveries)
            {
                var files = VisibleRecoveries(review).Select(pair => new
                {
                    recoveryId = pair.Key,
                    fileName = pair.Value.FileName,
                    filePath = pair.Value.FilePath,
                    type = pair.Value.Type.ToString(),
                    typeLabel = pair.Value.Type switch
                    {
                        Content.ContentType.Session => "Session Recording",
                        Content.ContentType.Buffer => "Replay Buffer",
                        _ => pair.Value.Type.ToString()
                    },
                    fileSize = ContentService.FormatFileSize(pair.Value.Stamp.Length),
                    detectedGame = pair.Value.Embedded?.Game ?? pair.Value.FolderGame,
                    tracked = pair.Value.Tracked,
                    ignored = pair.Value.Ignored,
                    canIgnore = pair.Value.Original != null,
                    camera = pair.Value.Webcam is { } camera
                        ? new { name = Path.GetFileName(camera.Layer.FilePath), paired = camera.Synchronized && camera.Stamp != null }
                        : null,
                    working = InProgress.Contains(pair.Key)
                }).ToList();
                return MessageService.SendFrontendMessage("RecoveryPrompt", new { files, totalCount = files.Count, review, error });
            }
        }

        private static IEnumerable<KeyValuePair<string, OrphanedFile>> VisibleRecoveries(bool review) =>
            _pendingRecoveries.Where(pair => review || InProgress.Contains(pair.Key) || !pair.Value.Ignored);

        public static async Task HandleRecoveryConfirm(JsonElement parameters)
        {
            if (!parameters.TryGetProperty("recoveryId", out var key) || key.GetString() is not string recoveryId ||
                !parameters.TryGetProperty("action", out var act) ||
                act.GetString() is not ("recover" or "delete" or "skip" or "ignore" or "remind")) return;
            OrphanedFile? file;
            lock (_pendingRecoveries)
            {
                if (!_pendingRecoveries.TryGetValue(recoveryId, out file) || !InProgress.Add(recoveryId)) return;
            }

            using var work = BackgroundWork.Begin();
            bool success = false;
            string? error = null;
            try
            {
                if (act.GetString() is "ignore" or "remind")
                {
                    file.SetIgnored(act.GetString() == "ignore");
                }
                else if (act.GetString() != "skip")
                {
                    string path = file.FilePath;
                    if (!VideoAccess.TryBeginChange(path, "Recovering an interrupted recording")) throw new IOException("The recording is in use.");
                    try
                    {
                        if (!await VideoAccess.DrainCaches(path) || !VideoFile.IsManaged(path, file.Type)
                            || LibraryFolderSync.IsRecordingPath(path) || !NeedsRecovery(path)
                            || !file.Unchanged()
                            || ReadTrackedFilePaths(FolderNames.GetMetadataFolderPath(file.Type), out _).Contains(path) != file.Tracked)
                            throw new IOException("The recording has changed.");
                        if (act.GetString() == "delete")
                        {
                            if (file.Tracked || !VideoFile.RemoveUnindexed(path, file.Stamp)) throw new IOException("The recording has changed.");
                        }
                        else
                        {
                            string? game = parameters.TryGetProperty("gameOverride", out var value) ? value.GetString() : null;
                            await RecoverFile(file, string.IsNullOrWhiteSpace(game) ? file.Embedded?.Game ?? file.FolderGame : game);
                            await SettingsService.LoadContentFromFolderIntoState(true);
                        }
                    }
                    finally { VideoAccess.EndChange(path); }
                }
                success = true;
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Unable to complete recovery action for {Path}", file.FilePath);
                error = act.GetString() is "ignore" or "remind"
                    ? "Could not save your reminder choice. The original is unchanged. Check folder access or try again later."
                    : "Could not verify or access this recording. No original was removed. Check disk space and file access, then retry or close.";
            }
            finally
            {
                lock (_pendingRecoveries)
                {
                    InProgress.Remove(recoveryId);
                    if (success) _pendingRecoveries.Remove(recoveryId);
                }
                await MessageService.SendFrontendMessage("RecoveryResult", new { recoveryId, success, error });
            }
        }

        private static bool NeedsRecovery(string path) =>
            EmbeddedMetadataService.IsUnfinishedFragmented(path) || InterruptedRecording.IsPending(path);

        private static List<OrphanedFile> FindOrphanedVideoFiles()
        {
            var orphanedFiles = new List<OrphanedFile>();
            string contentFolder = Settings.Instance.ContentFolder;

            // Build a lookup from sanitized folder name -> original game name
            var knownGameNames = AppState.Instance.Content
                .Where(c => !string.IsNullOrEmpty(c.Game))
                .Select(c => c.Game)
                .Concat(Settings.Instance.Games.Select(g => g.Name))
                .Distinct()
                .ToList();

            var folderToGameName = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var gameName in knownGameNames)
            {
                string sanitized = StorageService.SanitizeGameNameForFolder(gameName);
                folderToGameName.TryAdd(sanitized, gameName);
            }

            var contentTypes = new[]
            {
                Content.ContentType.Session,
                Content.ContentType.Clip,
                Content.ContentType.Highlight,
                Content.ContentType.Buffer
            };

            foreach (var type in contentTypes)
            {
                string videoFolder = PathUtils.Combine(contentFolder, FolderNames.GetVideoFolderName(type));
                string metadataFolder = FolderNames.GetMetadataFolderPath(type);

                if (!Directory.Exists(videoFolder))
                    continue;

                // Metadata is named by content id, so a video is orphaned when no metadata file points at it
                var trackedPaths = ReadTrackedFilePaths(metadataFolder, out var recovered);

                // Search recursively to find files in game subfolders
                var videoFiles = Directory.EnumerateFiles(videoFolder, "*.mp4", new EnumerationOptions
                {
                    RecurseSubdirectories = true,
                    IgnoreInaccessible = true,
                    AttributesToSkip = FileAttributes.ReparsePoint
                });

                foreach (var videoFile in videoFiles)
                {
                    // Ordinary library drops are indexed in place. Keep the recovery prompt for
                    // crashed OBS recordings that need an explicit remux.
                    bool tracked = trackedPaths.Contains(PathUtils.Normalize(videoFile));
                    if ((!tracked || InterruptedRecording.IsPending(videoFile))
                        && !LibraryFolderSync.IsRecordingPath(videoFile)
                        && VideoFile.IsManaged(videoFile, type) && NeedsRecovery(videoFile))
                    {
                        var original = VideoFile.InspectForRetry(videoFile);
                        if ((original?.Contents ?? VideoFile.Inspect(videoFile)) is not { } stamp
                            || recovered.Contains(Fingerprint(videoFile, stamp))) continue;
                        // Detect game from parent folder name (e.g., "Full Sessions/PUBG/video.mp4" -> "PUBG")
                        string? folderGame = null;
                        string? parentDir = Path.GetDirectoryName(videoFile);
                        if (parentDir != null && !string.Equals(parentDir, videoFolder, StringComparison.OrdinalIgnoreCase))
                        {
                            string folderName = Path.GetFileName(parentDir);
                            // Reverse-lookup: match sanitized folder name back to original game name
                            folderGame = folderToGameName.TryGetValue(folderName, out string? originalName)
                                ? originalName
                                : folderName;
                        }

                        var receipt = InterruptedRecording.Read(videoFile, stamp);
                        orphanedFiles.Add(new OrphanedFile
                        {
                            FilePath = videoFile,
                            Type = type,
                            FileName = Path.GetFileName(videoFile),
                            Stamp = stamp,
                            Original = original,
                            Tracked = tracked,
                            Embedded = receipt?.Details,
                            Webcam = receipt?.Webcam,
                            ReplayEndedAt = receipt?.ReplayEndedAt,
                            FolderGame = folderGame
                        });
                    }
                }
            }

            return orphanedFiles;
        }

        // File.Copy preserves mtime. Two equal recordings in different folders
        // still need independent decisions. Keep the key stable across library moves.
        private static string Fingerprint(string path, VideoFile.Stamp stamp)
        {
            string relative = Path.GetRelativePath(Settings.Instance.ContentFolder, path);
            if (OperatingSystem.IsWindows()) relative = relative.ToUpperInvariant();
            string origin = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(relative)));
            return $"{origin}-{stamp.Length}-{stamp.WriteUtc.Ticks}-{stamp.Digest}";
        }

        private static HashSet<string> ReadTrackedFilePaths(string metadataFolder, out HashSet<string> recovered)
        {
            recovered = new();
            var paths = new HashSet<string>(VideoAccess.Paths);
            if (!Directory.Exists(metadataFolder))
                return paths;

            foreach (var metadataFile in Directory.EnumerateFiles(metadataFolder, "*.json", SearchOption.TopDirectoryOnly))
            {
                try
                {
                    var metadata = JsonSerializer.Deserialize<Content>(File.ReadAllText(metadataFile));
                    if (!string.IsNullOrEmpty(metadata?.FilePath))
                        paths.Add(PathUtils.Normalize(metadata.FilePath));
                    if (metadata?.RecoveryFingerprint is string fingerprint && File.Exists(metadata.FilePath)
                        && metadata.LibraryFileIdentity != null && metadata.LibraryFileIdentity == LibraryVideoIndex.ReadIdentity(metadata.FilePath))
                        recovered.Add(fingerprint);
                }
                catch (Exception ex)
                {
                    Log.Warning($"Failed to read metadata {metadataFile}: {ex.Message}");
                }
            }

            return paths;
        }

        private static async Task<TimeSpan> VerifyCopy(string path, VideoFile.Stamp expected,
            PendingVideo copy, Action<double> onProgress)
        {
            if (VideoFile.Inspect(path) != expected) throw new IOException("The source changed before recovery.");
            if (EmbeddedMetadataService.IsUnfinishedFragmented(path))
                await RemuxUnfinished(path, copy.TemporaryPath, onProgress);
            else
            {
                // A forced stop can still leave a seekable index. Keep the original
                // byte-for-byte, and strictly decode the copy below.
                await using var input = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read);
                if (VideoFile.Sample(input) != expected) throw new IOException("The file was replaced.");
                input.Position = 0;
                await using var output = File.Open(copy.TemporaryPath, FileMode.Truncate, FileAccess.Write, FileShare.None);
                await input.CopyToAsync(output);
            }
            var duration = await PendingVideo.Validate(copy.TemporaryPath, audioTracks: await PendingVideo.AudioTracks(path));
            if (VideoFile.Inspect(path) != expected) throw new IOException("The source changed during recovery.");
            return duration;
        }

        // A recovered library entry must never own the only copy of a camera file.
        // Leave an unverified camera separate rather than guessing its sync offset.
        private static async Task<WebcamLayer?> RecoverCamera(InterruptedRecording.Camera? camera, string output,
            TimeSpan duration)
        {
            if (camera is not { Synchronized: true, Stamp: { } stamp, Layer: var layer } ||
                !double.IsFinite(layer.Offset) || !VideoFile.IsInFolder(layer.FilePath, FolderNames.Webcam)) return null;
            try
            {
                string requested = PathUtils.Combine(Path.GetDirectoryName(layer.FilePath)!, Path.GetFileName(output));
                using var pending = new PendingVideo(requested);
                TimeSpan length = await VerifyCopy(layer.FilePath, stamp, pending, _ => { });
                if (layer.Offset >= duration.TotalSeconds || layer.Offset + length.TotalSeconds <= 0 ||
                    !VideoFile.IsInFolder(layer.FilePath, FolderNames.Webcam)) return null;
                return new WebcamLayer
                {
                    FilePath = pending.PublishUnique(requested),
                    Offset = layer.Offset,
                    X = layer.X,
                    Y = layer.Y,
                    Size = layer.Size,
                    Hidden = layer.Hidden
                };
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Unable to verify a camera copy. Keeping its original separate");
                return null;
            }
        }

        private static async Task RecoverFile(OrphanedFile orphanedFile, string? detectedGame)
        {
            int progressId = Guid.NewGuid().GetHashCode();
            string displayName = Path.GetFileNameWithoutExtension(orphanedFile.FileName);
            Task SendProgress(double progress, string status, string? message = null) =>
                MessageService.SendFrontendMessage("ImportProgress", new
                {
                    id = progressId,
                    action = "recover",
                    progress,
                    fileName = displayName,
                    totalFiles = 1,
                    currentFileIndex = 1,
                    status,
                    message
                });

            try
            {
                Log.Information($"Recovering file: {orphanedFile.FileName}");
                await SendProgress(0, "importing");

                string original = orphanedFile.FilePath;
                string folder = Path.GetDirectoryName(original)!;
                string output = PathUtils.Combine(folder, $"{displayName} (Recovered).mp4");
                for (int n = 2; Path.Exists(output); n++)
                    output = PathUtils.Combine(folder, $"{displayName} (Recovered {n}).mp4");
                using var pending = new PendingVideo(output);
                var duration = await VerifyCopy(original, orphanedFile.Stamp, pending, p => _ = SendProgress(p * 75, "importing"));
                await SendProgress(80, "importing");
                var webcam = await RecoverCamera(orphanedFile.Webcam, output, duration);
                if (VideoFile.Inspect(original) != orphanedFile.Stamp) throw new IOException("The source changed during recovery.");
                pending.Publish(output);

                string gameName;
                if (!string.IsNullOrEmpty(detectedGame))
                {
                    gameName = detectedGame;
                    Log.Information($"Using detected game: {gameName}");
                }
                else
                {
                    gameName = "Unknown";
                }

                DateTime createdAt = File.GetCreationTime(orphanedFile.FilePath);
                var embedded = orphanedFile.Embedded;
                // The game ids only apply when the user kept the embedded game
                bool sameGame = embedded != null && string.Equals(embedded.Game, gameName, StringComparison.Ordinal);

                string? recoveredId = await ContentService.CreateMetadataFile(
                    output,
                    orphanedFile.Type,
                    gameName,
                    embedded?.Bookmarks.Where(b => b.Time <= duration).ToList(),
                    embedded?.Title,
                    embedded?.CreatedAt ?? (createdAt != DateTime.MinValue ? createdAt : null),
                    igdbId: sameGame ? embedded!.IgdbId : null,
                    audioTrackNames: embedded?.AudioTrackNames,
                    audioTrackTypes: embedded?.AudioTrackTypes,
                    compressed: embedded?.Compressed ?? false,
                    gameExePath: sameGame ? embedded!.GameExePath : null,
                    webcam: webcam,
                    replayEndedAt: orphanedFile.ReplayEndedAt,
                    matches: embedded?.Matches,
                    recordingStartedAt: embedded?.RecordingStartedAt,
                    exportedAt: embedded?.ExportedAt,
                    sourceExcerpts: embedded?.SourceExcerpts,
                    recoveryFingerprint: Fingerprint(original, orphanedFile.Stamp)
                );
                await PendingVideo.ReadPublished(output, orphanedFile.Type, recoveredId);

                await SendProgress(92, "importing");
                await ContentService.CreateThumbnail(output, orphanedFile.Type, recoveredId);
                await SendProgress(95, "importing");
                ContentService.QueueWaveform(output, orphanedFile.Type, recoveredId);

                Log.Information($"Successfully recovered: {orphanedFile.FileName}");
                await SendProgress(100, "done");
                string cameraInfo = orphanedFile.Webcam == null ? "" : webcam != null
                    ? " A verified webcam copy is linked. Both originals were kept."
                    : " The webcam could not be verified and remains separate. Check the Webcam folder.";
                await MessageService.ShowModal("Recovered copy saved", $"Saved {duration:c} of verified media as “{Path.GetFileName(output)}”. The original was kept. The last incomplete fragment may be missing." + cameraInfo);
            }
            catch (Exception ex)
            {
                Log.Error($"Failed to recover file {orphanedFile.FileName}: {ex.Message}");
                await SendProgress(100, "error", "Recovery failed");
                throw;
            }
        }

        // Feed only complete moof/mdat pairs to the remuxer. An abruptly truncated last
        // packet can otherwise give exit code zero and leave an undecodable final frame.
        private static async Task RemuxUnfinished(string filePath, string destination, Action<double> onProgress)
        {
            await using var source = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, 65536, true);
            long limit = LiveMp4.LastCompleteFragment(source);
            if (limit == 0) throw new InvalidDataException("No complete recording fragment found.");
            source.Position = 0;
            List<string> args = ["-y", "-nostdin", "-xerror", "-f", "mp4", "-i", "pipe:0", "-map", "0:v:0", "-map", "0:a?", "-c", "copy"];
            var names = await Mp4BoxReader.ReadAudioTrackNamesAsync(filePath, includeSingle: true);
            for (int t = 0; t < (names?.Count ?? 0); t++)
                if (!string.IsNullOrWhiteSpace(names![t])) args.AddRange([$"-metadata:s:a:{t}", $"title={names[t]}"]);
            args.AddRange(["-f", "mp4", destination]);
            await FFmpegService.RunSimple(args, writeInput: async input =>
            {
                byte[] buffer = new byte[128 * 1024];
                int lastPercent = -1;
                while (source.Position < limit)
                {
                    int read = await source.ReadAsync(buffer.AsMemory(0, (int)Math.Min(buffer.Length, limit - source.Position)));
                    if (read == 0) throw new EndOfStreamException();
                    await input.WriteAsync(buffer.AsMemory(0, read));
                    double progress = (double)source.Position / limit;
                    int percent = (int)(100 * progress);
                    if (percent > lastPercent) onProgress(progress);
                    lastPercent = percent;
                }
            });
        }

        private class OrphanedFile
        {
            private string _filePath = string.Empty;
            public required string FilePath
            {
                get => _filePath;
                set => _filePath = PathUtils.Normalize(value ?? string.Empty);
            }
            public required VideoFile.Stamp Stamp { get; set; }
            public VideoFile.RetryStamp? Original { get; init; }

            public bool SameOriginal(OrphanedFile other) => VideoAccess.Same(FilePath, other.FilePath)
                && Original == other.Original && Stamp == other.Stamp && Tracked == other.Tracked;

            public bool Unchanged() => Original != null
                ? VideoFile.InspectForRetry(FilePath) == Original
                : VideoFile.Inspect(FilePath) == Stamp;

            // An empty marker is sufficient. Its name binds the decision to one
            // path, Windows file ID, modification time and sample. Keep the
            // interruption receipt intact so manual recovery still has the audio,
            // bookmarks and separate camera details.
            private string? Marker
            {
                get
                {
                    if (Original == null) return null;
                    string path = VideoAccess.Key(FilePath);
                    if (OperatingSystem.IsWindows()) path = path.ToUpperInvariant();
                    string id = FormattableString.Invariant($"{path}|{Original.Key.Volume}|{Original.Key.Id:N}|{Stamp.Length}|{Stamp.WriteUtc.Ticks}|{Stamp.Digest}");
                    string name = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id)));
                    return Path.Combine(FolderNames.CacheFolder, FolderNames.Metadata, "Recovery", name + ".ignored");
                }
            }

            public bool Ignored => File.Exists(Marker);

            public void SetIgnored(bool ignore)
            {
                if (Marker is not string marker || !VideoFile.IsManaged(FilePath, Type)
                    || LibraryFolderSync.IsRecordingPath(FilePath) || !NeedsRecovery(FilePath) || !Unchanged())
                    throw new IOException("The interrupted recording has changed.");
                if (ignore)
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(marker)!);
                    if (!File.Exists(marker))
                        using (File.Open(marker, FileMode.CreateNew, FileAccess.Write, FileShare.None)) { }
                }
                else File.Delete(marker);
            }

            public required Content.ContentType Type { get; set; }
            public required string FileName { get; set; }
            public string? FolderGame { get; set; }
            public EmbeddedMetadata? Embedded { get; set; }
            public InterruptedRecording.Camera? Webcam { get; init; }
            public DateTime? ReplayEndedAt { get; init; }
            public bool Tracked { get; init; }
        }
    }
}
