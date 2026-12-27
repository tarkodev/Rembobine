using Serilog;
using System.Security.Cryptography;
using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Shared;
using Segra.Backend.Core.Models;
using Segra.Backend.Windows.Storage;

namespace Segra.Backend.Media
{
    /// <summary>
    /// Moves existing content whose video files live outside the selected recording path
    /// (Settings.ContentFolder) into it, one video at a time. Unrelated to the startup schema
    /// <see cref="MigrationService"/>. Sidecars (metadata/thumbnail/waveform) live in the cache
    /// folder keyed by file name, so only the video file moves and its sidecar FilePath is updated.
    /// </summary>
    internal static class ContentMigrationService
    {
        private const string ProgressMessage = "ContentMigrationProgress";
        private const string TempSuffix = ".rembobinemigrating";

        // Leave the same free-space floor StorageService keeps while recording.
        private const long SafetyMarginBytes = StorageService.MinimumRecordingFreeSpaceBytes;

        private static readonly object _lock = new();
        private static bool _isMigrating;
        private static CancellationTokenSource? _cancellation;

        public sealed record OutsideContent(Content Content, long SizeBytes, bool CrossDrive);

        public static List<OutsideContent> GetContentOutsideRecordingPath(string contentFolder)
        {
            var result = new List<OutsideContent>();

            if (string.IsNullOrWhiteSpace(contentFolder))
                return result;

            string root = PathUtils.Normalize(contentFolder).TrimEnd('/');
            if (root.Length == 0)
                return result;

            string rootPrefix = root + "/";
            string? destDrive = DriveRoot(contentFolder);

            foreach (var content in AppState.Instance.Content.ToList())
            {
                if (content == null || string.IsNullOrWhiteSpace(content.FilePath))
                    continue;

                string normalized = PathUtils.Normalize(content.FilePath);
                if (normalized.StartsWith(rootPrefix, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
                    continue;

                if (!File.Exists(content.FilePath))
                    continue;

                long size;
                try
                {
                    size = new FileInfo(content.FilePath).Length;
                }
                catch (Exception ex)
                {
                    Log.Warning("Could not read size of {File}: {Message}", content.FilePath, ex.Message);
                    continue;
                }

                bool crossDrive = !string.Equals(DriveRoot(content.FilePath), destDrive, StringComparison.OrdinalIgnoreCase);
                result.Add(new OutsideContent(content, size, crossDrive));
            }

            return result;
        }

        private static string PreservedFilesPath =>
            Path.Combine(MigrationService.MigrationsFolder, "preserved-cleanup-files.json");

        private static HashSet<string> ReadPreservedFiles()
        {
            var comparer = OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;
            try
            {
                return new(System.Text.Json.JsonSerializer.Deserialize<string[]>(File.ReadAllText(PreservedFilesPath))!, comparer);
            }
            catch (FileNotFoundException) { return new(comparer); }
            catch (DirectoryNotFoundException) { return new(comparer); }
        }

        private static bool IsCleanupDirectory(string folder) =>
            Directory.Exists(folder) && !File.GetAttributes(folder).HasFlag(FileAttributes.ReparsePoint);

        private static IEnumerable<string> FindPartialCopies(string folder, SearchOption option) =>
            Directory.EnumerateFiles(folder, "*" + TempSuffix, new EnumerationOptions
            {
                RecurseSubdirectories = option == SearchOption.AllDirectories,
                AttributesToSkip = FileAttributes.ReparsePoint,
                IgnoreInaccessible = false
            });

        // Keep this marker for rollbacks to versions that still sweep the library at startup.
        // Old webcam files can still belong to sessions whose sidecars haven't been recovered.
        // Our ownership of a partial copy in a pre-existing library is also unknown.
        internal static void PreserveExistingCleanupFiles(string contentFolder)
        {
            var preserved = ReadPreservedFiles();
            int before = preserved.Count;
            string webcam = Path.Combine(contentFolder, FolderNames.Webcam);
            if (IsCleanupDirectory(webcam))
                preserved.UnionWith(Directory.EnumerateFiles(webcam).Select(Path.GetFullPath));
            foreach (var type in Enum.GetValues<Content.ContentType>())
            {
                string folder = FolderNames.GetVideoFolderPath(contentFolder, type);
                if (IsCleanupDirectory(folder))
                    preserved.UnionWith(FindPartialCopies(folder, SearchOption.AllDirectories)
                        .Select(Path.GetFullPath));
            }
            if (preserved.Count == before) return;

            File.WriteAllText(PreservedFilesPath + ".tmp", System.Text.Json.JsonSerializer.Serialize(preserved));
            File.Move(PreservedFilesPath + ".tmp", PreservedFilesPath, true);
        }

        /// <summary>
        /// Stops the running migration after the current file. Files that were already moved stay moved.
        /// </summary>
        public static void Cancel()
        {
            lock (_lock)
            {
                if (_cancellation == null) return;
                _cancellation.Cancel();
            }
            Log.Information("Content migration cancel requested.");
        }

        public static async Task HandleMigrateContent()
        {
            using var work = BackgroundWork.Begin();
            CancellationToken token;
            lock (_lock)
            {
                if (_isMigrating)
                {
                    Log.Information("Content migration already in progress, ignoring duplicate request.");
                    return;
                }
                _isMigrating = true;
                _cancellation = new CancellationTokenSource();
                token = _cancellation.Token;
            }

            string migrationId = Guid.NewGuid().ToString("N");

            try
            {
                string contentFolder = Settings.Instance.ContentFolder;
                if (string.IsNullOrWhiteSpace(contentFolder))
                {
                    await SendProgress(migrationId, string.Empty, 0, "error", 0, 0, message: "No recording path is configured.");
                    return;
                }

                var outside = GetContentOutsideRecordingPath(contentFolder);
                if (outside.Count == 0)
                {
                    await SendProgress(migrationId, string.Empty, 100, "done", 0, 0, message: "Nothing to move.");
                    return;
                }

                // Same-volume moves are instant renames; only cross-drive files need room at the target.
                long requiredBytes = outside.Where(o => o.CrossDrive).Sum(o => o.SizeBytes);
                long? freeBytes = StorageService.GetContentDriveFreeBytes();

                if (freeBytes.HasValue && requiredBytes > 0 && requiredBytes + SafetyMarginBytes > freeBytes.Value)
                {
                    double needGb = (double)(requiredBytes + SafetyMarginBytes) / StorageService.BYTES_PER_GB;
                    double freeGb = (double)freeBytes.Value / StorageService.BYTES_PER_GB;
                    Log.Warning("Content migration aborted: need {Need:F2} GB free, only {Free:F2} GB available.", needGb, freeGb);

                    await MessageService.ShowModal(
                        "Not enough space",
                        $"Moving these videos needs about {needGb:F1} GB free on the recording drive, but only {freeGb:F1} GB is available.\n\nFree up some space or pick a different recording path, then try again.",
                        "error");

                    await SendProgress(migrationId, string.Empty, 0, "error", 0, outside.Count, message: "Not enough free space.");
                    return;
                }

                long totalBytes = Math.Max(1, outside.Sum(o => o.SizeBytes));
                long movedBytes = 0;
                // Content still waiting to move, so the frontend can lock just those cards
                var pendingIds = outside.Select(o => o.Content.Id).ToList();
                int index = 0;
                int succeeded = 0;
                int failed = 0;
                bool cancelled = false;

                foreach (var item in outside)
                {
                    if (token.IsCancellationRequested)
                    {
                        cancelled = true;
                        break;
                    }

                    index++;
                    string displayName = !string.IsNullOrWhiteSpace(item.Content.Title)
                        ? item.Content.Title
                        : item.Content.FileName;

                    await SendProgress(migrationId, displayName, (double)movedBytes / totalBytes * 100, "migrating", index, outside.Count, pendingIds);

                    try
                    {
                        if (await MigrateOne(item, contentFolder, totalBytes, movedBytes, migrationId, displayName, index, outside.Count, token))
                        {
                            succeeded++;
                            movedBytes += item.SizeBytes;
                        }
                        else failed++;
                    }
                    catch (OperationCanceledException)
                    {
                        cancelled = true;
                        break;
                    }
                    catch (Exception ex)
                    {
                        failed++;
                        Log.Error(ex, "Failed to migrate content {File}", item.Content.FilePath);
                    }

                    pendingIds.Remove(item.Content.Id);
                }

                await SettingsService.LoadContentFromFolderIntoState(sendToFrontend: true);

                string movedText = $"{succeeded} video{(succeeded == 1 ? string.Empty : "s")}";
                string status = cancelled ? "cancelled" : failed == 0 ? "done" : "error";
                string summary = cancelled
                    ? $"Move cancelled. Moved {movedText}."
                    : failed == 0
                        ? $"Moved {movedText} to your recording path."
                        : $"Moved {movedText}, {failed} could not be moved. See logs for details.";

                await SendProgress(migrationId, string.Empty, 100, status, outside.Count, outside.Count, message: summary);
                Log.Information("Content migration {Result}: {Succeeded} moved, {Failed} failed.", cancelled ? "cancelled" : "complete", succeeded, failed);
            }
            catch (Exception ex)
            {
                Log.Error(ex, "Unexpected error during content migration.");
                await SendProgress(migrationId, string.Empty, 0, "error", 0, 0, message: "Migration failed unexpectedly.");
            }
            finally
            {
                lock (_lock)
                {
                    _isMigrating = false;
                    _cancellation?.Dispose();
                    _cancellation = null;
                }
            }
        }

        private static async Task<bool> MigrateOne(OutsideContent item, string contentFolder, long totalBytes, long movedBytesBefore, string migrationId, string displayName, int index, int total, CancellationToken token)
        {
            var content = item.Content;
            string destFolder = StorageService.GetOutputFolder(FolderNames.GetVideoFolderPath(contentFolder, content.Type), content.Game);
            string destPath = PathUtils.Combine(destFolder, Path.GetFileName(content.FilePath));
            long last = -1;
            Task Progress(long copied)
            {
                double overall = (double)(movedBytesBefore + copied) / totalBytes * 100;
                if ((long)overall == last) return Task.CompletedTask;
                last = (long)overall;
                return SendProgress(migrationId, displayName, overall, "migrating", index, total);
            }

            if (!await MoveIntoLibrary(content, destPath, contentFolder, false, item.CrossDrive, Progress, token))
                return false;

            // Old sidecars may not identify their camera. Don't move a replacement by name.
            if (content.Webcam is { FilePath: { Length: > 0 } source, LibraryFileIdentity: not null } &&
                !AppState.Instance.Content.Any(c => c.Id != content.Id && c.Webcam?.FilePath is { Length: > 0 } file && PathsEqual(source, file)))
            {
                try
                {
                    string target = PathUtils.Combine(contentFolder, FolderNames.Webcam, Path.GetFileName(source));
                    await MoveIntoLibrary(content, target, contentFolder, true, !DrivesEqual(source, target), null, token);
                }
                catch (Exception ex) { Log.Warning(ex, "Unable to migrate webcam {Path}", source); }
            }
            return true;
        }

        private static bool IsPhysical(FileSystemInfo path)
        {
            for (FileSystemInfo? item = path; item != null; item = item is FileInfo f ? f.Directory : ((DirectoryInfo)item).Parent)
                if (!item.Exists || (item.Attributes & FileAttributes.ReparsePoint) != 0) return false;
            return true;
        }

        // Folder layout changes and manual library moves use the same identity checks.
        // Never hold the global MP4 or JSON writer locks during the long cross-drive copy.
        internal static Task<bool> MoveIntoLibrary(Content content, string destPath, string contentFolder,
            bool camera = false, bool copy = false, Func<long, Task>? progress = null, CancellationToken token = default) =>
            MoveCore(content, destPath, contentFolder, camera, copy, progress, token, null);

        // A catalog update can arrive while a recording is playing, an export
        // is reading it, or a more recent scan has already changed its game.
        internal static async Task<bool> ReconcileGame(Content item, string game)
        {
            string source = item.FilePath;
            string root = Settings.Instance.ContentFolder;
            if (string.IsNullOrWhiteSpace(game) || item.Game == game || !VideoFile.IsManaged(source, item.Type)) return false;
            string section = FolderNames.GetVideoFolderPath(root, item.Type);
            string? directory = Path.GetDirectoryName(source);
            if (directory != null && PathsEqual(Path.GetDirectoryName(directory), section))
            {
                string destPath = PathUtils.Combine(section, StorageService.SanitizeGameNameForFolder(game), Path.GetFileName(source));
                if (!PathsEqual(source, destPath) && !Path.Exists(destPath))
                    return await MoveCore(item, destPath, root, false, false, null, default, game);
            }

            // Flat folders stay flat. If a namesake already owns the target,
            // keep both paths and just correct the label.
            using var lease = VideoAccess.TryRead("Moving the library", source);
            if (lease == null || string.IsNullOrEmpty(item.LibraryFileIdentity) || LibraryFolderSync.IsRecordingPath(source)
                || InterruptedRecording.IsPending(source)) return false;
            string metadata = FolderNames.GetMetadataFilePath(item.Type, item.Id);
            var saved = await ContentService.UpdateMetadataFile(metadata, current =>
            {
                if (current.Id != item.Id || current.Type != item.Type || !PathsEqual(current.FilePath, source)
                    || item.LibraryFileIdentity != current.LibraryFileIdentity || !PathsEqual(root, Settings.Instance.ContentFolder)
                    || !VideoFile.IsManaged(source, item.Type) || LibraryVideoIndex.ReadIdentity(source) != current.LibraryFileIdentity)
                    throw new IOException("The video changed before its game could be updated.");
                ChangeGame(current, item, game);
            });
            if (saved == null) return false;
            item.Game = game;
            item.PendingChapterRevision = saved.PendingChapterRevision;
            ContentService.NotifyCatalogChanged();
            return true;
        }

        private static void ChangeGame(Content current, Content expected, string game)
        {
            if (expected.IgdbId == null || current.IgdbId != expected.IgdbId || current.Game != expected.Game)
                throw new IOException("The game has already changed.");
            current.Game = game;
            current.PendingChapterRevision = Guid.NewGuid();
        }

        private static async Task<bool> MoveCore(Content content, string destPath, string contentFolder, bool camera,
            bool copy, Func<long, Task>? progress, CancellationToken token, string? game)
        {
            string? source = camera ? content.Webcam?.FilePath : content.FilePath;
            string? identity = camera ? content.Webcam?.LibraryFileIdentity : content.LibraryFileIdentity;
            string cache = FolderNames.CacheFolder;
            if (string.IsNullOrEmpty(source) || string.IsNullOrEmpty(identity) || PathsEqual(source, destPath)
                || Path.Exists(destPath) || !IsPhysical(new FileInfo(source)) || !Path.IsPathFullyQualified(destPath)
                || !string.Equals(Path.GetExtension(destPath), ".mp4", StringComparison.OrdinalIgnoreCase)
                || LibraryFolderSync.IsRecordingPath(source) || InterruptedRecording.IsPending(source)) return false;
            // A pending chapter writer needs a read lease. Let it finish before
            // claiming the path for the move, or the move will block its own flush.
            await EmbeddedMetadataService.FlushAsync(content.Id);
            if (!VideoAccess.TryBeginChange(source, "Moving the library")) return false;
            try
            {
                string section = camera ? FolderNames.Webcam : FolderNames.GetVideoFolderName(content.Type);
                string relative = Path.GetRelativePath(contentFolder, destPath);
                if (Path.IsPathRooted(relative) || !VideoAccess.Paths.Equals(relative.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)[0], section))
                    return false;
                string folder = Path.GetDirectoryName(destPath)!;
                if (!IsPhysical(Directory.CreateDirectory(folder)) || !await VideoAccess.DrainCaches(source)) return false;
                if (VideoFile.Inspect(source) is not { } stamp || LibraryVideoIndex.ReadIdentity(source) != identity ||
                    EmbeddedMetadataService.IsUnfinishedFragmented(source)) return false;
                var sidecar = FolderNames.GetMetadataFilePath(content.Type, content.Id);
                using var pending = copy ? new PendingVideo(destPath) : null;
                if (pending != null) await CopyVerified(source, pending.TemporaryPath, stamp, progress, token);

                bool moved = await EmbeddedMetadataService.RunExclusiveAsync(async () =>
                {
                    token.ThrowIfCancellationRequested();
                    if (FolderNames.CacheFolder != cache || !PathsEqual(contentFolder, Settings.Instance.ContentFolder)
                        || Path.Exists(destPath) || !IsPhysical(new DirectoryInfo(folder))
                        || LibraryFolderSync.IsRecordingPath(source) || VideoFile.Inspect(source) != stamp
                        || MessageService.IsViewing(source)) return false;
                    if (pending == null) File.Move(source, destPath);
                    else pending.Publish(destPath);

                    bool committed = false;
                    try
                    {
                        if (!VideoFile.IsInFolder(destPath, section) || LibraryVideoIndex.ReadIdentity(destPath) != identity)
                            throw new IOException("Destination identity changed.");
                        if (copy && !camera) ContentService.ApplyClipRecordingFileTimes(content, destPath);
                        var updated = await ContentService.UpdateMetadataFile(sidecar, current =>
                        {
                            if (current.Id != content.Id || current.Type != content.Type
                                || current.LibraryFileIdentity != content.LibraryFileIdentity
                                || !PathsEqual(current.FilePath, content.FilePath)
                                || (camera && (current.Webcam?.LibraryFileIdentity != identity || !PathsEqual(current.Webcam.FilePath, source)))
                                || FolderNames.CacheFolder != cache || !PathsEqual(contentFolder, Settings.Instance.ContentFolder))
                                throw new IOException("The library changed while moving a file.");
                            if (game != null) ChangeGame(current, content, game);
                            if (camera) current.Webcam!.FilePath = destPath;
                            else current.FilePath = destPath;
                        });
                        if (updated == null) return false;
                        committed = true;
                        ContentService.NotifyCatalogChanged();
                        if (game != null)
                        {
                            content.Game = game;
                            content.PendingChapterRevision = updated.PendingChapterRevision;
                        }
                        if (camera) content.Webcam!.FilePath = destPath;
                        else content.FilePath = destPath;
                        return true;
                    }
                    finally
                    {
                        // A failed copy can stay next to the original. Never unlink the public
                        // destination by name: another writer might already have replaced it.
                        if (!committed && !copy && !Path.Exists(source) && VideoFile.Inspect(destPath) == stamp)
                            File.Move(destPath, source);
                    }
                });
                if (!moved) return false;
                if (copy)
                {
                    var current = await PendingVideo.ReadPublished(content.FilePath, content.Type, content.Id);
                    string? target = camera ? current.Webcam?.FilePath : current.FilePath;
                    if (!PathsEqual(target, destPath) || !VideoFile.IsInFolder(destPath, section)
                        || LibraryVideoIndex.ReadIdentity(destPath) != identity || !IsPhysical(new FileInfo(source))
                        || !VideoFile.RemoveUnindexed(source, stamp))
                        throw new IOException("Source retained because the copy or original changed.");
                }
                // Remove only the old game subdirectory. A library root or an unrelated
                // source directory is never owned by this operation.
                string? oldFolder = Path.GetDirectoryName(source);
                if (oldFolder != null && PathsEqual(Path.GetDirectoryName(oldFolder), Path.Combine(contentFolder, section)))
                    TryRemoveEmptyDirectory(oldFolder);
                Log.Information("Migrated {Old} to {New}", source, destPath);
                return true;
            }
            finally { VideoAccess.EndChange(source); }
        }

        private static async Task CopyVerified(string source, string destination, VideoFile.Stamp expected,
            Func<long, Task>? progress, CancellationToken token)
        {
            const int size = 1024 * 1024;
            await using var input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read, size, true);
            if (VideoFile.Sample(input) != expected) throw new IOException("The original was replaced.");
            input.Position = 0;
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            await using var output = new FileStream(destination, FileMode.Truncate, FileAccess.ReadWrite, FileShare.None, size, true);
            var buffer = new byte[size];
            int read;
            while ((read = await input.ReadAsync(buffer, token)) > 0)
            {
                hash.AppendData(buffer, 0, read);
                await output.WriteAsync(buffer.AsMemory(0, read), token);
                if (progress != null) await progress(output.Position);
            }
            await output.FlushAsync(token);
            output.Flush(flushToDisk: true);
            output.Position = 0;
            byte[] written = await SHA256.HashDataAsync(output, token);
            if (output.Length != expected.Length || !written.SequenceEqual(hash.GetHashAndReset()))
                throw new IOException("Copy verification failed.");
        }

