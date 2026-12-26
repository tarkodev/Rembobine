using Serilog;
using System.Text.Json;
using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Platform;
using Segra.Backend.Shared;
using Segra.Backend.Core.Models;

namespace Segra.Backend.Media
{
    internal static class CompressionService
    {
        internal static async Task ReportCopyFailure(string filePath, string message)
        {
            await MessageService.SendFrontendMessage("ClipboardCompressionProgress", new { filePath, progress = -1, status = "error", message });
            await MessageService.ShowModal("Could not copy the video", message, "error");
        }

        // Compresses the video to a temp file capped at maxSizeMb and puts it on the clipboard.
        // Flush any confirmed chapter edits before handing off the original or encoding a copy.
        public static async Task CopyCompressedToClipboard(string filePath, int maxSizeMb, string? contentId)
        {
            using var work = BackgroundWork.Begin();
            int processId = Guid.NewGuid().GetHashCode();

            try
            {
                if (!File.Exists(filePath))
                {
                    Log.Error($"File not found for clipboard compression: {filePath}");
                    await ReportCopyFailure(filePath, "File not found");
                    return;
                }

                await ClipboardService.CheckVideoAsync(filePath, contentId);
                long maxBytes = (long)maxSizeMb * 1024 * 1024;
                if (new FileInfo(filePath).Length <= maxBytes)
                {
                    Log.Information($"File already under {maxSizeMb}MB, copying original to clipboard: {filePath}");
                    await ClipboardService.PutAsync(filePath);
                    await MessageService.SendFrontendMessage("ClipboardCompressionProgress", new { filePath, progress = 100, status = "done" });
                    return;
                }

                string clipboardDir = PathUtils.Combine(FolderNames.CacheFolder, "clipboard");
                Directory.CreateDirectory(clipboardDir);
                // A paste may still be reading a previous copy. Expire only our own old copies.
                foreach (string oldFile in Directory.EnumerateFiles(clipboardDir, "rb-*.mp4"))
                {
                    string name = Path.GetFileName(oldFile);
                    if (name.Length < 40 || name[35] != '-' || !Guid.TryParseExact(name.AsSpan(3, 32), "N", out _)) continue;
                    try
                    {
                        if (File.GetLastWriteTimeUtc(oldFile) < DateTime.UtcNow.AddDays(-1) &&
                            (File.GetAttributes(oldFile) & FileAttributes.ReparsePoint) == 0) File.Delete(oldFile);
                    }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                }

                TimeSpan durationTs = await FFmpegService.GetVideoDuration(filePath);
                double duration = durationTs.TotalSeconds;
                if (duration <= 0)
                {
                    Log.Error($"Could not determine duration for clipboard compression: {filePath}");
                    await ReportCopyFailure(filePath, "Could not read video duration");
                    return;
                }

                string finalPath = PathUtils.Combine(clipboardDir, $"rb-{Guid.NewGuid():N}-{Path.GetFileNameWithoutExtension(filePath)}.mp4");
                using var copy = new PendingVideo(finalPath);
                string outputPath = copy.TemporaryPath;
                await MessageService.SendFrontendMessage("ClipboardCompressionProgress", new { filePath, progress = 0, status = "compressing" });
                Log.Information($"Compressing for clipboard (max {maxSizeMb}MB): {filePath}");

                // Aim below the cap so container overhead doesn't push it over, retry lower on overshoot
                double targetBytes = maxBytes * 0.95;
                int audioKbps = 128;
                int videoKbps = (int)(targetBytes * 8 / duration / 1000) - audioKbps;
                if (videoKbps < 300)
                {
                    audioKbps = 64;
                    videoKbps = (int)(targetBytes * 8 / duration / 1000) - audioKbps;
                }
                videoKbps = Math.Max(100, videoKbps);

                bool success = false;
                for (int attempt = 1; attempt <= 3 && !success; attempt++)
                {
                    int maxHeight = videoKbps < 500 ? 480 : videoKbps < 1500 ? 720 : 1080;
                    string arguments = $"-y -i \"{filePath}\" -map 0:v:0 -map 0:a:0? " +
                        $"-vf \"scale=-2:'min({maxHeight},ih)'\" " +
                        $"-c:v libx264 -preset veryfast -b:v {videoKbps}k -maxrate {videoKbps}k -bufsize {videoKbps * 2}k " +
                        $"-c:a aac -b:a {audioKbps}k -movflags +faststart -f mp4 \"{outputPath}\"";

                    await FFmpegService.RunWithProgress(processId, arguments, duration, (progress) =>
                    {
                        _ = MessageService.SendFrontendMessage("ClipboardCompressionProgress", new { filePath, progress = (int)(progress * 100), status = "compressing" });
                    });

                    if (!File.Exists(outputPath))
                    {
                        Log.Error($"Clipboard compression failed for: {filePath}");
                        await ReportCopyFailure(filePath, "Compression failed");
                        return;
                    }

                    long actualBytes = new FileInfo(outputPath).Length;
                    Log.Information($"Clipboard compression attempt {attempt}: {actualBytes / 1024 / 1024.0:F1}MB (max {maxSizeMb}MB) at {videoKbps}kbps");

                    if (actualBytes <= maxBytes)
                    {
                        success = true;
                    }
                    else
                    {
                        videoKbps = Math.Max(100, (int)(videoKbps * ((double)maxBytes / actualBytes) * 0.9));
                    }
                }

                if (!success)
                {
                    await ReportCopyFailure(filePath, $"Could not compress under {maxSizeMb}MB");
                    return;
                }

                await PendingVideo.Validate(outputPath, durationTs, decode: false);
                copy.Publish(finalPath);
                await ClipboardService.PutAsync(finalPath);
                await MessageService.SendFrontendMessage("ClipboardCompressionProgress", new { filePath, progress = 100, status = "done" });
            }
            catch (Exception ex)
            {
                Log.Error(ex, $"Error compressing video for clipboard: {filePath}");
                await ReportCopyFailure(filePath, ex.Message);
            }
        }

