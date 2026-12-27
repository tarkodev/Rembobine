using Serilog;
using System.Text.Json;
using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Shared;
using Segra.Backend.Core.Models;
using Segra.Backend.Windows.Storage;

namespace Segra.Backend.Media
{
    public static class ImportService
    {
        public static async Task HandleImportFile(JsonElement parameters)
        {
            using var work = BackgroundWork.Begin(writesLibrary: false);
            int importId = Guid.NewGuid().GetHashCode();

            try
            {
                if (!parameters.TryGetProperty("sectionId", out JsonElement sectionIdElement))
                {
                    Log.Error("sectionId not found in ImportFile parameters");
                    await MessageService.ShowModal("Import Error", "Missing section ID parameter", "error");
                    return;
                }

                string sectionId = sectionIdElement.GetString()!;
                if (sectionId == "screenshots")
                {
                    await ScreenshotService.PickAndImportAsync(importId);
                    return;
                }

                if (FolderNames.GetVideoTypeForSection(sectionId) is not { } contentType ||
                    (contentType is Content.ContentType.Clip or Content.ContentType.Highlight && !Settings.Instance.ShowImportInClipsAndHighlights))
                {
                    Log.Error($"Invalid sectionId: {sectionId}");
                    await MessageService.ShowModal("Import Error", $"Invalid section ID: {sectionId}", "error");
                    return;
                }

                // The platform dialog runs on its own thread (STA on Windows / zenity on Linux).
                string[]? selectedFiles = await Platform.PlatformServices.Dialogs.PickFilesAsync(
                    "Import MP4 Video Files", "MP4 Video Files (*.mp4)", "mp4");

                if (selectedFiles == null || selectedFiles.Length == 0)
                {
                    Log.Information("Import cancelled by user or no files selected");
                    return;
                }

                Log.Information($"Starting import of {selectedFiles.Length} file(s) to {contentType}");

                bool shouldProceed = await StorageWarningService.CheckImportStorageLimit(selectedFiles, contentType);
                if (!shouldProceed)
                {
                    // Warning was sent to frontend, waiting for user confirmation
                    return;
                }

                await ExecuteImport(selectedFiles, contentType);
            }
            catch (Exception ex)
            {
                Log.Error($"Error during import process: {ex.Message}");

                try
                {
                    await SendProgress(importId, new
                    {
                        id = importId,
                        progress = 0,
                        fileName = "Import Failed",
                        totalFiles = 0,
                        currentFileIndex = 0,
                        status = "error",
                        message = $"Import process failed: {ex.Message}"
                    }, finished: true);
                }
                catch (Exception msgEx)
                {
                    Log.Warning($"Failed to send import error message: {msgEx.Message}");
                }

                await MessageService.ShowModal("Import Error", $"An error occurred during import: {ex.Message}", "error");
            }
        }

        private static readonly SemaphoreSlim progressLock = new(1, 1);
        private static readonly Dictionary<int, object> active = [];

        internal static async Task SendProgress(int id, object progress, bool finished = false)
        {
            await progressLock.WaitAsync();
            try
            {
                if (finished) active.Remove(id);
                else active[id] = progress;
                await MessageService.SendFrontendMessage("ImportProgress", progress);
            }
            catch (Exception ex) { Log.Warning(ex, "Unable to send import progress"); }
            finally { progressLock.Release(); }
        }

        internal static async Task SendPendingAsync()
        {
            await progressLock.WaitAsync();
            try
            {
                await MessageService.SendFrontendMessage("ActiveImports", active.Values.ToArray());
            }
            finally { progressLock.Release(); }
        }

        // Probe before copying. The original stays untouched, so this avoids a full
        // second pass decoding hours of video. A complete MP4 index and a decodable
        // video frame are required even if the filename and duration look plausible.
        private static async Task CopyVideo(string source, string destination, Func<double, Task> progress)
        {
            await using var input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read, 1,
                FileOptions.Asynchronous | FileOptions.SequentialScan);
            var expected = await PendingVideo.Validate(source, decode: false);
            await FFmpegService.RunSimple(["-nostdin", "-v", "error", "-xerror", "-abort_on", "empty_output_stream",
                "-threads", "2", "-i", source, "-map", "0:V:0", "-frames:v", "1", "-f", "null", "-"]);

