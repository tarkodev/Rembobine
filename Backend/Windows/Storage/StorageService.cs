using Serilog;
using System.Diagnostics;
using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Recorder;
using Segra.Backend.Media;
using Segra.Backend.Shared;
using Segra.Backend.Core.Models;

namespace Segra.Backend.Windows.Storage
{
    internal class StorageService
    {
        public const long BYTES_PER_GB = 1024L * 1024 * 1024;

        public static string SanitizeGameNameForFolder(string gameName)
        {
            if (string.IsNullOrWhiteSpace(gameName))
                return "Unknown";

            char[] invalidChars = Path.GetInvalidFileNameChars();
            string sanitized = new string(gameName
                .Select(c => invalidChars.Contains(c) ? '_' : c)
                .ToArray());

            sanitized = sanitized.Trim().Trim('.');

            while (sanitized.Contains("__"))
                sanitized = sanitized.Replace("__", "_");

            return string.IsNullOrWhiteSpace(sanitized) ? "Unknown" : sanitized;
        }

        public static string GetOutputFolder(string typeFolder, string? gameName) =>
            Settings.Instance.GameSubfolders
                ? PathUtils.Combine(typeFolder, SanitizeGameNameForFolder(gameName ?? "Unknown"))
                : typeFolder;

        // A drive considered too full to safely start a recording
        public sealed record FullDrive(string Label, string Root, double FreeGb);

        // System and temp drives are considered full below this much free space
        public const long MinimumSystemFreeSpaceBytes = 2L * 1024 * 1024 * 1024; // 2 GB

        // Absolute floor for the while-recording low-space stop. The effective threshold scales up
        // with the configured bitrate (see OBSService), but never drops below this so OBS can always
        // finalize the file cleanly instead of slamming into a completely full disk.
        public const long MinimumRecordingFreeSpaceBytes = 250L * 1024 * 1024; // 250 MB

        internal static string? GetDriveRoot(string path) =>
            OperatingSystem.IsWindows() ? Path.GetPathRoot(path) : path;

        // Returns the free space (in bytes) on the drive holding the content folder,
        // or null if it cannot be determined (so callers can choose not to act on errors).
        public static long? GetContentDriveFreeBytes()
        {
            try
            {
                string contentFolder = Settings.Instance.ContentFolder;
                if (string.IsNullOrEmpty(contentFolder)) return null;

                string? root = GetDriveRoot(contentFolder);
                if (string.IsNullOrEmpty(root)) return null;

                var drive = new DriveInfo(root);
                if (!drive.IsReady) return null;

                return drive.AvailableFreeSpace;
            }
            catch (Exception ex)
            {
                Log.Warning($"Error checking content drive free space: {ex.Message}");
                return null;
            }
        }

        public static (double UsedGb, double FreeGb)? GetContentDriveSpaceGb()
        {
            try
            {
                string contentFolder = Settings.Instance.ContentFolder;
                if (string.IsNullOrEmpty(contentFolder)) return null;

                string? root = GetDriveRoot(contentFolder);
                if (string.IsNullOrEmpty(root)) return null;

                var drive = new DriveInfo(root);
                if (!drive.IsReady || drive.TotalSize <= 0) return null;

                double freeGb = drive.AvailableFreeSpace / (double)BYTES_PER_GB;
                double usedGb = (drive.TotalSize - drive.AvailableFreeSpace) / (double)BYTES_PER_GB;
                return (Math.Round(usedGb, 2), Math.Round(freeGb, 2));
            }
            catch (Exception ex)
            {
                Log.Warning($"Error reading content drive space: {ex.Message}");
                return null;
            }
        }