        // Keep the content id and every sidecar field. Both the video and the
        // latest metadata are checked before the original backup can be retired.
        private static async Task ReplaceVerified(Content original, PendingVideo pending, VideoFile.Stamp stamp,
            TimeSpan duration, VideoAccess.ReadLease lease)
        {
            string path = original.FilePath;
            if (!VideoAccess.TryBeginChange(path, allowPlayer: true, owner: lease))
                throw new IOException("Another export is using this video. The original was kept.");
            try
            {
                if (!await VideoAccess.DrainCaches(path)) throw new IOException("The video is still in use.");
                await EmbeddedMetadataService.RunExclusiveAsync(async () =>
                {
                    await ContentService.MetadataWriteLock.WaitAsync();
                    try
                    {
                        var current = await PendingVideo.ReadPublished(path, original.Type, original.Id);
                        if (!VideoFile.IsManaged(path, current.Type) || VideoFile.Inspect(path) != stamp
                            || current.LibraryFileIdentity != original.LibraryFileIdentity || LibraryFolderSync.IsRecordingPath(path))
                            throw new IOException("The original changed during compression.");
                        string metadata = FolderNames.GetMetadataFilePath(current.Type, current.Id);
                        var previous = await File.ReadAllTextAsync(metadata);
                        current.Compressed = true;
                        current.PendingChapterRevision = Guid.NewGuid();
                        current.Duration = duration;
                        current.LibraryFileIdentity = LibraryVideoIndex.ReadIdentity(pending.TemporaryPath)
                            ?? throw new InvalidDataException("Unable to identify the compressed file.");
                        (current.FileSize, current.FileSizeKb) = ContentService.GetFileSize(pending.TemporaryPath);
                        string backup = pending.TemporaryPath + ".original";
                        if (Path.Exists(backup)) throw new IOException("Backup path in use.");
                        File.Replace(pending.TemporaryPath, path, backup);
                        bool updated = false;
                        try
                        {
                            if (VideoFile.Inspect(backup) != stamp || await File.ReadAllTextAsync(metadata) != previous)
                                throw new IOException("The video or its library details changed during compression.");
                            await ContentService.WriteMetadataAtomically(metadata, current);
                            updated = true;
                            var published = await PendingVideo.ReadPublished(path, original.Type, original.Id);
                            if (!published.Compressed) throw new IOException("Failed to verify the compressed file.");
                            ContentService.NotifyCatalogChanged();
                        }
                        catch
                        {
                            // Never overwrite a file somebody else put at this path.
                            if (File.Exists(backup) && LibraryVideoIndex.ReadIdentity(path) == current.LibraryFileIdentity)
                            {
                                File.Replace(backup, path, null);
                                if (updated) await ContentService.WriteMetadataAtomically(metadata, JsonSerializer.Deserialize<Content>(previous)!);
                            }
                            if (File.Exists(backup)) Log.Error("Original retained at {Backup}", backup);
                            throw;
                        }
                        try { File.Delete(backup); }
                        catch (Exception ex) { Log.Warning(ex, "Original retained at {Backup}", backup); }
                        return true;
                    }
                    finally { ContentService.MetadataWriteLock.Release(); }
                });
            }
            finally { VideoAccess.EndChange(path); }
            await EmbeddedMetadataService.EmbedAsync(await PendingVideo.ReadPublished(path, original.Type, original.Id));
        }

