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
            var settings = Settings.Instance;
            if (settings.UnlimitedStorage || settings.StorageLimit < 1)
                return;

            Log.Information("Starting storage limit check");
            long storageLimit = settings.StorageLimit; // This is in GB
            string contentFolder = settings.ContentFolder;
            bool excludeReplayBuffers = settings.ExcludeReplayBufferFromStorageLimit;
            bool excludeClips = settings.ExcludeClipsFromStorageLimit;

            if (string.IsNullOrEmpty(contentFolder) || !Directory.Exists(contentFolder))
            {
                Log.Information("Content folder does not exist, skipping storage limit check");
                return;
            }

            long currentUsageBytes = ReadContentFolderUsage(contentFolder).CountedBytes(excludeReplayBuffers, excludeClips);
            double currentUsageGB = (double)currentUsageBytes / BYTES_PER_GB;

            Log.Information($"Current storage usage: {currentUsageGB:F2} GB, limit: {storageLimit} GB");

            if (currentUsageBytes > storageLimit * BYTES_PER_GB)
            {
                double excessGB = (currentUsageBytes - (storageLimit * BYTES_PER_GB)) / (double)BYTES_PER_GB;
                Log.Information($"Storage limit exceeded by {excessGB:F2} GB, starting cleanup");
                var candidates = GetDeletionCandidates(contentFolder, includeReplayBuffers: !excludeReplayBuffers);
                await DeleteOldestContent(
                    candidates,
                    currentUsageBytes - (storageLimit * BYTES_PER_GB),
                    // Stop this pass if its quota settings change while files are being deleted.
                    canContinue: () => !settings.UnlimitedStorage
                        && settings.ContentFolder == contentFolder
                        && settings.StorageLimit == storageLimit
                        && settings.ExcludeReplayBufferFromStorageLimit == excludeReplayBuffers
                        && settings.ExcludeClipsFromStorageLimit == excludeClips);
            }
            else
            {
                Log.Information("Storage usage is within limits, no cleanup needed");
            }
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

        private static ContentFolderUsage ReadContentFolderUsage(string contentFolder)
        {
            if (string.IsNullOrEmpty(contentFolder) || !Directory.Exists(contentFolder))
                return new(0, 0, 0, 0, 0);

            long sessionsBytes = 0;
            long replayBuffersBytes = 0;
            long clipsBytes = 0;
            long highlightsBytes = 0;
            long otherBytes = 0;

            var pathComparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
            var options = new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true, AttributesToSkip = FileAttributes.ReparsePoint };
            foreach (string file in Directory.EnumerateFiles(contentFolder, "*", options))
            {
                try
                {
                    long bytes = new FileInfo(file).Length;
                    string relativePath = Path.GetRelativePath(contentFolder, file);
                    int separator = relativePath.IndexOf(Path.DirectorySeparatorChar);
                    ReadOnlySpan<char> folder = separator < 0 ? default : relativePath.AsSpan(0, separator);

                    // Trash still consumes physical drive space but must not evict other library items.
                    if (folder.Equals(MediaTrash.DirectoryName, pathComparison)) continue;
                    if (folder.Equals(FolderNames.Sessions, pathComparison))
                        sessionsBytes += bytes;
                    else if (folder.Equals(FolderNames.Buffers, pathComparison))
                        replayBuffersBytes += bytes;
                    else if (folder.Equals(FolderNames.Clips, pathComparison))
                        clipsBytes += bytes;
                    else if (folder.Equals(FolderNames.Highlights, pathComparison))
                        highlightsBytes += bytes;
                    else
                        otherBytes += bytes;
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
            var settings = Settings.Instance;
            if (settings.UnlimitedStorage) return false;
            await _autoDeleteLock.WaitAsync();
            try
            {
                string root = settings.ContentFolder;
                bool includeReplays = !settings.ExcludeReplayBufferFromStorageLimit;
                bool Enabled() => !settings.UnlimitedStorage && settings.ContentFolder == root
                    && !settings.ExcludeReplayBufferFromStorageLimit == includeReplays;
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

        internal static object PreviewQuota(int limitGb, bool excludeReplays, bool excludeClips)
        {
            string root = Settings.Instance.ContentFolder;
            long usage = ReadContentFolderUsage(root).CountedBytes(excludeReplays, excludeClips);
            long required = Math.Max(0, usage - (long)Math.Max(1, limitGb) * BYTES_PER_GB);
            long freed = 0;
            var affected = new List<object>();
            var index = CleanupIndex();
            foreach (var file in GetDeletionCandidates(root, includeReplayBuffers: !excludeReplays))
            {
                if (freed >= required) break;
                if (!index.TryGetValue(VideoAccess.Key(file.FullName), out var c) || LibraryVideoIndex.ReadIdentity(c.FilePath) != c.LibraryFileIdentity) continue;
                long size = file.Length;
                if (c.Webcam?.FilePath is string camera && VideoFile.IsInFolder(camera, FolderNames.Webcam)) size += new FileInfo(camera).Length;
                freed += size;
                affected.Add(new
                {
                    c.Id,
                    name = string.IsNullOrWhiteSpace(c.Title) ? c.FileName : c.Title,
                    c.Game,
                    c.CreatedAt,
                    size,
                    total = freed,
                    bookmarks = c.GetBookmarks().Length
                });
            }
            return new { required, freed, affected, reserve = OBSService.GetRecordingFreeSpaceThresholdBytes() };
        }
    }
}