        // Checks the system (C:) and temp drives; the recording drive has its own bitrate-based check.
        // Returns any drive below MinimumSystemFreeSpaceBytes free, deduplicated by drive root.
        public static List<FullDrive> GetFullDrives()
        {
            var stopwatch = Stopwatch.StartNew();
            var checks = new (string Label, string Path)[]
            {
                ("System drive", Environment.SystemDirectory),
                ("Temp drive", Path.GetTempPath())
            };

            var fullDrives = new List<FullDrive>();
            var seenRoots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (var (label, path) in checks)
            {
                try
                {
                    if (string.IsNullOrEmpty(path)) continue;
                    string? root = GetDriveRoot(path);
                    if (string.IsNullOrEmpty(root)) continue;
                    if (!seenRoots.Add(root)) continue; // same physical drive already checked

                    var drive = new DriveInfo(root);
                    if (!drive.IsReady || drive.TotalSize <= 0) continue;

                    if (drive.AvailableFreeSpace < MinimumSystemFreeSpaceBytes)
                    {
                        fullDrives.Add(new FullDrive(label, root, drive.AvailableFreeSpace / (double)BYTES_PER_GB));
                    }
                }
                catch (Exception ex)
                {
                    Log.Warning($"Error checking drive space for {path}: {ex.Message}");
                }
            }

            stopwatch.Stop();
            Log.Information($"Drive space check took {stopwatch.Elapsed.TotalMilliseconds:F2} ms ({fullDrives.Count} full)");
            return fullDrives;
        }

        public static void UpdateFolderSizeInState(bool sendToFrontend = true)
        {
            ContentFolderUsage usage = ReadContentFolderUsage(Settings.Instance.ContentFolder);
            AppState.Instance.SetContentFolderUsage(usage, sendToFrontend);
            UpdateRecordingDriveSpaceInState(sendToFrontend);
            Log.Information($"Updated folder size in state: {(double)usage.TotalBytes / BYTES_PER_GB:F2} GB");
        }

        public static void UpdateRecordingDriveSpaceInState(bool sendToFrontend = true)
        {
            var driveSpace = GetContentDriveSpaceGb();
            AppState.Instance.SetRecordingDriveSpaceGb(
                driveSpace?.UsedGb,
                driveSpace?.FreeGb,
                sendToFrontend
            );

            if (driveSpace != null)
            {
                Log.Information(
                    $"Updated recording drive space in state: {driveSpace.Value.UsedGb:F2} GB used, {driveSpace.Value.FreeGb:F2} GB free"
                );
            }
            else
            {
                Log.Warning("Recording drive space is unavailable");
            }
        }

        public static async Task EnsureStorageBelowLimit()
        {
            await _autoDeleteLock.WaitAsync();
            try { await ApplyQuota(); }
            finally { _autoDeleteLock.Release(); }
        }

        private static async Task ApplyQuota()
        {
            var quota = StorageQuota.Current;
            if (quota.Limit < 1 || !Directory.Exists(quota.Folder)) return;
            long usage = quota.Measure();
            if (quota != StorageQuota.Current) return;
            Log.Information("Storage usage {Usage:F2} GiB of {Limit} GiB ({Action})",
                (double)usage / BYTES_PER_GB, quota.Limit, quota.Action);
            quota.Observe(usage);
            if (!quota.CanClean || usage <= quota.Bytes) return;
            await ApplyCleanupPlan(quota, PlanCleanup(quota, usage));
        }

        private static readonly SemaphoreSlim _autoDeleteLock = new(1, 1);
        private static System.Threading.Timer? _autoDeleteTimer;

        public static void StartAutoDeleteTimer()
        {
            _autoDeleteTimer ??= new System.Threading.Timer(_ => _ = DeleteExpiredContent(), null, TimeSpan.FromMinutes(1), TimeSpan.FromHours(1));
        }

