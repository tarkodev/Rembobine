using Serilog;
using System.Buffers;
using System.Numerics;
using System.Runtime.InteropServices;
using System.Collections.Concurrent;
using System.Text.Json;
using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Games;
using Segra.Backend.Recorder;
using Segra.Backend.Shared;
using Segra.Backend.Core.Models;
using Segra.Backend.Windows.Storage;

namespace Segra.Backend.Media
{
    internal class ContentService
    {
        private static readonly JsonSerializerOptions _jsonOptions = new()
        {
            WriteIndented = true
        };

        // A split, merge or recording finalization can still be publishing a snapshot taken before deletion.
        private static readonly ConcurrentDictionary<(BookmarkType Type, string MediaId), byte> DeletedMedia = new();

        internal static bool IsDeletedMediaBookmark(Bookmark bookmark) =>
            bookmark.MediaId != null && DeletedMedia.ContainsKey((bookmark.Type, bookmark.MediaId));

        internal static void RemoveBookmarksForDeletedMedia(BookmarkType type, string mediaId)
        {
            DeletedMedia.TryAdd((type, mediaId), 0);
            AppState.Instance.Recording?.RemoveDeletedMediaBookmarks();
            OBSService.FinishingSession?.RemoveDeletedMediaBookmarks();
        }

        /// <summary>
        /// Writes the metadata file for a video and returns the new content id, or null when it could not be written.
        /// The id is the file name of the metadata, thumbnail and waveform files.
        /// </summary>
        public static async Task<string?> CreateMetadataFile(string filePath, Content.ContentType type, string game, List<Bookmark>? bookmarks = null, string? title = null, DateTime? createdAt = null, int? igdbId = null, bool isImported = false, List<string>? audioTrackNames = null, List<string>? audioTrackTypes = null, bool compressed = false, string? gameExePath = null, WebcamLayer? webcam = null, List<GameMatch>? matches = null, DateTime? recordingStartedAt = null, DateTime? replayEndedAt = null, DateTime? exportedAt = null, List<SourceExcerpt>? sourceExcerpts = null, string? recoveryFingerprint = null, bool protectFromCleanup = false, bool finalizedRecording = false)
        {
            bookmarks ??= [];
            filePath = PathUtils.Normalize(filePath);
            if (string.Equals(gameExePath, "Unknown", StringComparison.OrdinalIgnoreCase))
            {
                gameExePath = null;
            }

            try
            {
                if (!File.Exists(filePath))
                {
                    Log.Information($"Video file not found: {filePath}");
                    return null;
                }

                string contentFileName = Path.GetFileNameWithoutExtension(filePath);

                string metadataFolderPath = FolderNames.GetMetadataFolderPath(type);
                if (!Directory.Exists(metadataFolderPath))
                {
                    Directory.CreateDirectory(metadataFolderPath);
                }

                var (displaySize, sizeKb) = GetFileSize(filePath);

                var duration = await GetVideoDurationAsync(filePath);
                if (replayEndedAt.HasValue && duration > TimeSpan.Zero)
                    recordingStartedAt = replayEndedAt.Value.ToUniversalTime() - duration;
                if (webcam != null && webcam.LibraryFileIdentity == null && VideoFile.IsInFolder(webcam.FilePath, FolderNames.Webcam))
                    webcam.LibraryFileIdentity = LibraryVideoIndex.ReadIdentity(webcam.FilePath);
                var metadataContent = new Content
                {
                    LibraryFileIdentity = LibraryVideoIndex.ReadIdentity(filePath),
                    PendingChapterRevision = Guid.NewGuid(),
                    RecoveryFingerprint = recoveryFingerprint,
                    ProtectFromCleanup = protectFromCleanup || recoveryFingerprint != null,
                    Type = type,
                    Title = title ?? string.Empty,
                    Game = game,
                    SourceExcerpts = sourceExcerpts,
                    Bookmarks = bookmarks.Where(b => !IsDeletedMediaBookmark(b)).ToList(),
                    Matches = matches is { Count: > 0 } ? matches.OrderBy(m => m.StartTime).ToList() : null,
                    FileName = contentFileName,
                    FilePath = filePath,
                    FileSize = displaySize,
                    FileSizeKb = sizeKb,
                    CreatedAt = createdAt ?? DateTime.Now,
                    RecordingStartedAt = recordingStartedAt?.ToUniversalTime(),
                    ExportedAt = exportedAt,
                    Duration = duration,
                    AudioTrackNames = audioTrackNames,
                    AudioTrackTypes = audioTrackTypes,
                    IgdbId = igdbId,
                    GameExePath = gameExePath,
                    IsImported = isImported,
                    Compressed = compressed,
                    Webcam = webcam
                };

                await MetadataWriteLock.WaitAsync();
                try
                {
                    // Both the folder sync and a recording/import finalizer may discover the
                    // same video before AppState refreshes. Keep a single on-disk claim.
                    metadataContent.Id = FindContentIdForFilePath(type, filePath) ?? NewContentId();
                    await WriteMetadataAtomically(FolderNames.GetMetadataFilePath(type, metadataContent.Id), metadataContent);
                    NotifyCatalogChanged();
                }
                finally
                {
                    MetadataWriteLock.Release();
                }

                await EmbeddedMetadataService.EmbedAsync(metadataContent, prepareIndex: true, finalizedRecording: finalizedRecording);
                return metadataContent.Id;
            }
            catch (Exception ex)
            {
                Log.Error($"Error creating metadata file: {ex.Message}");
                return null;
            }
        }

        public static string NewContentId() => Guid.NewGuid().ToString("N");

        internal static void ApplyClipRecordingFileTimes(Content content, string filePath)
        {
            if (content.Type != Content.ContentType.Clip || !content.ExportedAt.HasValue || content.CreatedAt == default)
                return;

            try
            {
                DateTime recordedEndUtc = content.CreatedAt.ToUniversalTime();
                File.SetLastWriteTimeUtc(filePath, recordedEndUtc);
                if (OperatingSystem.IsWindows())
                    File.SetCreationTimeUtc(filePath, recordedEndUtc);
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Could not set the recording time on clip file {Path}", filePath);
            }
        }

        // The startup content load and the migrations backfill the same legacy files concurrently.
        // Serializing the check-then-write prevents two ids from ever being claimed for one video.
        private static readonly object _ensureContentIdLock = new();