        private static Task SendProgress(string id, string fileName, double progress, string status, int currentFileIndex, int totalFiles, IReadOnlyList<string>? pendingContentIds = null, string? message = null)
        {
            return MessageService.SendFrontendMessage(ProgressMessage, new
            {
                id,
                fileName,
                progress = Math.Clamp(progress, 0, 100),
                status,
                totalFiles,
                currentFileIndex,
                // Null means unchanged; only sent when a file starts so per-percent ticks stay small
                pendingContentIds,
                message
            });
        }

        private static string? DriveRoot(string path)
        {
            try
            {
                string fullPath = Path.GetFullPath(path);
                if (OperatingSystem.IsWindows())
                    return Path.GetPathRoot(fullPath);

                // Every Unix path has the root "/", so compare mount points instead
                return DriveInfo.GetDrives()
                    .Select(d => d.RootDirectory.FullName)
                    .Where(mount => fullPath == mount || fullPath.StartsWith(mount.TrimEnd('/') + "/", StringComparison.Ordinal))
                    .MaxBy(mount => mount.Length);
            }
            catch
            {
                return null;
            }
        }

        private static bool DrivesEqual(string a, string b)
        {
            return string.Equals(DriveRoot(a), DriveRoot(b), StringComparison.OrdinalIgnoreCase);
        }

        private static bool PathsEqual(string? a, string? b)
        {
            if (a == null || b == null)
                return false;
            try
            {
                return VideoAccess.Same(a, b);
            }
            catch
            {
                return VideoAccess.Paths.Equals(a, b);
            }
        }

        private static void TryRemoveEmptyDirectory(string? dir)
        {
            try
            {
                if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir) && !Directory.EnumerateFileSystemEntries(dir).Any())
                {
                    Directory.Delete(dir);
                    Log.Information("Removed empty source folder: {Dir}", dir);
                }
            }
            catch (Exception ex)
            {
                Log.Warning("Could not remove empty source folder {Dir}: {Message}", dir, ex.Message);
            }
        }
    }
}