        // Deletes videos older than the auto-delete age. Imported videos are kept.
        public static async Task DeleteExpiredContent()
        {
            var settings = Settings.Instance;
            if (!settings.AutoDeleteOldContent)
                return;

            if (!await _autoDeleteLock.WaitAsync(0))
                return;

            try
            {
                string root = settings.ContentFolder;
                int days = settings.AutoDeleteAfterDays;
                DateTime cutoff = DateTime.Now.AddDays(-Math.Clamp(days, 1, 36500));
                bool includeClips = settings.AutoDeleteClipsAndHighlights;
                bool Enabled() => settings.AutoDeleteOldContent && settings.ContentFolder == root
                    && settings.AutoDeleteAfterDays == days && settings.AutoDeleteClipsAndHighlights == includeClips;
                static DateTime Saved(Content c) => c.ExportedAt ?? c.CreatedAt;
                bool expired(Content c) => (includeClips || c.Type is Content.ContentType.Session or Content.ContentType.Buffer)
                    && Saved(c) != default && Saved(c) < cutoff && Eligible(c);

                bool changed = false;
                foreach (var item in AppState.Instance.Content.ToArray().Where(expired))
                {
                    if (!Enabled()) break;
                    changed |= await ContentService.RemoveVideo(item.FilePath, item.Type, item.Id, item.LibraryFileIdentity,
                        () => Enabled() && expired(item));
                }
                if (changed) await RefreshAfterCleanup();
            }
            catch (Exception ex)
            {
                Log.Error($"Auto-delete of old videos failed: {ex.Message}");
            }
            finally
            {
                _autoDeleteLock.Release();
            }
        }

        // The size the storage limit is measured against
        internal static long CalculateLimitedSize(string contentFolder)
        {
            var settings = Settings.Instance;
            return ReadContentFolderUsage(contentFolder).CountedBytes(
                settings.ExcludeReplayBufferFromStorageLimit, settings.ExcludeClipsFromStorageLimit);
        }

        internal static ContentFolderUsage ReadContentFolderUsage(string contentFolder)
        {
            if (string.IsNullOrEmpty(contentFolder) || !Directory.Exists(contentFolder))
                return new(0, 0, 0, 0, 0);

            long sessionsBytes = 0;
            long replayBuffersBytes = 0;
            long clipsBytes = 0;
            long highlightsBytes = 0;
            long otherBytes = 0;

            // Count catalogued videos and the recorder's growing outputs. A staging
            // file, a screenshot or a stray MP4 must never evict a recording.
            var managed = new Dictionary<string, Content.ContentType>(VideoAccess.Paths);
            bool current = VideoAccess.Same(contentFolder, Settings.Instance.ContentFolder);
            void Include(string? path, Content.ContentType type)
            {
                if (!string.IsNullOrEmpty(path) && Path.IsPathFullyQualified(path)
                    && Path.GetExtension(path).Equals(".mp4", StringComparison.OrdinalIgnoreCase))
                    managed.TryAdd(VideoAccess.Key(path), type);
            }
            if (current)
            {
                foreach (var item in AppState.Instance.Content.ToArray())
                {
                    Include(item.FilePath, item.Type);
                    Include(item.Webcam?.FilePath, item.Type);
                }
                if (AppState.Instance.Recording is { } recording)
                {
                    foreach (var part in recording.GetFiles()) Include(part.Path, Content.ContentType.Session);
                    Include(recording.Webcam?.FilePath, Content.ContentType.Session);
                }
            }
            var pathComparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
            var options = new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true, AttributesToSkip = FileAttributes.ReparsePoint };
            foreach (string file in Directory.EnumerateFiles(contentFolder, "*", options))
            {
                try
                {
                    string relativePath = Path.GetRelativePath(contentFolder, file);
                    int separator = relativePath.IndexOf(Path.DirectorySeparatorChar);
                    ReadOnlySpan<char> folder = separator < 0 ? default : relativePath.AsSpan(0, separator);

                    // Trash still consumes physical drive space but must not evict other library items.
                    if (folder.Equals(MediaTrash.DirectoryName, pathComparison)) continue;
                    // Directory enumeration can still report zero bytes on NTFS
                    // until OBS closes the muxer. Stat the path directly.
                    long bytes = new FileInfo(file).Length;
                    // For a proposed library we can only estimate the import size.
                    // That estimate is used for a warning, never for cleanup.
                    Content.ContentType? type = current
                        ? managed.TryGetValue(VideoAccess.Key(file), out var known) ? known : null
                        : Path.GetExtension(file).Equals(".mp4", StringComparison.OrdinalIgnoreCase)
                            ? FolderNames.GetContentTypeFromPath(file) : null;
                    switch (type)
                    {
                        case Content.ContentType.Session: sessionsBytes += bytes; break;
                        case Content.ContentType.Buffer: replayBuffersBytes += bytes; break;
                        case Content.ContentType.Clip: clipsBytes += bytes; break;
                        case Content.ContentType.Highlight: highlightsBytes += bytes; break;
                        default: otherBytes += bytes; break;
                    }
                }
                catch (Exception ex)
                {
                    Log.Warning($"Error calculating size for file {PathUtils.Normalize(file)}: {ex.Message}");
                }
            }