        /// <summary>
        /// Gives metadata written before ids existed an id, and moves its file-name keyed thumbnail
        /// and waveform to the id-based names. Returns true when the content was updated.
        /// </summary>
        public static bool EnsureContentId(string metadataFilePath, Content content)
        {
            if (!string.IsNullOrEmpty(content.Id))
                return false;

            lock (_ensureContentIdLock)
            {
                if (!string.IsNullOrEmpty(content.Id))
                    return false;

                // A concurrent caller (migration 0014 vs. the content load) may have already claimed
                // this video under its own id. Reuse it instead of writing a second id-keyed entry.
                string? existingId = FindContentIdForFilePath(content.Type, content.FilePath);
                if (existingId != null)
                {
                    content.Id = existingId;
                    MoveSidecarsToId(metadataFilePath, content.Type, existingId);
                    DeleteLegacyMetadata(metadataFilePath, FolderNames.GetMetadataFilePath(content.Type, existingId));
                    return false;
                }

                content.Id = NewContentId();
                string legacyName = Path.GetFileNameWithoutExtension(metadataFilePath);

                // Metadata first: if this throws, nothing has moved yet and the old naming still resolves.
                string newMetadataFilePath = FolderNames.GetMetadataFilePath(content.Type, content.Id);
                File.WriteAllText(newMetadataFilePath, JsonSerializer.Serialize(content, _jsonOptions));

                MoveSidecarsToId(metadataFilePath, content.Type, content.Id);
                DeleteLegacyMetadata(metadataFilePath, newMetadataFilePath);

                return true;
            }
        }

        /// <summary>
        /// Returns the id of an existing id-keyed metadata entry in the same folder that already
        /// points at the given video file, or null when the video isn't tracked yet.
        /// </summary>
        private static string? FindContentIdForFilePath(Content.ContentType type, string filePath)
        {
            string metadataFolder = FolderNames.GetMetadataFolderPath(type);
            if (!Directory.Exists(metadataFolder)) return null;

            string normalizedPath = PathUtils.Normalize(filePath);
            foreach (var existingMetadataFilePath in Directory.EnumerateFiles(metadataFolder, "*.json"))
            {
                if (Path.GetFileName(existingMetadataFilePath).StartsWith('.')) continue;

                try
                {
                    var existing = JsonSerializer.Deserialize<Content>(File.ReadAllText(existingMetadataFilePath));
                    if (existing == null || existing.Type != type || string.IsNullOrEmpty(existing.Id) ||
                        existing.Id != Path.GetFileNameWithoutExtension(existingMetadataFilePath)) continue;
                    var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
                    if (string.Equals(PathUtils.Normalize(existing.FilePath), normalizedPath, comparison))
                        return existing.Id;
                }
                catch
                {
                    // Unreadable metadata can't claim a video
                }
            }
            return null;
        }

        private static void MoveSidecarsToId(string metadataFilePath, Content.ContentType type, string id)
        {
            string legacyName = Path.GetFileNameWithoutExtension(metadataFilePath);
            MoveSidecar(PathUtils.Combine(FolderNames.GetThumbnailsFolderPath(type), $"{legacyName}.jpeg"),
                        FolderNames.GetThumbnailFilePath(type, id));
            MoveSidecar(PathUtils.Combine(FolderNames.GetWaveformsFolderPath(type), $"{legacyName}.peaks.json"),
                        FolderNames.GetWaveformFilePath(type, id));
        }

        private static void DeleteLegacyMetadata(string metadataFilePath, string newMetadataFilePath)
        {
            if (string.Equals(PathUtils.Normalize(metadataFilePath), newMetadataFilePath, StringComparison.OrdinalIgnoreCase))
                return;

            try
            {
                if (File.Exists(metadataFilePath))
                    File.Delete(metadataFilePath);
            }
            catch (Exception ex)
            {
                // Both the old and the new metadata remain. The new one is id-keyed and the load-time
                // backfill reuses its id for the old file, so this resolves without duplicates.
                Log.Warning($"Failed deleting legacy metadata {metadataFilePath}: {ex.Message}");
            }
        }

        private static void MoveSidecar(string from, string to)
        {
            try
            {
                if (File.Exists(from))
                    File.Move(from, to, true);
            }
            catch (Exception ex)
            {
                Log.Warning($"Failed moving sidecar {from} -> {to}: {ex.Message}");
            }
        }

        // Serializes sidecar read-modify-write so concurrent writers don't drop each other's changes; update actions must not re-enter
        internal static readonly SemaphoreSlim MetadataWriteLock = new(1, 1);
        private static long _metadataCreationVersion;
        internal static long MetadataCreationVersion => Interlocked.Read(ref _metadataCreationVersion);
        internal static long NotifyCatalogChanged() => Interlocked.Increment(ref _metadataCreationVersion);

