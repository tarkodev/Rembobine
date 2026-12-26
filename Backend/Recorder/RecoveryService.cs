using Serilog;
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

        public static async Task CheckForOrphanedFilesAsync()
        {
            try
            {
                await MigrationService.WaitForMigrationsAsync();
                foreach (var file in FindOrphanedVideoFiles())
                {
                    file.Embedded ??= await EmbeddedMetadataService.ReadAsync(file.FilePath);
                    lock (_pendingRecoveries)
                    {
                        if (_pendingRecoveries.Values.Any(p => VideoAccess.Same(p.FilePath, file.FilePath))) continue;
                        _pendingRecoveries.Add(Guid.NewGuid().ToString(), file);
                    }
                }
                await SendPendingAsync();
            }
            catch (Exception ex) { Log.Error(ex, "Unable to check for interrupted recordings"); }
        }

        // Prompts survive a late first window, a WebView reload and a disconnected progress UI.
        internal static Task SendPendingAsync()
        {
            lock (_pendingRecoveries)
            {
                var files = _pendingRecoveries.Select(pair => new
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
                    working = InProgress.Contains(pair.Key)
                }).ToList();
                return MessageService.SendFrontendMessage("RecoveryPrompt", new { files, totalCount = files.Count });
            }
        }

        public static async Task HandleRecoveryConfirm(JsonElement parameters)
        {
            if (!parameters.TryGetProperty("recoveryId", out var key) || key.GetString() is not string recoveryId ||
                !parameters.TryGetProperty("action", out var act) || act.GetString() is not ("recover" or "delete" or "skip")) return;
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
                if (act.GetString() != "skip")
                {
                    string path = file.FilePath;
                    if (!VideoAccess.TryBeginChange(path)) throw new IOException("The recording is in use.");
                    try
                    {
                        if (!await VideoAccess.DrainCaches(path) || !VideoFile.IsManaged(path, file.Type)
                            || LibraryFolderSync.IsRecordingPath(path) || !NeedsRecovery(path)
                            || VideoFile.Inspect(path) != file.Stamp
                            || ReadTrackedFilePaths(FolderNames.GetMetadataFolderPath(file.Type), out _).Contains(path))
                            throw new IOException("The recording has changed.");
                        if (act.GetString() == "delete")
                        {
                            if (!VideoFile.RemoveUnindexed(path, file.Stamp)) throw new IOException("The recording has changed.");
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
                error = "Could not verify or access this recording. No original was removed. Check disk space and file access, then retry or skip.";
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
                    if (!trackedPaths.Contains(PathUtils.Normalize(videoFile))
                        && !LibraryFolderSync.IsRecordingPath(videoFile)
                        && VideoFile.IsManaged(videoFile, type) && NeedsRecovery(videoFile)
                        && VideoFile.Inspect(videoFile) is { } stamp && !recovered.Contains(Fingerprint(stamp)))
                    {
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

                        orphanedFiles.Add(new OrphanedFile
                        {
                            FilePath = videoFile,
                            Type = type,
                            FileName = Path.GetFileName(videoFile),
                            Stamp = stamp,
                            Embedded = InterruptedRecording.Read(videoFile, stamp),
                            FolderGame = folderGame
                        });
                    }
                }
            }

            return orphanedFiles;
        }

        private static string Fingerprint(VideoFile.Stamp stamp) => $"{stamp.Length}-{stamp.WriteUtc.Ticks}-{stamp.Digest}";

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
                if (EmbeddedMetadataService.IsUnfinishedFragmented(original))
                    await RemuxUnfinished(original, pending.TemporaryPath, p => _ = SendProgress(p * 75, "importing"));
                else
                {
                    // A forced stop can still leave a complete, seekable index. Keep
                    // the original byte-for-byte, and strictly decode the copy below.
                    await using var input = File.Open(original, FileMode.Open, FileAccess.Read, FileShare.Read);
                    await using var copy = File.Open(pending.TemporaryPath, FileMode.Truncate, FileAccess.Write, FileShare.None);
                    await input.CopyToAsync(copy);
                }
                await SendProgress(80, "importing");
                var duration = await PendingVideo.Validate(pending.TemporaryPath, audioTracks: await PendingVideo.AudioTracks(original));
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
                    matches: embedded?.Matches,
                    recordingStartedAt: embedded?.RecordingStartedAt,
                    exportedAt: embedded?.ExportedAt,
                    sourceExcerpts: embedded?.SourceExcerpts,
                    recoveryFingerprint: Fingerprint(orphanedFile.Stamp)
                );
                await PendingVideo.ReadPublished(output, orphanedFile.Type, recoveredId);

                await SendProgress(92, "importing");
                await ContentService.CreateThumbnail(output, orphanedFile.Type, recoveredId);
                await SendProgress(95, "importing");
                _ = Task.Run(() => ContentService.CreateWaveformFile(output, orphanedFile.Type, recoveredId));

                Log.Information($"Successfully recovered: {orphanedFile.FileName}");
                await SendProgress(100, "done");
                await MessageService.ShowModal("Recovered copy saved", $"Saved {duration:c} of verified media as “{Path.GetFileName(output)}”. The interrupted original was kept in the same folder. The last incomplete fragment may be missing.");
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
            public required Content.ContentType Type { get; set; }
            public required string FileName { get; set; }
            public string? FolderGame { get; set; }
            public EmbeddedMetadata? Embedded { get; set; }
        }
    }
}