            return new(sessionsBytes, replayBuffersBytes, clipsBytes, highlightsBytes, otherBytes);
        }

        /// <summary>
        /// Deletes the oldest sessions and replay buffers when the drive is low on space during a recording,
        /// so the recording can continue. Returns false when it could not reach the threshold.
        /// </summary>
        public static async Task<bool> TryFreeSpaceForRecording(long thresholdBytes, long targetFreeBytes, string? activeFilePath)
        {
            var quota = StorageQuota.Current;
            if (!quota.CanClean) return false;
            var recording = AppState.Instance.Recording;
            if (recording == null || recording.CurrentFile.Path != activeFilePath) return false;
            await _autoDeleteLock.WaitAsync();
            try
            {
                string root = quota.Folder;
                bool includeReplays = !quota.ExcludeReplays;
                bool Enabled() => StorageQuota.Current == quota && ReferenceEquals(recording, AppState.Instance.Recording)
                    && recording.EndTime == null;
                long? available = GetContentDriveFreeBytes();
                if (available == null || !Directory.Exists(root) || !Enabled()) return false;
                if (available >= thresholdBytes) return true;
                targetFreeBytes = Math.Max(thresholdBytes, targetFreeBytes);
                var candidates = GetDeletionCandidates(root, activeFilePath, includeReplays);
                if (candidates.Sum(f => f.Length) < thresholdBytes - available.Value) return false;
                await DeleteOldestContent(candidates, targetFreeBytes - available.Value,
                    () => Enabled() && GetContentDriveFreeBytes() < targetFreeBytes);
                return GetContentDriveFreeBytes() >= thresholdBytes;
            }
            finally { _autoDeleteLock.Release(); }
        }

        // Re-evaluate the same conditions just before a delete, after any waits for
        // earlier operations. The writer reservation itself accounts for other readers.
        private static bool Eligible(Content item)
        {
            if (item.IsImported || item.ProtectFromCleanup || item.Duration <= TimeSpan.Zero
                || string.IsNullOrEmpty(item.Id) || string.IsNullOrEmpty(item.LibraryFileIdentity)
                || !VideoFile.IsManaged(item.FilePath, item.Type) || LibraryFolderSync.IsRecordingPath(item.FilePath)
                || SessionCutService.WaitingForReview(item.Id) || MessageService.IsViewing(item.FilePath) || File.GetLastWriteTimeUtc(item.FilePath) >= DateTime.UtcNow.AddHours(-1)
                || item.ExportedAt?.ToUniversalTime() >= DateTime.UtcNow.AddHours(-1)) return false;
            return !EmbeddedMetadataService.IsUnfinishedFragmented(item.FilePath) && !InterruptedRecording.IsPending(item.FilePath);
        }