        internal static async Task WriteMetadataAtomically(string path, Content content)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            string temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                await File.WriteAllTextAsync(temporary, JsonSerializer.Serialize(content, _jsonOptions));
                File.Move(temporary, path, true);
            }
            finally
            {
                File.Delete(temporary);
            }
        }

        public static async Task<Content?> UpdateMetadataFile(string metadataFilePath, Action<Content> updateAction)
        {
            await MetadataWriteLock.WaitAsync();
            try
            {
                if (!File.Exists(metadataFilePath))
                {
                    Log.Error($"Metadata file not found: {metadataFilePath}");
                    return null;
                }

                string metadataJson = await File.ReadAllTextAsync(metadataFilePath);
                var content = JsonSerializer.Deserialize<Content>(metadataJson);

                if (content == null)
                {
                    Log.Error($"Failed to deserialize metadata: {metadataFilePath}");
                    return null;
                }

                updateAction(content);

                await WriteMetadataAtomically(metadataFilePath, content);

                return content;
            }
            catch (Exception ex)
            {
                Log.Error($"Error updating metadata file {metadataFilePath}: {ex.Message}");
                return null;
            }
            finally
            {
                MetadataWriteLock.Release();
            }
        }

        public static async Task SyncContentGameNamesByIgdb()
        {
            // The catalog may arrive after the first library scan resolves legacy screenshot filenames.
            ScreenshotService.RefreshLibrary();
            var list = AppState.Instance.Content;
            if (list == null || list.Count == 0) return;

            int changed = await ReconcileGameNamesByIgdb(list);
            if (changed > 0)
            {
                AppState.Instance.SetContent(list, sendToFrontend: true);
            }
        }

        public static async Task<int> ReconcileGameNamesByIgdb(List<Content> contents)
        {
            if (contents == null || contents.Count == 0) return 0;

            var idToName = GameUtils.GetIgdbIdToNameMap();
            if (idToName.Count == 0) return 0;

            int changedCount = 0;
            int errorCount = 0;

            foreach (var content in contents)
            {
                try
                {
                    if (content.IgdbId is not int igdbId) continue;
                    if (!idToName.TryGetValue(igdbId, out string? canonicalName) || string.IsNullOrEmpty(canonicalName)) continue;
                    if (string.Equals(content.Game, canonicalName, StringComparison.Ordinal)) continue;

                    string newSanitized = StorageService.SanitizeGameNameForFolder(canonicalName);

                    string? newFilePath = null;
                    bool moved = false;

                    if (!string.IsNullOrEmpty(content.FilePath) && File.Exists(content.FilePath))
                    {
                        string? currentDir = Path.GetDirectoryName(content.FilePath);
                        string? typeFolder = currentDir != null ? Path.GetDirectoryName(currentDir) : null;
                        string typeFolderName = FolderNames.GetVideoFolderName(content.Type);

                        // Files saved without a game subfolder stay where they are
                        if (!string.IsNullOrEmpty(typeFolder) &&
                            string.Equals(Path.GetFileName(typeFolder), typeFolderName, StringComparison.OrdinalIgnoreCase) &&
                            !string.Equals(Path.GetFileName(currentDir), typeFolderName, StringComparison.OrdinalIgnoreCase))
                        {
                            string newDir = PathUtils.Combine(typeFolder, newSanitized);
                            string candidatePath = PathUtils.Combine(newDir, Path.GetFileName(content.FilePath));

                            bool sameAsCurrent = string.Equals(
                                Path.GetFullPath(candidatePath),
                                Path.GetFullPath(content.FilePath),
                                StringComparison.OrdinalIgnoreCase);

                            if (!sameAsCurrent)
                            {
                                if (File.Exists(candidatePath))
                                {
                                    Log.Warning("Skipping move for {File}: destination already exists at {Dest}", content.FilePath, candidatePath);
                                }
                                else
                                {
                                    Directory.CreateDirectory(newDir);
                                    File.Move(content.FilePath, candidatePath);
                                    newFilePath = candidatePath;
                                    moved = true;
                                    Log.Information("Moved content for IGDB {Id}: {Old} -> {New}", igdbId, content.FilePath, candidatePath);
                                }
                            }
                        }
                    }

                    string sidecar = FolderNames.GetMetadataFilePath(content.Type, content.Id);
                    await UpdateMetadataFile(sidecar, c =>
                    {
                        c.Game = canonicalName;
                        if (moved && newFilePath != null) c.FilePath = newFilePath;
                    });

                    content.Game = canonicalName;
                    if (moved && newFilePath != null) content.FilePath = newFilePath;
                    EmbeddedMetadataService.Schedule(content.Id);

                    changedCount++;
                }
                catch (Exception ex)
                {
                    errorCount++;
                    Log.Error(ex, "Failed reconciling game name for content {File}", content?.FilePath ?? "(unknown)");
                }
            }

            if (changedCount > 0 || errorCount > 0)
            {
                Log.Information("ReconcileGameNamesByIgdb: changed={Changed}, errors={Errors}", changedCount, errorCount);
            }

            return changedCount;
        }

        private static readonly SemaphoreSlim _gameFolderMoveLock = new(1, 1);

        /// <summary>
        /// Moves library videos and screenshots into or out of game subfolders to match the setting.
        /// </summary>
        public static async Task ApplyGameSubfoldersAsync()
        {
            using var work = BackgroundWork.Begin();
            await _gameFolderMoveLock.WaitAsync();
            try
            {
                if (MigrationService.IsRunning)
                    await MigrationService.WaitForMigrationsAsync();

                bool useGameFolders = Settings.Instance.GameSubfolders;
                string root = Settings.Instance.ContentFolder;
                int moved = 0;
                int failed = 0;

                foreach (var content in AppState.Instance.Content.ToList())
                {
                    try
                    {
                        if (string.IsNullOrEmpty(content.FilePath) || !File.Exists(content.FilePath)) continue;

                        string typeFolder = Path.GetFullPath(PathUtils.Combine(root, FolderNames.GetVideoFolderName(content.Type)));
                        string currentDir = Path.GetFullPath(Path.GetDirectoryName(content.FilePath)!);
                        bool isFlat = string.Equals(currentDir, typeFolder, StringComparison.OrdinalIgnoreCase);
                        bool isInGameFolder = string.Equals(Path.GetDirectoryName(currentDir), typeFolder, StringComparison.OrdinalIgnoreCase);

                        // Imported videos outside the recording folder are left alone
                        if (useGameFolders ? !isFlat : !isInGameFolder) continue;

                        string destDir = useGameFolders
                            ? PathUtils.Combine(typeFolder, StorageService.SanitizeGameNameForFolder(content.Game ?? "Unknown"))
                            : typeFolder;
                        string destPath = PathUtils.Combine(destDir, Path.GetFileName(content.FilePath));

                        if (File.Exists(destPath))
                        {
                            Log.Warning("Skipping move for {File}: destination already exists at {Dest}", content.FilePath, destPath);
                            failed++;
                            continue;
                        }

                        bool ok = await ContentMigrationService.MoveIntoLibrary(content, destPath, root);

                        if (!ok)
                        {
                            failed++;
                            continue;
                        }
                        moved++;
                    }
                    catch (Exception ex)
                    {
                        failed++;
                        Log.Warning("Could not move {File}: {Message}", content.FilePath, ex.Message);
                    }
                }

                Log.Information("Moved {Moved} videos {Direction} game folders ({Failed} skipped)", moved, useGameFolders ? "into" : "out of", failed);
                // Reload from the sidecars, a library reload during the run may have dropped moved videos
                if (moved > 0)
                    await SettingsService.LoadContentFromFolderIntoState();
                else
                    ScreenshotService.RefreshLibrary();
            }
            finally
            {
                _gameFolderMoveLock.Release();
            }
        }

        private static async Task<string> CacheIdentity(string path, Content.ContentType type, string id)
        {
            // The old filename-based migration creates caches before it assigns
            // IDs. Current items must still own both their metadata and their MP4.
            if (!Guid.TryParseExact(id, "N", out _) && !File.Exists(FolderNames.GetMetadataFilePath(type, id)))
                return LibraryVideoIndex.ReadIdentity(path) ?? throw new IOException("Missing media for legacy cache.");
            return (await PendingVideo.ReadPublished(path, type, id)).LibraryFileIdentity!;
        }

        public static async Task CreateThumbnail(string filePath, Content.ContentType type, string? id)
        {
            using var job = VideoAccess.TryStartCache(filePath);
            if (job == null || !File.Exists(filePath)) return;
            string? temp = null;
            try
            {
                if (string.IsNullOrEmpty(id))
                {
                    Log.Warning($"Skipping thumbnail for {filePath}: no content id");
                    return;
                }

                string thumbnailsFolderPath = FolderNames.GetThumbnailsFolderPath(type);
                if (!Directory.Exists(thumbnailsFolderPath))
                {
                    Directory.CreateDirectory(thumbnailsFolderPath);
                }

                string thumbnailFilePath = FolderNames.GetThumbnailFilePath(type, id);

                if (!FFmpegService.FFmpegExists())
                {
                    Log.Information("FFmpeg binary not found!");
                    return;
                }

                var identity = await CacheIdentity(filePath, type, id);
                temp = $"{thumbnailFilePath}.{Guid.NewGuid():N}.tmp.jpeg";
                await FFmpegService.CreateThumbnailFile(filePath, temp, token: job.Token);
                if (identity != await CacheIdentity(filePath, type, id)) return;
                job.Token.ThrowIfCancellationRequested();
                File.Move(temp, thumbnailFilePath, true);
                Log.Information($"Thumbnail successfully created at: {thumbnailFilePath}");
            }
            catch (OperationCanceledException) when (job.Token.IsCancellationRequested) { }
            catch (Exception ex)
            {
                Log.Error($"Error creating thumbnail: {ex.Message}");
            }
            finally { RemoveTemp(temp); }
        }

        private static void RemoveTemp(string? temp)
        {
            if (temp == null) return;
            try { File.Delete(temp); }
            catch (Exception ex) { Log.Warning(ex, "Unable to clean up cache file {Path}", temp); }
        }

        private static readonly ConcurrentDictionary<(Content.ContentType, string), int> WaveformProgress = new();

        internal static async Task SendActiveWaveforms()
        {
            foreach (var ((type, id), percent) in WaveformProgress)
                await MessageService.SendFrontendMessage("WaveformProgress", new { id, type = type.ToString(), percent });
        }

        private static readonly SemaphoreSlim WaveformSlots = new(2, 2);

        // Start synchronously so the cache job is registered before the export
        // releases its read reservation. Only this cache can be cancelled by deletion.
        internal static void QueueWaveform(string path, Content.ContentType type, string? id)
        {
            _ = Run();
            async Task Run()
            {
                using var work = BackgroundWork.Begin(writesLibrary: false);
                try { await CreateWaveformFile(path, type, id); }
                catch (Exception ex) { Log.Warning(ex, "Unable to cache waveform for {Path}", path); }
            }
        }

        // A live cache belongs to one player snapshot. Closing it must never
        // cancel a library job for the same recording or purge a neighbor.
        internal sealed class LiveWaveform
        {
            private readonly CancellationTokenSource _stop = new();
            private readonly Task _work;
            internal CancellationToken Token => _stop.Token;
            internal bool Finished => _work.IsCompleted;
            internal (string Path, VideoFile.Stamp Stamp)? Published { get; set; }
            internal LiveWaveform(Content source)
            {
                _work = Task.Run(() => CreateWaveformCore(source.FilePath, source.Type, source.Id, this));
            }

            internal async Task ReleaseAsync()
            {
                try
                {
                    await _stop.CancelAsync();
                    await _work;
                    if (Published is { } own)
                    {
                        WaveformView.Release(own.Path);
                        if (File.Exists(own.Path)) VideoFile.RemoveUnindexed(own.Path, own.Stamp);
                    }
                }
                catch (Exception ex) { Log.Warning(ex, "Unable to release a live waveform"); }
                finally { _stop.Dispose(); }
            }
        }

        public static Task CreateWaveformFile(string videoFilePath, Content.ContentType type, string? id) =>
            CreateWaveformCore(videoFilePath, type, id, null);

        private static async Task CreateWaveformCore(string videoFilePath, Content.ContentType type, string? id, LiveWaveform? live)
        {
            using var job = VideoAccess.TryStartCache(videoFilePath);
            if (job == null) return;
            using var linked = live == null ? null : CancellationTokenSource.CreateLinkedTokenSource(live.Token, job.Token);
            var token = linked?.Token ?? job.Token;
            string? waveformJsonPathTemp = null;
            bool started = false, admitted = false;
            try
            {
                if (string.IsNullOrEmpty(id))
                {
                    Log.Warning($"Skipping waveform for {videoFilePath}: no content id");
                    return;
                }
                if (!WaveformProgress.TryAdd((type, id), 0)) return;
                started = true;
                Task SendProgress(int percent) =>
                    MessageService.SendFrontendMessage("WaveformProgress", new { id, type = type.ToString(), percent });
                void Report(int percent)
                {
                    if (WaveformProgress[(type, id)] >= percent) return;
                    WaveformProgress[(type, id)] = percent;
                    _ = SendProgress(percent);
                }
                await SendProgress(0);
                await WaveformSlots.WaitAsync(token);
                admitted = true;
                if (!FFmpegService.FFmpegExists() || !File.Exists(videoFilePath))
                    throw new FileNotFoundException("Missing waveform input or FFmpeg.");
                string waveformFolderPath = FolderNames.GetWaveformsFolderPath(type);
                Directory.CreateDirectory(waveformFolderPath);
                waveformJsonPathTemp = PathUtils.Combine(waveformFolderPath, $"{id}.{Guid.NewGuid():N}.peaks.tmp");
                string waveformJsonPath = FolderNames.GetWaveformFilePath(type, id);
                var identity = live == null ? await CacheIdentity(videoFilePath, type, id) : null;

                // Decode audio to raw mono 16-bit PCM at a modest sample rate for efficiency.
                // A Full Mix track already contains every source, so only multi-track files
                // without one need all their tracks decoded and mixed.
                int sampleRate = 11025;
                double columnsPerSecond = 50.0;
                int samplesPerPixel = Math.Max(1, (int)Math.Ceiling(sampleRate / columnsPerSecond));

                var audioTrackNames = await Mp4BoxReader.ReadAudioTrackNamesAsync(videoFilePath);
                int audioStreamCount = audioTrackNames is not { Count: > 0 } || audioTrackNames[0] == "Full Mix" ? 1 : audioTrackNames.Count;
                var duration = await FFmpegService.GetVideoDuration(videoFilePath, maxRetries: 1, token: token);

                // Stream PCM directly from FFmpeg and compute min/max pairs as 8-bit integers
                // similar to audiowaveform output, without writing a temporary PCM file to disk.
                int capacity = (int)Math.Clamp(Math.Ceiling(duration.TotalSeconds * columnsPerSecond) * 2, 0, 12_000_000);
                var data = new List<sbyte>(capacity);
                long samplesRead = 0;
                await FFmpegService.StreamPcmAudio(videoFilePath, pcmStream =>
                {
                    // Align reads to whole columns even when Windows splits pipe writes.
                    // ReadAtLeast returns a short final batch at EOF. Never pad the tail.
                    int size = 128 * samplesPerPixel * sizeof(short);
                    byte[] buffer = ArrayPool<byte>.Shared.Rent(size);
                    try
                    {
                        int read;
                        while ((read = pcmStream.ReadAtLeast(buffer.AsSpan(0, size), size, throwOnEndOfStream: false)) > 0)
                        {
                            token.ThrowIfCancellationRequested();
                            if ((read & 1) != 0) throw new InvalidDataException("Incomplete PCM sample.");
                            var samples = MemoryMarshal.Cast<byte, short>(buffer.AsSpan(0, read));
                            samplesRead += samples.Length;
                            while (!samples.IsEmpty)
                            {
                                int length = Math.Min(samples.Length, samplesPerPixel);
                                AppendPeak(data, samples[..length]);
                                samples = samples[length..];
                            }
                            if (duration.TotalSeconds > 0) Report((int)(98 * Math.Clamp(samplesRead / (sampleRate * duration.TotalSeconds), 0, 1)));
                        }
                    }
                    finally
                    {
                        ArrayPool<byte>.Shared.Return(buffer);
                    }
                }, sampleRate, audioStreamCount, token);

                if (data.Count == 0) throw new InvalidDataException("No audio samples for this waveform.");
                Report(99);

                var wrapper = new
                {
                    version = 2,
                    channels = 1,
                    sample_rate = sampleRate,
                    samples_per_pixel = samplesPerPixel,
                    bits = 8,
                    length = data.Count,
                    data
                };
                await using (var output = new FileStream(waveformJsonPathTemp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536, true))
                    await JsonSerializer.SerializeAsync(output, wrapper, cancellationToken: token);
                if (live == null && identity != await CacheIdentity(videoFilePath, type, id))
                    throw new IOException("The source changed while its waveform was being prepared.");
                token.ThrowIfCancellationRequested();
                if (live != null)
                {
                    var stamp = VideoFile.Inspect(waveformJsonPathTemp) ?? throw new IOException("Cannot verify the live waveform.");
                    File.Move(waveformJsonPathTemp, waveformJsonPath);
                    live.Published = (waveformJsonPath, stamp);
                }
                else File.Move(waveformJsonPathTemp, waveformJsonPath, true);
                Log.Information($"Waveform JSON successfully created at: {waveformJsonPath}");
                await MessageService.SendFrontendMessage("WaveformCreated", new { id, type = type.ToString() });
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { }
            catch (Exception ex)
            {
                Log.Error($"Error creating waveform JSON: {ex.Message}");
                if (started && !token.IsCancellationRequested)
                    await MessageService.SendFrontendMessage("WaveformFailed", new { id, type = type.ToString() });
            }
            finally
            {
                if (admitted) WaveformSlots.Release();
                RemoveTemp(waveformJsonPathTemp);
                if (started)
                {
                    WaveformProgress.TryRemove((type, id!), out _);
                    await MessageService.SendFrontendMessage("WaveformProgress", new { id, type = type.ToString(), percent = (int?)null });
                }
            }
        }

        private static void AppendPeak(List<sbyte> data, ReadOnlySpan<short> samples)
        {
            short min = short.MaxValue;
            short max = short.MinValue;
            if (Vector.IsHardwareAccelerated && samples.Length >= Vector<short>.Count)
            {
                var low = new Vector<short>(samples);
                var high = low;
                samples = samples[Vector<short>.Count..];
                while (samples.Length >= Vector<short>.Count)
                {
                    var values = new Vector<short>(samples);
                    low = Vector.Min(low, values);
                    high = Vector.Max(high, values);
                    samples = samples[Vector<short>.Count..];
                }
                for (int i = 0; i < Vector<short>.Count; i++)
                {
                    min = Math.Min(min, low[i]);
                    max = Math.Max(max, high[i]);
                }
            }
            foreach (short sample in samples)
            {
                min = Math.Min(min, sample);
                max = Math.Max(max, sample);
            }
            data.Add((sbyte)Math.Clamp(Math.Round(min / 256.0), -128, 127));
            data.Add((sbyte)Math.Clamp(Math.Round(max / 256.0), -128, 127));
        }

        public static async Task<TimeSpan> GetVideoDurationAsync(string videoFilePath)
        {
            try
            {
                return await FFmpegService.GetVideoDuration(videoFilePath);
            }
            catch (Exception ex)
            {
                Log.Error($"Error getting video duration: {ex.Message}");
                return TimeSpan.Zero;
            }
        }

        public static async Task<bool> DeleteContent(string filePath, Content.ContentType type, string? id, bool sendToFrontend = true, bool reloadState = true, bool replacingOriginal = false)
        {
            if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(filePath)) return false;
            var expected = AppState.Instance.Content.FirstOrDefault(c => c.Id == id && c.Type == type);
            try
            {
                if (expected != null && !VideoAccess.Same(expected.FilePath, filePath)) return false;
                return await RemoveVideo(filePath, type, id, expected?.LibraryFileIdentity, replacingOriginal: replacingOriginal);
            }
            finally
            {
                if (reloadState) await SettingsService.LoadContentFromFolderIntoState(sendToFrontend);
            }
        }

        // Automatic cleanup and export completion use the same path and identity checks as the gallery.
        internal static async Task<bool> RemoveVideo(string filePath, Content.ContentType type, string id, string? expectedIdentity,
            Func<bool>? stillEligible = null, VideoAccess.ReadLease? owner = null, bool metadataLockHeld = false, bool replacingOriginal = false)
        {
            if (string.IsNullOrWhiteSpace(id) || id != Path.GetFileName(id) || !VideoFile.IsManaged(filePath, type)
                || !VideoAccess.TryBeginChange(filePath, allowPlayer: stillEligible == null, owner: owner)) return false;
            bool removed = false;
            try
            {
                if (!await VideoAccess.DrainCaches(filePath)) return false;
                if (!metadataLockHeld) await MetadataWriteLock.WaitAsync();
                try
                {
                    string sidecar = FolderNames.GetMetadataFilePath(type, id);
                    if (!File.Exists(sidecar)) return false;
                    var current = JsonSerializer.Deserialize<Content>(await File.ReadAllTextAsync(sidecar));
                    if (current == null || current.Id != id || current.Type != type || !VideoAccess.Same(current.FilePath, filePath)
                        || (stillEligible != null && (current.IsImported || current.ProtectFromCleanup))
                        || string.IsNullOrEmpty(current.LibraryFileIdentity)
                        || (expectedIdentity != null && current.LibraryFileIdentity != expectedIdentity))
                    {
                        Log.Warning("Video {Id} has changed or cannot be identified. Keeping it", id);
                        return false;
                    }

                    // Give a closing player time to release the file. Check both the policy and
                    // the identity on every attempt. Never delete an untracked replacement.
                    for (int attempt = 0; ; attempt++)
                    {
                        if (LibraryFolderSync.IsRecordingPath(filePath) || !VideoFile.IsManaged(filePath, type)
                            || (stillEligible != null && (!stillEligible() || MessageService.IsViewing(filePath)))) return false;
                        try
                        {
                            removed = VideoFile.Remove(filePath, current.LibraryFileIdentity);
                            break;
                        }
                        catch (IOException) when (attempt < 2 && stillEligible == null)
                        {
                            await Task.Delay(250);
                        }
                    }
                    if (!removed)
                    {
                        Log.Warning("The file at {Path} no longer matches video {Id}. Keeping it", filePath, id);
                        return false;
                    }
                    NotifyCatalogChanged();
                    if (!replacingOriginal)
                    {
                        if (type == Content.ContentType.Buffer) RemoveBookmarksForDeletedMedia(BookmarkType.ReplaySaved, id);
                        else if (type is Content.ContentType.Clip or Content.ContentType.Highlight) RemoveBookmarksForDeletedMedia(BookmarkType.ClipSaved, id);
                        if (current.Webcam?.FilePath is { Length: > 0 } camera && VideoFile.IsInFolder(camera, FolderNames.Webcam)
                            && !AppState.Instance.Content.Any(c => c.Id != id && c.Webcam?.FilePath is { Length: > 0 } other && VideoAccess.Same(other, camera)))
                            DeleteWebcamFile(current.Webcam);
                    }
                    File.Delete(sidecar);
                    RemoveTemp(FolderNames.GetThumbnailFilePath(type, id));
                    RemoveTemp(FolderNames.GetWaveformFilePath(type, id));
                    Log.Information("Deleted verified video {Id} at {Path}", id, filePath);
                }
                finally
                {
                    if (!metadataLockHeld) MetadataWriteLock.Release();
                }
                string? directory = Path.GetDirectoryName(filePath);
                if (directory != null && !VideoAccess.Same(directory, FolderNames.GetVideoFolderPath(Settings.Instance.ContentFolder, type))
                    && !VideoAccess.Same(directory, Path.Combine(Settings.Instance.ContentFolder, FolderNames.GetLegacyVideoFolderName(type)))
                    && !Directory.EnumerateFileSystemEntries(directory).Any()) Directory.Delete(directory);
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Removal of video {Id} failed. Video already removed: {Removed}", id, removed);
            }
            finally { VideoAccess.EndChange(filePath); }
            return removed;
        }

        private static void DeleteWebcamFile(WebcamLayer camera)
        {
            try
            {
                if (camera.LibraryFileIdentity == null || !VideoFile.IsInFolder(camera.FilePath, FolderNames.Webcam)
                    || !VideoFile.Remove(camera.FilePath, camera.LibraryFileIdentity))
                    Log.Warning("Keeping the unverified webcam file at {Path}", camera.FilePath);
            }
            catch (Exception ex) { Log.Warning(ex, "Unable to remove the webcam file at {Path}", camera.FilePath); }
        }

        public static (string displaySize, long sizeKb) GetFileSize(string filePath)
        {
            try
            {
                long bytes = new FileInfo(filePath).Length;
                return (FormatFileSize(bytes), bytes / 1024);
            }
            catch (Exception ex)
            {
                Log.Error($"Error getting file size: {ex.Message}");
                return ("Unknown", 0);
            }
        }

        internal static string FormatFileSize(long bytes)
        {
            double megabytes = bytes / (1024.0 * 1024.0);
            return megabytes > 1000 ? $"{megabytes / 1024.0:F2} GB" : $"{megabytes:F2} MB";
        }

        /// <summary>
        /// Adds the bookmarks a content item doesn't have yet (matched by id) to its metadata and video file.
        /// Never throws, since callers include fire-and-forget bookmark propagation from game integrations.
        /// </summary>
        public static async Task AddBookmarks(string contentId, List<Bookmark> bookmarks)
        {
            if (bookmarks.Count == 0)
                return;

            try
            {
                var contentItem = AppState.Instance.Content.FirstOrDefault(c => c.Id == contentId);
                if (contentItem == null)
                    return;

                // Metadata written before bookmarks existed can deserialize with a null list
                var existing = contentItem.GetBookmarks();
                var newBookmarks = bookmarks.Where(b => !existing.Any(e => e.Id == b.Id)).ToList();
                if (newBookmarks.Count == 0)
                    return;

                List<Bookmark> added = [];
                var content = await UpdateMetadataFile(FolderNames.GetMetadataFilePath(contentItem.Type, contentId), c =>
                {
                    c.Bookmarks ??= [];
                    added = newBookmarks.Where(b => !IsDeletedMediaBookmark(b) && !c.Bookmarks.Any(e => e.Id == b.Id)).ToList();
                    c.Bookmarks.AddRange(added);
                    if (added.Count > 0) c.PendingChapterRevision = Guid.NewGuid();
                });
                if (content == null || added.Count == 0)
                    return;

                contentItem.Bookmarks ??= [];
                foreach (var bookmark in added)
                    contentItem.AddBookmark(bookmark);
                EmbeddedMetadataService.Schedule(contentId);
                Log.Information($"Added {added.Count} bookmarks to {contentItem.FilePath}");
            }
            catch (Exception ex)
            {
                Log.Error($"Error adding bookmarks to {contentId}: {ex.Message}");
            }
        }

        /// <summary>
        /// Changes a content item's bookmarks in its metadata and video file. Never throws.
        /// </summary>
        public static async Task UpdateBookmarks(string contentId, Action<List<Bookmark>> update)
        {
            try
            {
                var contentItem = AppState.Instance.Content.FirstOrDefault(c => c.Id == contentId);
                if (contentItem == null)
                    return;

                var content = await UpdateMetadataFile(FolderNames.GetMetadataFilePath(contentItem.Type, contentId), c =>
                {
                    c.Bookmarks ??= [];
                    update(c.Bookmarks);
                    c.PendingChapterRevision = Guid.NewGuid();
                });
                if (content == null)
                    return;

                contentItem.Bookmarks = [.. content.Bookmarks];
                AppState.Instance.NotifyContentUpdated();
                EmbeddedMetadataService.Schedule(contentId);
            }
            catch (Exception ex)
            {
                Log.Error($"Error updating bookmarks of {contentId}: {ex.Message}");
            }
        }

        public static Task HandleAddBookmark(JsonElement message) => EditBookmark(message, delete: false);
        public static Task HandleDeleteBookmark(JsonElement message) => EditBookmark(message, delete: true);

        private static TimeSpan ReadPosition(JsonElement message)
        {
            if (message.TryGetProperty("TimeUs", out var us) && us.TryGetInt64(out long value)
                && value >= 0 && value <= TimeSpan.MaxValue.Ticks / TimeSpan.TicksPerMicrosecond)
                return TimeSpan.FromTicks(value * TimeSpan.TicksPerMicrosecond);
            if (message.TryGetProperty("Time", out var time) && FFmpegService.TryParseMediaTime(time.GetString(), out var position))
                return position;
            throw new InvalidDataException("Invalid bookmark position.");
        }

        private static async Task EditBookmark(JsonElement message, bool delete)
        {
            string? contentId = null;
            int id = 0;
            Bookmark? bookmark = null;
            bool saved = false;
            try
            {
                contentId = message.GetProperty("ContentId").GetString();
                id = message.GetProperty("Id").GetInt32();
                if (string.IsNullOrEmpty(contentId)) throw new InvalidDataException("Missing bookmark target.");
                if (!delete)
                {
                    var type = message.TryGetProperty("Type", out var name) && Enum.TryParse<BookmarkType>(name.GetString(), out var value)
                        ? value : BookmarkType.Manual;
                    bookmark = new Bookmark { Id = id, Type = type, Time = ReadPosition(message) };
                }

                var snapshot = MessageService.LiveContent;
                Content? target;
                if (snapshot != null && snapshot.Id == contentId)
                {
                    if (AppState.Instance.Recording?.EditSnapshotBookmark(snapshot, id, bookmark) == true)
                    {
                        saved = true;
                        return;
                    }
                    // A snapshot can outlive the recording on the player's Back stack.
                    target = AppState.Instance.Content.FirstOrDefault(c => c.Type == Content.ContentType.Session &&
                        VideoAccess.Same(c.FilePath, snapshot.FilePath) && snapshot.RecordingStartedAt.HasValue &&
                        c.GetRecordingStartTime() == snapshot.RecordingStartedAt);
                }
                else target = AppState.Instance.Content.FirstOrDefault(c => c.Id == contentId);
                if (target == null) throw new IOException("Session is no longer available.");

                using var lease = VideoAccess.TryRead(target.FilePath);
                if (lease == null) throw new IOException("The video is being changed.");
                var result = await UpdateMetadataFile(FolderNames.GetMetadataFilePath(target.Type, target.Id), current =>
                {
                    if (current.Id != target.Id || !VideoAccess.Same(current.FilePath, target.FilePath) ||
                        current.LibraryFileIdentity != target.LibraryFileIdentity || (bookmark != null && bookmark.Time > current.Duration))
                        throw new IOException("This video changed.");
                    var previous = current.GetBookmarks().FirstOrDefault(b => b.Id == id);
                    if (bookmark != null && previous != null && (previous.Time != bookmark.Time || previous.Type != bookmark.Type))
                        throw new IOException("Bookmark id already in use.");
                    current.ApplyBookmark(id, bookmark);
                    current.PendingChapterRevision = Guid.NewGuid();
                });
                if (result == null) throw new IOException("The bookmark could not be saved.");
                saved = true;
                target.ApplyBookmark(id, bookmark);
                if (snapshot?.Id == contentId) snapshot.ApplyBookmark(id, bookmark);
                AppState.Instance.NotifyContentUpdated();
                EmbeddedMetadataService.Schedule(target.Id);
            }
            catch (Exception ex) { Log.Warning(ex, "Unable to update bookmark {Id} on {ContentId}", id, contentId); }
            finally
            {
                await MessageService.SendFrontendMessage("BookmarkEditResult", new { contentId, id, delete, bookmark, saved });
                if (saved) await MessageService.SendStateToFrontend("Edited bookmark");
            }
        }

        public static async Task HandleRenameContent(JsonElement message)
        {
            if (!message.TryGetProperty("Id", out var key) || key.GetString() is not string id ||
                !message.TryGetProperty("Title", out var title) || title.GetString() is not string newTitle) return;
            Content? item = AppState.Instance.Content.FirstOrDefault(c => c.Id == id);
            if (item == null || !VideoAccess.TryBeginChange(item.FilePath, allowPlayer: true))
            {
                await MessageService.ShowModal("Could not rename video", "The video is missing or still being used by an export.", "warning");
                return;
            }

            string path = item.FilePath;
            bool renamed = false;
            using var work = BackgroundWork.Begin();
            try
            {
                if (!await VideoAccess.DrainCaches(path)) throw new IOException("The video is still in use.");
                await MetadataWriteLock.WaitAsync();
                try
                {
                    string metadata = FolderNames.GetMetadataFilePath(item.Type, id);
                    var current = JsonSerializer.Deserialize<Content>(await File.ReadAllTextAsync(metadata));
                    if (current == null || current.Id != id || current.Type != item.Type || !VideoAccess.Same(current.FilePath, path)
                        || !VideoFile.IsManaged(path, item.Type) || LibraryFolderSync.IsRecordingPath(path)
                        || current.LibraryFileIdentity == null || current.LibraryFileIdentity != LibraryVideoIndex.ReadIdentity(path)
                        || (item.LibraryFileIdentity != null && item.LibraryFileIdentity != current.LibraryFileIdentity))
                        throw new IOException("The video changed before rename.");

                    current.RecordingStartedAt ??= current.GetRecordingStartTime();
                    string stem = SanitizeFileName(newTitle);
                    if (string.IsNullOrWhiteSpace(newTitle))
                    {
                        var date = current.CreatedAt;
                        if (current.Type != Content.ContentType.Clip || current.ExportedAt == null)
                            date = date.AddTicks(-(date.Ticks % TimeSpan.TicksPerSecond)) - current.Duration;
                        stem = date.ToString("yyyy-MM-dd_HH-mm-ss");
                    }
                    if (string.IsNullOrWhiteSpace(stem)) throw new IOException("The proposed name is invalid.");

                    string directory = Path.GetDirectoryName(path)!;
                    string extension = Path.GetExtension(path);
                    string target = PathUtils.Combine(directory, stem + extension);
                    bool move = !VideoAccess.Same(path, target);
                    if (move)
                    {
                        for (int n = 1; Path.Exists(target); n++)
                            target = PathUtils.Combine(directory, $"{stem} ({n}){extension}");
                        current.FileName = Path.GetFileNameWithoutExtension(target);
                        current.FilePath = target;
                    }
                    current.Title = newTitle;
                    current.PendingChapterRevision = Guid.NewGuid();
                    string temporary = metadata + "." + Guid.NewGuid().ToString("N") + ".tmp";
                    try
                    {
                        await File.WriteAllTextAsync(temporary, JsonSerializer.Serialize(current, _jsonOptions));
                        if (move) File.Move(path, target);
                        try
                        {
                            if (move && LibraryVideoIndex.ReadIdentity(target) != current.LibraryFileIdentity)
                                throw new IOException("The video changed during rename.");
                            File.Move(temporary, metadata, true);
                            NotifyCatalogChanged();
                            renamed = true;
                        }
                        catch
                        {
                            if (move) File.Move(target, path);
                            throw;
                        }
                    }
                    finally { RemoveTemp(temporary); }
                }
                finally { MetadataWriteLock.Release(); }
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Unable to rename video {Id}", id);
                await MessageService.ShowModal("Could not rename video", $"Check the name and close any app using “{item.FileName}” or its metadata, then try again.", "error");
            }
            finally { VideoAccess.EndChange(path); }

            await SettingsService.LoadContentFromFolderIntoState(true);
            if (renamed) EmbeddedMetadataService.Schedule(id);
            if (AppState.Instance.Content.FirstOrDefault(c => c.Id == id) is { } updated)
            {
                if (!File.Exists(FolderNames.GetThumbnailFilePath(updated.Type, id)))
                    _ = Task.Run(() => CreateThumbnail(updated.FilePath, updated.Type, id));
                if (!File.Exists(FolderNames.GetWaveformFilePath(updated.Type, id)))
                    _ = Task.Run(() => CreateWaveformFile(updated.FilePath, updated.Type, id));
            }
        }

        // Saves the editor's webcam visibility and position for one video
        public static async Task HandleSetWebcamLayer(JsonElement message)
        {
            try
            {
                if (!message.TryGetProperty("Id", out JsonElement idElement) || idElement.GetString() is not string id)
                {
                    Log.Error("Id property not found in SetWebcamLayer message.");
                    return;
                }

                Content? contentItem = AppState.Instance.Content.FirstOrDefault(c => c.Id == id);
                if (contentItem?.Webcam == null)
                {
                    Log.Error($"No webcam layer found for {id}");
                    return;
                }

                bool hidden = message.TryGetProperty("Hidden", out JsonElement hiddenElement) ? hiddenElement.GetBoolean() : contentItem.Webcam.Hidden;
                double x = message.TryGetProperty("X", out JsonElement xElement) ? Math.Clamp(xElement.GetDouble(), 0, 100) : contentItem.Webcam.X;
                double y = message.TryGetProperty("Y", out JsonElement yElement) ? Math.Clamp(yElement.GetDouble(), 0, 100) : contentItem.Webcam.Y;
                double size = message.TryGetProperty("Size", out JsonElement sizeElement) ? Math.Clamp(sizeElement.GetDouble(), 5, 50) : contentItem.Webcam.Size;

                var content = await UpdateMetadataFile(FolderNames.GetMetadataFilePath(contentItem.Type, id), c =>
                {
                    if (c.Webcam == null) return;
                    c.Webcam.Hidden = hidden;
                    c.Webcam.X = x;
                    c.Webcam.Y = y;
                    c.Webcam.Size = size;
                });
                if (content?.Webcam == null)
                    return;

                contentItem.Webcam = content.Webcam;
                AppState.Instance.NotifyContentUpdated();
            }
            catch (Exception ex)
            {
                Log.Error($"Error handling SetWebcamLayer: {ex.Message}");
            }
        }

        internal static string SanitizeFileName(string title)
        {
            var invalidChars = new HashSet<char>(Path.GetInvalidFileNameChars());
            var sb = new System.Text.StringBuilder();
            foreach (char c in title)
            {
                if (!invalidChars.Contains(c))
                    sb.Append(c);
            }
            return sb.ToString().Trim();
        }
    }
}