        public static async Task CompressVideo(Content originalContent)
        {
            using var work = BackgroundWork.Begin();
            string filePath = originalContent.FilePath;
            using var lease = VideoAccess.TryRead(filePath);
            bool replace = Settings.Instance.RemoveOriginalAfterCompression;
            try
            {
                if (lease == null) throw new IOException("The video is already being changed.");
                await MessageService.SendFrontendMessage("CompressionProgress", new { filePath, progress = 0, status = "compressing" });
                await EmbeddedMetadataService.FlushAsync(originalContent.Id);
                var current = await PendingVideo.ReadPublished(filePath, originalContent.Type, originalContent.Id);
                if (current.LibraryFileIdentity != originalContent.LibraryFileIdentity || !VideoFile.IsManaged(filePath, current.Type)
                    || LibraryFolderSync.IsRecordingPath(filePath) || VideoFile.Inspect(filePath) is not { } stamp)
                    throw new IOException("This video changed. Refresh your library and try again.");
                using var pending = new PendingVideo(filePath);
                int tracks = await PendingVideo.AudioTracks(filePath);
                List<string> args = ["-y", "-nostdin", "-xerror", "-i", filePath, "-map", "0:v:0", "-map", "0:a?",
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-b:a", "128k"];
                for (int i = 0; i < Math.Min(tracks, current.AudioTrackNames?.Count ?? 0); i++)
                    args.AddRange([$"-metadata:s:a:{i}", $"title={current.AudioTrackNames![i]}"]);
                args.AddRange(["-movflags", "+faststart", "-f", "mp4", pending.TemporaryPath]);
                await FFmpegService.RunWithTimeProgress(args, seconds =>
                {
                    int progress = (int)Math.Clamp(seconds / current.Duration.TotalSeconds * 95, 0, 95);
                    _ = MessageService.SendFrontendMessage("CompressionProgress", new { filePath, progress, status = "compressing" });
                });

                if (new FileInfo(pending.TemporaryPath).Length >= stamp.Length)
                {
                    await MessageService.SendFrontendMessage("CompressionProgress", new { filePath, progress = 100, status = "skipped", message = "Compressed file was not smaller" });
                    return;
                }
                await MessageService.SendFrontendMessage("CompressionProgress", new { filePath, progress = 96, status = "compressing", message = "Verifying video and audio…" });
                TimeSpan duration = await PendingVideo.Validate(pending.TemporaryPath, current.Duration, tracks);
                if (VideoFile.Inspect(filePath) != stamp) throw new IOException("The source changed during compression.");
                string finalPath = filePath;
                string compressedId = current.Id;
                if (replace)
                {
                    await ReplaceVerified(current, pending, stamp, duration, lease);
                    await MessageService.SendFrontendMessage("VideoFileRewritten", new { id = current.Id });
                }
                else
                {
                    current = await PendingVideo.ReadPublished(filePath, current.Type, current.Id);
                    finalPath = GetAvailablePath(Path.GetDirectoryName(filePath)!, Path.GetFileNameWithoutExtension(filePath), ".mp4");
                    pending.Publish(finalPath);
                    compressedId = await ContentService.CreateMetadataFile(finalPath, current.Type, current.Game, current.Bookmarks, current.Title,
                        current.CreatedAt, current.IgdbId, current.IsImported, current.AudioTrackNames, current.AudioTrackTypes,
                        compressed: true, gameExePath: current.GameExePath, matches: current.Matches, recordingStartedAt: current.GetRecordingStartTime(),
                        exportedAt: current.ExportedAt, sourceExcerpts: current.SourceExcerpts, protectFromCleanup: current.ProtectFromCleanup)
                        ?? throw new IOException("Could not save library details. The original was kept.");
                    await PendingVideo.ReadPublished(finalPath, current.Type, compressedId);
                }
                await SettingsService.LoadContentFromFolderIntoState();
                await MessageService.SendFrontendMessage("CompressionProgress", new { filePath, progress = 100, status = "done" });
                lease.Dispose();
                await ContentService.CreateThumbnail(finalPath, current.Type, compressedId);
                ContentService.QueueWaveform(finalPath, current.Type, compressedId);
            }
            catch (Exception ex)
            {
                Log.Error(ex, "Error compressing video {FilePath}", filePath);
                await MessageService.SendFrontendMessage("CompressionProgress", new { filePath, progress = -1, status = "error", message = ex.Message });
            }
        }

        // Keeps the original name when it's free, otherwise appends " (1)", " (2)", ...
        private static string GetAvailablePath(string directory, string fileName, string extension)
        {
            string candidate = PathUtils.Combine(directory, $"{fileName}{extension}");
            int counter = 1;
            while (Path.Exists(candidate))
            {
                candidate = PathUtils.Combine(directory, $"{fileName} ({counter}){extension}");
                counter++;
            }
            return candidate;
        }
    }
}