        // Only catalogued, finalized recordings are eligible. Never enumerate arbitrary
        // files for removal, not even when an ongoing recording is low on space.
        private static List<FileInfo> GetDeletionCandidates(string contentFolder, string? excludeFilePath = null, bool includeReplayBuffers = true)
        {
            if (!VideoAccess.Same(contentFolder, Settings.Instance.ContentFolder)) return [];
            var result = new List<FileInfo>();
            foreach (var item in AppState.Instance.Content.ToArray())
            {
                if (item.Type != Content.ContentType.Session && !(includeReplayBuffers && item.Type == Content.ContentType.Buffer)) continue;
                try
                {
                    if (string.IsNullOrEmpty(item.FilePath) || (!string.IsNullOrEmpty(excludeFilePath) && VideoAccess.Same(item.FilePath, excludeFilePath))
                        || VideoAccess.IsBusy(item.FilePath) || !Eligible(item)) continue;
                    var info = new FileInfo(item.FilePath);
                    if (info.Exists && info.Length > 0) result.Add(info);
                }
                catch (Exception ex) { Log.Warning(ex, "Skipped inaccessible recording {Id}", item.Id); }
            }
            return result.OrderBy(f => f.CreationTimeUtc).ThenBy(f => f.FullName, VideoAccess.Paths).ToList();
        }

        private static Dictionary<string, Content> CleanupIndex() =>
            AppState.Instance.Content.Where(c => !string.IsNullOrWhiteSpace(c.FilePath))
                .GroupBy(c => VideoAccess.Key(c.FilePath), VideoAccess.Paths)
                .Where(g => g.Count() == 1).ToDictionary(g => g.Key, g => g.Single(), VideoAccess.Paths);

        private static async Task RefreshAfterCleanup()
        {
            UpdateFolderSizeInState(false);
            await SettingsService.LoadContentFromFolderIntoState(true);
        }

        private static async Task<long> DeleteOldestContent(List<FileInfo> deletionCandidates, long spaceToFreeBytes, Func<bool>? canContinue = null)
        {
            long freed = 0;
            int deleted = 0;
            var index = CleanupIndex();
            foreach (var file in deletionCandidates)
            {
                if (freed >= spaceToFreeBytes || canContinue?.Invoke() == false) break;
                if (!index.TryGetValue(VideoAccess.Key(file.FullName), out var item)) continue;
                bool Allowed() => canContinue?.Invoke() != false && Eligible(item) &&
                    (item.Type == Content.ContentType.Session || (item.Type == Content.ContentType.Buffer && !Settings.Instance.ExcludeReplayBufferFromStorageLimit));
                try
                {
                    file.Refresh();
                    if (!file.Exists || !Allowed()) continue;
                    long size = file.Length;
                    string? camera = item.Webcam?.FilePath;
                    long cameraBytes = File.Exists(camera) ? new FileInfo(camera).Length : 0;
                    if (!await ContentService.RemoveVideo(item.FilePath, item.Type, item.Id, item.LibraryFileIdentity, Allowed)) continue;
                    deleted++;
                    if (!File.Exists(file.FullName)) freed += size;
                    if (!File.Exists(camera)) freed += cameraBytes;
                }
                catch (Exception ex) { Log.Warning(ex, "Could not remove recording {Id}", item.Id); }
            }
            if (deleted > 0) await RefreshAfterCleanup();
            Log.Information("Quota cleanup removed {Count} files, {Freed} bytes of {Requested} requested", deleted, freed, spaceToFreeBytes);
            return freed;
        }

        private sealed record CleanupItem(Content Video, string Path, string Identity, long Size, DateTime WriteUtc,
            string? CameraPath, string? CameraIdentity, long CameraSize)
        {
            public long Bytes => Size + CameraSize;
        }

        private sealed record CleanupPlan(long Required, long Freed, List<CleanupItem> Items);