            using var pending = new PendingVideo(destination);
            await using (var output = new FileStream(pending.TemporaryPath, FileMode.Truncate, FileAccess.Write, FileShare.None, 1, FileOptions.Asynchronous))
            {
                byte[] buffer = new byte[256 * 1024];
                long next = Environment.TickCount64 + 500;
                int read;
                while ((read = await input.ReadAsync(buffer)) > 0)
                {
                    await output.WriteAsync(buffer.AsMemory(0, read));
                    if (Environment.TickCount64 >= next)
                    {
                        await progress(80.0 * input.Position / input.Length);
                        next = Environment.TickCount64 + 500;
                    }
                }
                if (output.Length != input.Length) throw new IOException("Incomplete video copy.");
            }
            await PendingVideo.Validate(pending.TemporaryPath, expected, decode: false);
            if (LibraryVideoIndex.ReadIdentity(source) != LibraryVideoIndex.ReadIdentity(pending.TemporaryPath))
                throw new IOException("The source changed while it was being copied.");
            pending.Publish(destination);
        }

        public static async Task ExecuteImport(string[] selectedFiles, Content.ContentType contentType)
        {
            using var work = BackgroundWork.Begin();
            int importId = Guid.NewGuid().GetHashCode();
            string baseTypeFolder = PathUtils.Combine(Settings.Instance.ContentFolder, FolderNames.GetVideoFolderName(contentType));
            int importedCount = 0;
            string? firstError = null;
            string? contentId = null;
            int totalFiles = selectedFiles.Length;

            for (int i = 0; i < totalFiles; i++)
            {
                string sourceFile = selectedFiles[i];
                string originalFileName = Path.GetFileNameWithoutExtension(sourceFile);
                string? published = null;
                Task Report(double percent) => SendProgress(importId, new
                {
                    id = importId,
                    progress = (100.0 * i + percent) / totalFiles,
                    fileName = originalFileName,
                    totalFiles,
                    currentFileIndex = i + 1,
                    status = "importing"
                });
                try
                {
                    await Report(0);
                    if (!Path.GetExtension(sourceFile).Equals(".mp4", StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("Only MP4 files are supported.");
                    using var lease = VideoAccess.TryRead("Importing the video", sourceFile) ?? throw new IOException("The source is changing.");
                    Directory.CreateDirectory(FolderNames.GetMetadataFolderPath(contentType));
                    var embedded = await EmbeddedMetadataService.ReadAsync(sourceFile);
                    string game = !string.IsNullOrEmpty(embedded?.Game) ? embedded.Game : "Unknown";
                    string targetFolder = StorageService.GetOutputFolder(baseTypeFolder, game);
                    Directory.CreateDirectory(targetFolder);
                    string fileStem = $"{DateTime.Now:yyyy-MM-dd_HH-mm-ss}_{originalFileName}";
                    string targetFilePath = PathUtils.Combine(targetFolder, $"{fileStem}.mp4");
                    for (int counter = 1; File.Exists(targetFilePath); counter++)
                        targetFilePath = PathUtils.Combine(targetFolder, $"{fileStem}_{counter}.mp4");
                    DateTime recordingDate = File.GetCreationTime(sourceFile);
                    using var target = VideoAccess.TryRead("Saving the imported video", targetFilePath) ?? throw new IOException("Destination busy.");
                    await CopyVideo(sourceFile, targetFilePath, Report);
                    published = targetFilePath;
                    await Report(82);
                    // Probe audio track layout so the multi-track player UI
                    // activates for imported recordings that carry more than
                    // one audio stream. Primary probe: walk the MP4 box tree
                    // directly (catches OBS's custom `trak/udta/name` atoms,
                    // which ffmpeg's mov demuxer doesn't surface). Fallback
                    // probe: parse `ffmpeg -i` stderr for standard `title` /
                    // non-generic `handler_name` tags on tracks the MP4 box
                    // walker didn't find a name for.
                    List<string>? audioTrackNames = null;
                    var rawNames = await Mp4BoxReader.ReadAudioTrackNamesAsync(targetFilePath);
                    if (rawNames != null)
                    {
                        bool anyUnnamed = rawNames.Exists(n => string.IsNullOrWhiteSpace(n));
                        if (anyUnnamed)
                        {
                            try
                            {
                                string probeOutput = await FFmpegService.GetMetadata(targetFilePath);
                                var ffmpegNames = FFmpegService.ExtractAudioTrackNames(probeOutput);
                                if (ffmpegNames != null)
                                {
                                    int common = Math.Min(ffmpegNames.Count, rawNames.Count);
                                    for (int t = 0; t < common; t++)
                                    {
                                        if (string.IsNullOrWhiteSpace(rawNames[t]) && !string.IsNullOrWhiteSpace(ffmpegNames[t]))
                                        {
                                            rawNames[t] = ffmpegNames[t];
                                        }
                                    }
                                }
                            }
                            catch (Exception probeEx)
                            {
                                Log.Warning($"FFmpeg track-name fallback failed for {originalFileName}: {probeEx.Message}");
                            }
                        }

                        audioTrackNames = new List<string>(rawNames.Count);
                        for (int t = 0; t < rawNames.Count; t++)
                        {
                            string? name = rawNames[t];
                            audioTrackNames.Add(string.IsNullOrWhiteSpace(name) ? $"Track {t + 1}" : name!);
                        }
                        Log.Information($"Detected {audioTrackNames.Count} audio tracks in {originalFileName}: {string.Join(", ", audioTrackNames)}");
                    }

                    string title = embedded != null ? embedded.Title ?? string.Empty : originalFileName.Replace("_", " ");
                    DateTime? createdAt = embedded?.CreatedAt ?? (recordingDate != DateTime.MinValue ? recordingDate : null);
                    string? importedId = await ContentService.CreateMetadataFile(targetFilePath, contentType, game, embedded?.Bookmarks, title, createdAt, embedded?.IgdbId, isImported: true,
                        audioTrackNames: embedded?.AudioTrackNames ?? audioTrackNames, audioTrackTypes: embedded?.AudioTrackTypes, compressed: embedded?.Compressed ?? false, gameExePath: embedded?.GameExePath, matches: embedded?.Matches,
                        recordingStartedAt: embedded?.RecordingStartedAt, exportedAt: embedded?.ExportedAt, sourceExcerpts: embedded?.SourceExcerpts);


                    _ = await PendingVideo.ReadPublished(targetFilePath, contentType, importedId);
                    await Report(95);
                    if (totalFiles == 1) contentId = importedId;
                    importedCount++;
                    var caching = BackgroundWork.Begin(writesLibrary: false);
                    _ = Task.Run(async () =>
                    {
                        using (caching)
                        {
                            await ContentService.CreateThumbnail(targetFilePath, contentType, importedId);
                            await ContentService.CreateWaveformFile(targetFilePath, contentType, importedId);
                        }
                    });
                }
                catch (Exception ex)
                {
                    firstError ??= published == null ? $"{originalFileName}: {ex.Message}"
                        : $"{Path.GetFileName(published)} was copied but could not be indexed. Check your cache folder.";
                    Log.Error(ex, "Failed to import {Name}", originalFileName);
                }
            }

            try
            {
                if (importedCount > 0) await SettingsService.LoadContentFromFolderIntoState();
            }
            catch (Exception ex)
            {
                firstError ??= "Could not reload the library. Your copies are still on disk.";
                Log.Error(ex, "Failed to refresh the library after import");
            }
            await SendProgress(importId, new
            {
                id = importId,
                contentId,
                progress = 100,
                fileName = firstError ?? "Finished",
                totalFiles,
                currentFileIndex = totalFiles,
                status = firstError == null ? "done" : "error",
                message = $"Imported {importedCount} of {totalFiles} videos"
            }, finished: true);
        }
    }
}
