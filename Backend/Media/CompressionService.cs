using Serilog;
using System.Text.Json;
using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Shared;
using Segra.Backend.Core.Models;

namespace Segra.Backend.Media
{
    internal static class CompressionService
    {
        // Keep the content id and every sidecar field. Both the video and the
        // latest metadata are checked before the original backup can be retired.
        private static async Task ReplaceVerified(Content original, PendingVideo pending, VideoFile.Stamp stamp,
            TimeSpan duration, VideoAccess.ReadLease lease)
        {
            string path = original.FilePath;
            if (!VideoAccess.TryBeginChange(path, "FFmpeg · replacing the compressed video", allowPlayer: true, owner: lease))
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
            using var lease = VideoAccess.TryExport("FFmpeg · compressing video", filePath);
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
                lease.MarkPublished();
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