        private static CleanupItem? InspectCandidate(Content video, bool reserved = false)
        {
            try
            {
                var file = new FileInfo(video.FilePath);
                if (!file.Exists || !Eligible(video) || (!reserved && VideoAccess.IsBusy(video.FilePath))
                    || VideoFile.HasSharingLock(video.FilePath)
                    || LibraryVideoIndex.ReadIdentity(video.FilePath) != video.LibraryFileIdentity) return null;
                string? camera = video.Webcam?.FilePath;
                long cameraSize = 0;
                if (!string.IsNullOrEmpty(camera))
                {
                    if (!VideoFile.IsInFolder(camera, FolderNames.Webcam)
                        || string.IsNullOrEmpty(video.Webcam?.LibraryFileIdentity)
                        || LibraryVideoIndex.ReadIdentity(camera) != video.Webcam.LibraryFileIdentity
                        || VideoAccess.IsBusy(camera) || VideoFile.HasSharingLock(camera)
                        || AppState.Instance.Content.Any(c => c.Id != video.Id && c.Webcam?.FilePath is { Length: > 0 } other
                            && VideoAccess.Same(other, camera))) return null;
                    cameraSize = new FileInfo(camera).Length;
                }
                return new(video, video.FilePath, video.LibraryFileIdentity!, file.Length, file.LastWriteTimeUtc,
                    camera, video.Webcam?.LibraryFileIdentity, cameraSize);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                Log.Warning(ex, "Skipping inaccessible quota candidate {Id}", video.Id);
                return null;
            }
        }

        private static CleanupPlan PlanCleanup(StorageQuota quota, long usage)
        {
            long required = Math.Max(0, usage - quota.Bytes);
            long freed = 0;
            var items = new List<CleanupItem>();
            if (required == 0) return new(required, freed, items);
            var index = CleanupIndex();
            foreach (var file in GetDeletionCandidates(quota.Folder, includeReplayBuffers: !quota.ExcludeReplays))
            {
                if (freed >= required) break;
                if (!index.TryGetValue(VideoAccess.Key(file.FullName), out var c) || InspectCandidate(c) is not { } item) continue;
                items.Add(item);
                freed += item.Bytes;
            }
            return new(required, freed, items);
        }

        private static async Task ApplyCleanupPlan(StorageQuota quota, CleanupPlan plan)
        {
            if (plan.Freed < plan.Required)
            {
                Log.Warning("Quota needs {Required} bytes, only {Freed} eligible. Keeping all recordings", plan.Required, plan.Freed);
                return;
            }
            int deleted = 0;
            try
            {
                for (int i = 0; i < plan.Items.Count; i++)
                {
                    var item = plan.Items[i];
                    // This runs inside RemoveVideo, after cache drain and the metadata
                    // lock. Never substitute another recording if the plan went stale.
                    bool StillNeeded()
                    {
                        if (StorageQuota.Current != quota) return false;
                        long required = quota.Measure() - quota.Bytes;
                        if (required <= 0) return false;
                        var index = CleanupIndex();
                        for (int j = i; j < plan.Items.Count && required > 0; j++)
                        {
                            var expected = plan.Items[j];
                            if (!index.TryGetValue(VideoAccess.Key(expected.Path), out var video)
                                || InspectCandidate(video, reserved: j == i) != expected) return false;
                            required -= expected.Bytes;
                        }
                        return required <= 0 && StorageQuota.Current == quota;
                    }
                    if (StorageQuota.Current != quota || !await ContentService.RemoveVideo(item.Path,
                        item.Video.Type, item.Video.Id, item.Identity, StillNeeded)) break;
                    deleted++;
                }
            }
            finally
            {
                if (deleted > 0) await RefreshAfterCleanup();
            }
        }

        internal static object PreviewQuota(int limitGb, bool excludeReplays, bool excludeClips)
        {
            var quota = new StorageQuota(Settings.Instance.ContentFolder, Math.Max(1, limitGb), StorageLimitAction.CleanUp,
                excludeReplays, excludeClips);
            var plan = PlanCleanup(quota, quota.Measure());
            var affected = new List<object>();
            long total = 0;
            foreach (var item in plan.Items)
            {
                var c = item.Video;
                total += item.Bytes;
                affected.Add(new
                {
                    c.Id,
                    name = string.IsNullOrWhiteSpace(c.Title) ? c.FileName : c.Title,
                    c.Game,
                    c.CreatedAt,
                    size = item.Bytes,
                    total,
                    writeUtc = item.WriteUtc,
                    bookmarks = c.GetBookmarks().Length
                });
            }
            return new { required = plan.Required, freed = plan.Freed, affected, reserve = OBSService.GetRecordingFreeSpaceThresholdBytes() };
        }
    }
}
