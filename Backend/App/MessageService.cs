using Serilog;
using System.Net;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Segra.Backend.Auth;
using Segra.Backend.Core;
using Segra.Backend.Games;
using Segra.Backend.Media;
using Segra.Backend.Shared;
using Segra.Backend.Platform;
using System.Net.WebSockets;
using Segra.Backend.Recorder;
using Segra.Backend.Core.Models;
using Segra.Backend.Windows.Storage;
#if WINDOWS
using Segra.Backend.Windows.Input.HotkeyBroker;
using Segra.Backend.Windows.Codecs;
#endif

namespace Segra.Backend.App
{
    public static class MessageService
    {
        private static WebSocket? activeWebSocket;
        // Serializes SendAsync only; waiting for a frontend happens outside this lock.
        private static readonly SemaphoreSlim sendLock = new SemaphoreSlim(1, 1);
        private static readonly object connectionGate = new();
        private static TaskCompletionSource connectedSignal = NewConnectedSignal();
        private static readonly JsonSerializerOptions jsonOptions = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase
        };

        // How long a one-shot message waits for a frontend to connect before being dropped.
        private const int ConnectGraceMs = 10000;

        // Rebuilt by the NewConnection handler, so skipping them while no frontend is connected loses nothing.
        private static readonly HashSet<string> ResentOnConnect = new(StringComparer.Ordinal)
        {
            "State",
            "Settings",
            "GameList",
            "AppVersion",
            "UpdateProgress",
            "ReleaseNotes",
            "pong",
            "RecordingPreviewState",
            "RecordingPreviewFrame",
            "LiveThumbnailReady",
            "ImportProgress",
            "ActiveImports",
            "AiProgress",
            "ActiveHighlights",
            "SessionCutReview",
            "DeleteMultipleContentResult",
            "DeleteMultipleScreenshotsResult",
            "TrashChanged",
            "TrashMoved",
            "TrashResult",
            "DeleteScreenshotFailed",
            "DeleteContentFailed",
            "VideoDeletionResult",
            "VideoDeletionWaiting",
            "BookmarkEditResult",
            "VideoFileRewritten",
            "WaveformCreated",
            "WaveformFailed",
            "FileCopyResult",
            "ClipboardCompressionProgress",
            "WaveformProgress",
            "RecoveryPrompt",
            "RecoveryResult",
            "ContentMigrationProgress",
            "MigrationStatus"
        };

        private const int MaxPendingModals = 10;
        private static readonly List<PendingModal> pendingModals = new();
        private sealed record PendingModal(string Title, string? Subtitle, string Description, string Type);

        private static readonly object stateSendGate = new();
        private static bool stateDirty;
        private static bool statePumpRunning;
        private static Task statePump = Task.CompletedTask;

        public static async Task HandleMessage(string message)
        {
            if (string.IsNullOrEmpty(message))
            {
                Log.Information("Received empty message.");
                return;
            }

            // Handle heartbeat ping (plain string, not JSON)
            if (message == "ping")
            {
                await SendFrontendMessage("pong", new { });
                return;
            }

            try
            {
                var jsonDoc = JsonDocument.Parse(message);
                var root = jsonDoc.RootElement;
                string? loggedMethod = root.TryGetProperty("Method", out JsonElement loggedMethodElement) && loggedMethodElement.ValueKind == JsonValueKind.String
                    ? loggedMethodElement.GetString()
                    : null;
                // Sent on every player open and close
                if (loggedMethod != "VideoViewState")
                    Log.Information("Websocket message received: " + GeneralUtils.RedactSensitiveInfo(message));

                if (root.TryGetProperty("Method", out JsonElement methodElement))
                {
                    string? method = methodElement.GetString();

                    if (method == null)
                    {
                        Log.Warning("Received message with null method.");
                        return;
                    }

                    switch (method)
                    {
                        case "ToggleFullscreen":
                            if (root.TryGetProperty("Parameters", out var fsParams) &&
                                fsParams.TryGetProperty("enabled", out var enabledEl))
                            {
                                bool enabled = enabledEl.GetBoolean();
                                try
                                {
                                    Program.SetFullscreen(enabled);
                                }
                                catch (Exception ex)
                                {
                                    Log.Error(ex, "Failed to toggle fullscreen");
                                }
                            }
                            break;
                        case "Login":
                            root.TryGetProperty("Parameters", out JsonElement loginParameterElement);
                            string accessToken = loginParameterElement.GetProperty("accessToken").GetString()!;
                            string refreshToken = loginParameterElement.GetProperty("refreshToken").GetString()!;
                            _ = Task.Run(() =>
                            {
                                AuthService.Login(accessToken, refreshToken);
                                UploadService.CheckStaleUploads();
                            });
                            break;
                        case "Logout":
                            _ = Task.Run(AuthService.Logout);
                            break;
                        case "LoginWithDiscord":
                            _ = Task.Run(DiscordLoginService.Begin);
                            break;
                        case "CancelDiscordLogin":
                            DiscordLoginService.Cancel();
                            break;
                        case "RenameCreatingClip":
                            if (root.TryGetProperty("Parameters", out var pendingRename))
                                await ClipExportNames.Rename(pendingRename.GetProperty("jobId").GetInt32(),
                                    pendingRename.GetProperty("segmentId").GetInt64(), pendingRename.GetProperty("title").GetString() ?? "");
                            break;
                        case "CancelClip":
                            if (root.TryGetProperty("Parameters", out var cancelClipParams) &&
                                cancelClipParams.TryGetProperty("id", out var clipId))
                            {
                                int id = clipId.GetInt32();
                                if (!SessionCutService.TryCancel(id)) ClipService.CancelClip(id);
                            }
                            break;
                        case "SessionCutDecision":
                            var review = root.GetProperty("Parameters");
                            var removeOriginal = review.GetProperty("deleteOriginal").ValueKind == JsonValueKind.True;
                            if (review.GetProperty("reviewId").TryGetGuid(out var reviewId))
                                _ = Task.Run(() => SessionCutService.AnswerReview(reviewId, removeOriginal));
                            break;
                        case "LosslessCut":
                            var cut = root.GetProperty("Parameters").Deserialize<SessionCutService.Request>(jsonOptions);
                            if (cut != null) _ = Task.Run(() => SessionCutService.Export(cut));
                            break;
                        case "CreateClip":
                            root.TryGetProperty("Parameters", out JsonElement clipParameterElement);
                            var live = LiveContent;
                            var sourceIds = clipParameterElement.GetProperty("Segments").EnumerateArray()
                                .Select(part => part.GetProperty("contentId").GetString()).ToHashSet();
                            var sources = AppState.Instance.Content.Where(c => sourceIds.Contains(c.Id)).Select(c => c.FilePath).ToList();
                            if (live != null && sourceIds.Contains(live.Id)) sources.Add(live.FilePath);
                            if (!QueueExport("FFmpeg · exporting a clip", sources, () => HandleCreateClip(clipParameterElement)))
                                await ShowModal("Source unavailable", "Recording is being discarded.", "error");
                            break;
                        case "OpenRecordingSnapshot":
                            var snapshotParams = root.GetProperty("Parameters");
                            string snapshotPath = snapshotParams.GetProperty("filePath").GetString()!;
                            int snapshotRequestId = snapshotParams.GetProperty("requestId").GetInt32();
                            double bookmarkTime = snapshotParams.TryGetProperty("bookmarkTime", out var time) ? time.GetDouble() : 0;
                            var snapshotRecording = AppState.Instance.Recording?.FilePath == snapshotPath
                                ? AppState.Instance.Recording : OBSService.FinishingSession;
                            var snapshotSource = snapshotRecording?.FilePath == snapshotPath ? snapshotRecording?.CurrentFile.Path : null;
                            string? expectedFile = snapshotParams.TryGetProperty("expectedFile", out var linked) ? linked.GetString() : null;
                            if (expectedFile != null && snapshotSource != null && !VideoAccess.Same(expectedFile, snapshotSource))
                            {
                                await SendFrontendMessage("RecordingSnapshotFailed", new { requestId = snapshotRequestId, message = "The recording switched files. Retry after the previous part is saved." });
                                break;
                            }
                            if (!QueueSourceReads("Opening a recording preview", [snapshotPath, snapshotSource ?? expectedFile ?? snapshotPath], () =>
                                HandleOpenRecordingSnapshot(snapshotPath, snapshotSource ?? expectedFile, snapshotRequestId, bookmarkTime)))
                                await SendFrontendMessage("RecordingSnapshotFailed", new { requestId = snapshotRequestId, message = "Recording is being discarded." });
                            break;
                        case "VideoViewState":
                            if (root.TryGetProperty("Parameters", out JsonElement videoViewElement) &&
                                videoViewElement.TryGetProperty("FilePath", out JsonElement videoViewPathElement) &&
                                videoViewElement.TryGetProperty("Open", out JsonElement videoViewOpenElement))
                            {
                                if (!ApplyViewSnapshot(videoViewElement))
                                    HandleVideoViewState(videoViewPathElement.GetString(), videoViewOpenElement.GetBoolean());
                            }
                            break;
                        case "MergeContent":
                            root.TryGetProperty("Parameters", out JsonElement mergeParameterElement);
                            if (!QueueExport("FFmpeg · merging videos", FindContents(ReadIds(mergeParameterElement)).Select(c => c.FilePath),
                                () => HandleMergeContent(mergeParameterElement)))
                                await ShowModal("Source unavailable", "A selected video is being changed.", "error");
                            break;
                        case "CheckMerge":
                            root.TryGetProperty("Parameters", out JsonElement checkMergeParameterElement);
                            _ = Task.Run(() => HandleCheckMerge(checkMergeParameterElement));
                            break;
                        case "CreateAiClip":
                            root.TryGetProperty("Parameters", out JsonElement aiClipParameterElement);
                            _ = Task.Run(() => HandleCreateAiClip(aiClipParameterElement));
                            break;
                        case "CompressVideo":
                            root.TryGetProperty("Parameters", out JsonElement compressParameterElement);
                            _ = HandleCompressVideo(compressParameterElement);
                            break;
                        case "ApplyUpdate":
                            UpdateService.ApplyUpdate();
                            break;
                        case "CheckForUpdates":
                            Log.Information("CheckForUpdates command received.");
                            _ = Task.Run(() => UpdateService.UpdateAppIfNecessary(forceCheck: true));
                            break;
#if WINDOWS
                        case "InstallHotkeyBroker":
                            _ = Task.Run(HotkeyBrokerSetup.InstallAsync);
                            break;
                        case "InstallHevcExtension":
                            _ = Task.Run(HevcExtensionInstaller.InstallAsync);
                            break;
                        case "RestartApp":
                            _ = Task.Run(() => Program.Restart("requested by the user", minimized: false));
                            break;
                        case "GetRunningApps":
                            _ = Task.Run(SendRunningApps);
                            break;
#endif
                        case "Trash":
                            var trashRequest = root.GetProperty("Parameters").Clone();
                            _ = Task.Run(() => MediaTrash.HandleAsync(trashRequest));
                            break;
                        case "VideoDeletionRetry":
                            var retry = root.GetProperty("Parameters");
                            _ = VideoDeletionRetry.Respond(retry.GetProperty("Token").GetGuid(), retry.GetProperty("Cancel").GetBoolean());
                            break;
                        case "DeleteContent":
                            root.TryGetProperty("Parameters", out JsonElement deleteContentParameterElement);
                            _ = Task.Run(() => HandleDeleteContent(deleteContentParameterElement));
                            break;
                        case "DeleteMultipleScreenshots":
                            var shotBatch = root.GetProperty("Parameters");
                            var keys = shotBatch.GetProperty("Keys").Deserialize<string[]>();
                            var shotPolicy = ManualDeletion.Read(shotBatch);
                            if (keys is { Length: > 0 })
                                _ = Task.Run(async () =>
                                {
                                    try
                                    {
                                        await using var deletion = shotPolicy;
                                        var failed = await ScreenshotService.DeleteSelectedWithPolicyAsync(keys, deletion);
                                        var deleted = keys.Except(failed).ToArray();
                                        await SendFrontendMessage("DeleteMultipleScreenshotsResult", new { deleted, failed });
                                        if (failed.Length > 0)
                                            await ShowModal("Some screenshots were kept", $"Deleted {deleted.Length} of {failed.Length + deleted.Length}. Check file access and retry the remaining selection.", "warning");
                                    }
                                    catch (Exception ex)
                                    {
                                        Log.Warning(ex, "Could not finish screenshot deletion");
                                        await SendFrontendMessage("DeleteMultipleScreenshotsResult", new { deleted = Array.Empty<string>(), failed = keys });
                                        await ShowModal("Could not finish screenshot deletion", "Check the gallery and try again.", "error");
                                    }
                                });
                            break;
                        case "DeleteScreenshot":
                            if (root.TryGetProperty("Parameters", out var screenshotParameters) &&
                                screenshotParameters.TryGetProperty("FilePath", out var screenshotFile) &&
                                screenshotFile.GetString() is string screenshotPath)
                            {
                                Guid? selectedImage = screenshotParameters.TryGetProperty("SelectionId", out var selectedShot) &&
                                    Guid.TryParse(selectedShot.GetString(), out var selectionId) ? selectionId : null;
                                var singleShotPolicy = ManualDeletion.Read(screenshotParameters);
                                _ = Task.Run(async () =>
                                {
                                    try
                                    {
                                        await using var deletion = singleShotPolicy;
                                        await ScreenshotService.DeleteWithPolicyAsync(screenshotPath, selectedImage, deletion);
                                    }
                                    catch (Exception ex)
                                    {
                                        Log.Warning(ex, "Failed to delete screenshot");
                                        await SendFrontendMessage("DeleteScreenshotFailed", new { filePath = screenshotPath });
                                        await ShowModal("Could not delete screenshot", DeleteHelp, "error");
                                    }
                                });
                            }
                            break;
                        case "RenameScreenshot":
                            if (root.TryGetProperty("Parameters", out var renameScreenshotParams) &&
                                renameScreenshotParams.TryGetProperty("FilePath", out var renameScreenshotFile) &&
                                renameScreenshotFile.GetString() is string renamedScreenshotPath &&
                                renameScreenshotParams.TryGetProperty("Title", out var screenshotTitle) &&
                                screenshotTitle.GetString() is string renamedScreenshotTitle)
                            {
                                try
                                {
                                    Guid? selection = renameScreenshotParams.TryGetProperty("SelectionId", out var renameSelection) &&
                                        Guid.TryParse(renameSelection.GetString(), out var renameId) ? renameId : null;
                                    await Task.Run(() => ScreenshotService.RenameSelection(renamedScreenshotPath, renamedScreenshotTitle, selection));
                                }
                                catch (Exception ex)
                                {
                                    Log.Warning(ex, "Failed to rename screenshot");
                                    await ShowModal("Could not rename screenshot", "Check that the screenshot and its folder are accessible and try again.", "error");
                                }
                            }
                            break;
                        case "DeleteMultipleContent":
                            root.TryGetProperty("Parameters", out JsonElement deleteMultipleContentParameterElement);
                            _ = Task.Run(() => HandleDeleteMultipleContent(deleteMultipleContentParameterElement));
                            break;
                        case "UploadContent":
                            root.TryGetProperty("Parameters", out JsonElement uploadContentParameterElement);
                            string? uploadId = uploadContentParameterElement.GetProperty("Id").GetString();
                            if (!QueueSourceRead(AppState.Instance.Content.FirstOrDefault(c => c.Id == uploadId)?.FilePath,
                                () => UploadService.HandleUploadContent(uploadContentParameterElement)))
                                await ShowModal("Source unavailable", "Video is being changed.", "error");
                            break;
                        case "CancelUpload":
                            if (root.TryGetProperty("Parameters", out var cancelUploadParams) &&
                                cancelUploadParams.TryGetProperty("uploadId", out var uploadIdElement))
                            {
                                UploadService.CancelUpload(uploadIdElement.GetString()!);
                            }
                            break;
                        case "OpenFileLocation":
                            if (root.TryGetProperty("Parameters", out JsonElement openFileLocationParameterElement) &&
                                openFileLocationParameterElement.TryGetProperty("FilePath", out JsonElement filePathElement) &&
                                filePathElement.ValueKind == JsonValueKind.String)
                            {
                                await PlatformServices.Dialogs.OpenFileLocationAsync(filePathElement.GetString()!);
                            }
                            else
                            {
                                Log.Warning("FilePath parameter not found in OpenFileLocation message");
                            }
                            break;
                        case "OpenLibraryFolder":
                            if (root.TryGetProperty("Parameters", out var folderParameters))
                                await OpenLibraryFolder(folderParameters);
                            break;
                        case "CopyFileToClipboard":
                        case "CopyFilesToClipboard":
                            await ClipboardService.CopyAsync(root.GetProperty("Parameters"));
                            break;
                        case "CopyCompressedFileToClipboard":
                            await ClipboardVideo.QueueAsync(root.GetProperty("Parameters"));
                            break;
                        case "GetCompressedCopy":
                            await ClipboardVideo.SendActiveAsync(root.GetProperty("Parameters").GetProperty("ContentId").GetString());
                            break;
                        case "CancelCompressedCopy":
                            ClipboardService.CopyRequest.Cancel(root.GetProperty("Parameters").GetProperty("RequestId").GetString());
                            break;
                        case "OpenInBrowser":
                            root.TryGetProperty("Parameters", out JsonElement openInBrowserParameterElement);
                            if (openInBrowserParameterElement.TryGetProperty("Url", out JsonElement urlElement))
                            {
                                string url = urlElement.GetString()!;
                                Log.Information($"Opening URL in browser: {url}");
                                PlatformServices.Dialogs.OpenUrl(url);
                            }
                            else
                            {
                                Log.Error("URL parameter not found in OpenInBrowser message");
                            }
                            break;
                        case "OpenLogsLocation":
                            _ = Task.Run(() => DiagnosticsService.LogSnapshot());
                            string logDir = FolderNames.AppDataFolder;
                            string? logFilePath = Directory.GetFiles(logDir, "*.log").FirstOrDefault();
                            if (!string.IsNullOrEmpty(logFilePath))
                            {
                                await PlatformServices.Dialogs.OpenFileLocationAsync(logFilePath);
                            }
                            else
                            {
                                Log.Warning("No log files found in the Rembobine directory");
                            }
                            break;
                        case "SelectGameExecutable":
                            await HandleSelectGameExecutable();
                            break;
                        case "SelectRunningGameExecutable":
                            if (root.TryGetProperty("Parameters", out JsonElement runningExeParams) &&
                                runningExeParams.TryGetProperty("Path", out JsonElement runningExePath) &&
                                runningExePath.ValueKind == JsonValueKind.String)
                            {
                                await HandleSelectGameExecutable(runningExePath.GetString());
                            }
                            break;
                        case "StartRunningGame":
                            if (root.TryGetProperty("Parameters", out var gameParams) &&
                                gameParams.TryGetProperty("Pid", out var gamePid) && gamePid.TryGetInt32(out int pid))
                                _ = Task.Run(() => GameDetectionService.StartRunningGame(pid));
                            break;
                        case "StartRecording":
                            if (AppState.Instance.Recording != null || AppState.Instance.PreRecording != null)
                            {
                                Log.Information("Recording already in progress. Skipping...");
                                return;
                            }

                            _ = Task.Run(() => OBSService.StartRecording(startManually: true, userInitiated: true));
                            break;
                        case "StopRecording":
                            _ = Task.Run(() => OBSService.StopRecording(userRequested: true));
                            break;
                        case "DiscardRecording":
                            if (root.GetProperty("Parameters").GetProperty("filePath").GetString() is { Length: > 0 } path &&
                                AppState.Instance.Recording is { EndTime: null } current && current.FilePath == path)
                                _ = Task.Run(() => OBSService.DiscardRecording(current));
                            break;
                        case "RefreshLiveThumbnail":
                            if (root.TryGetProperty("Parameters", out var refresh) &&
                                refresh.TryGetProperty("filePath", out var framePath) && framePath.GetString() is string frame)
                                LiveThumbnailService.Refresh(frame);
                            break;
                        case "RecordingPreviewVisibility":
                            if (root.TryGetProperty("Parameters", out var visibility)) ApplyPreviewVisibility(visibility);
                            break;
                        case "ToggleRecordingPreview":
                            RecordingPreviewService.Toggle();
                            break;
                        case "RefreshWebcams":
                            _ = Task.Run(AppState.Instance.UpdateWebcams);
                            break;
                        case "PreviewQuota":
                            var preview = root.GetProperty("Parameters");
                            var request = preview.GetProperty("requestId").GetString();
                            try
                            {
                                var plan = StorageService.PreviewQuota(preview.GetProperty("limitGb").GetInt32(),
                                    preview.GetProperty("excludeReplayBufferFromStorageLimit").GetBoolean(),
                                    preview.GetProperty("excludeClipsFromStorageLimit").GetBoolean());
                                await SendFrontendMessage("QuotaPreview", new { requestId = request, plan });
                            }
                            catch (Exception ex)
                            {
                                Log.Warning(ex, "Unable to preview storage cleanup");
                                await SendFrontendMessage("QuotaPreview", new { requestId = request, error = true });
                            }
                            break;
                        case "SetCleanupProtection":
                            var change = root.GetProperty("Parameters");
                            var protectId = change.GetProperty("Id").GetString();
                            var item = AppState.Instance.Content.FirstOrDefault(c => c.Id == protectId);
                            if (item != null)
                            {
                                using var input = VideoAccess.TryRead("Updating auto-delete protection", item.FilePath);
                                var saved = input == null ? null : await ContentService.UpdateMetadataFile(FolderNames.GetMetadataFilePath(item.Type, item.Id), c =>
                                {
                                    if (!VideoAccess.Same(c.FilePath, item.FilePath) || c.Id != item.Id) throw new IOException("Video has changed.");
                                    c.ProtectFromCleanup = change.GetProperty("Protect").GetBoolean();
                                });
                                if (saved != null)
                                {
                                    item.ProtectFromCleanup = saved.ProtectFromCleanup;
                                    AppState.Instance.NotifyContentUpdated();
                                    await SendStateToFrontend("Changed automatic cleanup protection");
                                }
                                else await ShowModal("Could not change protection", "The video is being changed. Refresh the library and try again.", "warning");
                            }
                            break;
                        case "RefreshStorageStats":
                            StorageService.UpdateRecordingDriveSpaceInState();
                            break;
                        case "GetWaveformProgress":
                            await SendWaveformState();
                            break;
                        case "RetryWaveform":
                            var retryId = root.GetProperty("Parameters").GetProperty("Id").GetString();
                            var retryVideo = AppState.Instance.Content.FirstOrDefault(c => c.Id == retryId);
                            if (retryVideo != null && IsViewing(retryVideo.FilePath))
                                ContentService.QueueWaveform(retryVideo.FilePath, retryVideo.Type, retryVideo.Id);
                            else
                            {
                                lock (VideoAccess.Gate)
                                {
                                    if (LiveContent is { } snapshot && snapshot.Id == retryId && IsViewing(snapshot.FilePath)
                                        && _snapshotWaveform is { Finished: true, Published: null } failed)
                                    {
                                        _snapshotWaveform = new(snapshot);
                                        _ = failed.ReleaseAsync();
                                    }
                                }
                            }
                            break;
                        case "NewConnection":
                            Log.Information("NewConnection command received.");
                            if (root.TryGetProperty("Parameters", out var reconnect)) ApplyViewSnapshot(reconnect);

                            // Sent over Photino's channel when the socket opens, so it can arrive before the socket is registered
                            await WaitForConnectionAsync(ConnectGraceMs);
                            ApplyPreviewVisibility(reconnect);

                            await SendSettingsToFrontend("New connection");
                            await SendStateToFrontend("New connection");
                            await RecordingPreviewService.SendStateToFrontend();

                            await SendWaveformState();
                            await SessionCutService.SendActive();

                            // Empty until games.json has loaded, which sends the list itself
                            if (GameUtils.GetGameList().Count > 0)
                                await SendGameList();

                            // Local builds have no release channel. Flatpak uses the package manager.
                            // Informational version, not GetName().Version: it keeps the -beta.N suffix,
                            // which the frontend's What's New check needs on Flatpak (no Velopack metadata).
                            string appVersion = UpdateService.UpdateManager.CurrentVersion?.ToString()
                                ?? Assembly.GetExecutingAssembly().GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
                                ?? "0.0.0";

                            await SendFrontendMessage("AppVersion", new
                            {
                                version = appVersion,
                                segraVersion = UpdateService.UpstreamSegra,
                                revision = UpdateService.BuildRevision,
                                localBuild = UpdateService.IsLocalBuild,
#if WINDOWS
                                canSelfUpdate = !UpdateService.IsLocalBuild,
#else
                                canSelfUpdate = false,
#endif
                            });

                            await UpdateService.SendCurrentUpdateProgressToFrontend();
                            await SendFrontendMessage("MigrationStatus", MigrationService.Status);
                            await FlushPendingModalsAsync();
                            await RecoveryService.SendPendingAsync();
                            await ImportService.SendPendingAsync();
                            await AiService.SendPendingAsync();
                            _ = Task.Run(() => UpdateService.GetReleaseNotes());
                            break;
                        case "SetVideoLocation":
                            await SetVideoLocationAsync();
                            Log.Information("SetVideoLocation command received.");
                            break;
                        case "SetCacheLocation":
                            await SetCacheLocationAsync();
                            Log.Information("SetCacheLocation command received.");
                            break;
                        case "SetHotkeysPaused":
                            root.TryGetProperty("Parameters", out JsonElement hotkeysPausedElement);
                            Segra.Backend.Windows.Input.HotkeyCaptureService.SetPaused(
                                hotkeysPausedElement.ValueKind == JsonValueKind.Object
                                && hotkeysPausedElement.TryGetProperty("paused", out JsonElement pausedElement)
                                && pausedElement.ValueKind == JsonValueKind.True);
                            break;
                        case "ResetScreenSelection":
                            Settings.Instance.PipeWireRestoreToken = null;
                            SettingsService.SaveSettings();
                            _ = SendSettingsToFrontend("Screen selection reset");
                            Log.Information("Cleared the saved screen-share choice; the next display capture asks again");
                            break;
                        case "AnswerDiscordPresencePrompt":
                            bool enablePresence = root.TryGetProperty("Parameters", out JsonElement presenceAnswer)
                                && presenceAnswer.ValueKind == JsonValueKind.Object
                                && presenceAnswer.TryGetProperty("enable", out JsonElement enableElement)
                                && enableElement.ValueKind == JsonValueKind.True;
                            Log.Information($"Discord Rich Presence prompt answered: {(enablePresence ? "enable" : "keep disabled")}");
                            Settings.Instance.DiscordRichPresence = enablePresence;
                            Settings.Instance.DiscordRichPresencePromptPending = false;
                            SettingsService.SaveSettings();
                            DiscordPresenceService.Refresh();
                            _ = SendSettingsToFrontend("Discord Rich Presence prompt answered");
                            break;
                        case "UpdateSettings":
                            root.TryGetProperty("Parameters", out JsonElement settingsParameterElement);
                            Log.Information("UpdateSettings command received.");
                            await SettingsService.HandleUpdateSettings(settingsParameterElement);
                            break;
                        case "AddBookmark":
                            root.TryGetProperty("Parameters", out JsonElement bookmarkParameterElement);
                            await ContentService.HandleAddBookmark(bookmarkParameterElement);
                            Log.Information("AddBookmark command received.");
                            break;
                        case "DeleteBookmark":
                            root.TryGetProperty("Parameters", out JsonElement deleteBookmarkParameterElement);
                            await ContentService.HandleDeleteBookmark(deleteBookmarkParameterElement);
                            Log.Information("DeleteBookmark command received.");
                            break;
                        case "RenameContent":
                            root.TryGetProperty("Parameters", out JsonElement renameContentParameterElement);
                            await ContentService.HandleRenameContent(renameContentParameterElement);
                            Log.Information("RenameContent command received.");
                            break;
                        case "SetWebcamLayer":
                            root.TryGetProperty("Parameters", out JsonElement webcamLayerParameterElement);
                            _ = Task.Run(() => ContentService.HandleSetWebcamLayer(webcamLayerParameterElement));
                            break;
                        case "ImportFile":
                            root.TryGetProperty("Parameters", out JsonElement importParameterElement);
                            _ = Task.Run(() => ImportService.HandleImportFile(importParameterElement));
                            Log.Information("ImportFile command received.");
                            break;
                        case "MigrateContent":
                            _ = Task.Run(ContentMigrationService.HandleMigrateContent);
                            Log.Information("MigrateContent command received.");
                            break;
                        case "CancelContentMigration":
                            ContentMigrationService.Cancel();
                            break;
                        case "StorageWarningConfirm":
                            root.TryGetProperty("Parameters", out JsonElement storageWarningParameterElement);
                            _ = Task.Run(() => StorageWarningService.HandleStorageWarningConfirm(storageWarningParameterElement));
                            Log.Information("StorageWarningConfirm command received.");
                            break;
                        case "ReviewInterruptedRecordings":
                            _ = Task.Run(RecoveryService.ReviewAsync);
                            break;
                        case "RecoveryConfirm":
                            root.TryGetProperty("Parameters", out JsonElement recoveryParameterElement);
                            _ = Task.Run(() => RecoveryService.HandleRecoveryConfirm(recoveryParameterElement));
                            Log.Information("RecoveryConfirm command received.");
                            break;
                        case "ApplyVideoPreset":
                            if (root.TryGetProperty("Parameters", out var videoPresetParams) &&
                                videoPresetParams.TryGetProperty("preset", out var videoPresetEl))
                            {
                                string? videoPreset = videoPresetEl.GetString();
                                if (!string.IsNullOrEmpty(videoPreset))
                                {
                                    await PresetsService.ApplyVideoPreset(videoPreset);
                                }
                            }
                            break;
                        case "ApplyClipPreset":
                            if (root.TryGetProperty("Parameters", out var clipPresetParams) &&
                                clipPresetParams.TryGetProperty("preset", out var clipPresetEl))
                            {
                                string? clipPreset = clipPresetEl.GetString();
                                if (!string.IsNullOrEmpty(clipPreset))
                                {
                                    await PresetsService.ApplyClipPreset(clipPreset);
                                }
                            }
                            break;
                        default:
                            Log.Information($"Unknown method: {method}");
                            break;
                    }
                }
                else
                {
                    Log.Information("Method property not found in message.");
                }
            }
            catch (JsonException ex)
            {
                Log.Error($"Failed to parse message as JSON: {ex.Message}");
            }
            catch (Exception ex)
            {
                Log.Error($"Unhandled exception in message handler: {ex.Message}");
                Log.Error($"Stack trace: {ex.StackTrace}");
            }
        }

        private static string DeleteHelp => Settings.Instance.ManualDeleteMode == ManualDeleteMode.Windows
            ? "Check file access and Recycle Bin capacity. Rembobine requires a local drive with hard links and confirmation from Windows. It won’t switch to permanent deletion."
            : "Check the deletion setting and file access. A file may have changed, be locked or still be used by an export.";

        public static async Task HandleDeleteContent(JsonElement message)
        {
            Log.Information($"Handling DeleteContent with message: {message}");

            if (message.TryGetProperty("Id", out JsonElement idElement))
            {
                string id = idElement.GetString()!;
                Content? content = AppState.Instance.Content.FirstOrDefault(c => c.Id == id);

                if (content != null && !string.IsNullOrEmpty(content.FilePath))
                {
                    await using var deletion = ManualDeletion.Read(message);
                    var offer = VideoDeletionRetry.Offer(content, deletion);
                    if (offer != null || !await ContentService.DeleteContent(content.FilePath, content.Type, content.Id, deletion: deletion))
                    {
                        offer ??= VideoDeletionRetry.Offer(content, deletion);
                        await SendFrontendMessage("DeleteContentFailed", new { id, blocked = offer == null ? [] : new[] { offer } });
                        if (offer == null) await ShowModal("Could not delete video", $"“{content.FileName}” – {DeleteHelp}", "error");
                    }
                }
                else
                {
                    Log.Warning($"Content not found in state for deletion: {id}");
                    await SendFrontendMessage("DeleteContentFailed", new { id });
                    await SendStateToFrontend("Content already removed");
                }
            }
            else
            {
                Log.Information("Id property not found in DeleteContent message.");
            }
        }

        public static async Task HandleDeleteMultipleContent(JsonElement message)
        {
            Log.Information($"Handling DeleteMultipleContent with message: {message}");

            if (!message.TryGetProperty("Ids", out JsonElement idsElement))
            {
                Log.Information("Ids property not found in DeleteMultipleContent message.");
                return;
            }

            var deleted = new List<string>();
            var failed = new List<string>();
            var names = new List<string>();
            var blocked = new List<VideoDeletionRetry.Notice>();
            await using var deletion = ManualDeletion.Read(message);
            var library = AppState.Instance.Content.ToLookup(c => c.Id);
            foreach (string id in idsElement.EnumerateArray().Select(e => e.GetString()).OfType<string>().Distinct())
            {
                var content = library[id].FirstOrDefault();
                var offer = content == null ? null : VideoDeletionRetry.Offer(content, deletion);
                if (content != null && offer == null && await ContentService.RemoveVideo(content.FilePath, content.Type, id, content.LibraryFileIdentity, deletion: deletion))
                {
                    deleted.Add(id);
                    continue;
                }
                failed.Add(id);
                if (content == null) continue;
                offer ??= VideoDeletionRetry.Offer(content, deletion);
                if (offer != null) blocked.Add(offer);
                else if (names.Count < 4) names.Add(content.FileName);
            }
            try
            {
                await SettingsService.LoadContentFromFolderIntoState(true);
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Unable to reload the gallery after a batch deletion");
                await ShowModal("Could not reload the library", "Check the folder before retrying. Some changes may not be visible yet.", "warning");
            }
            finally
            {
                await SendFrontendMessage("DeleteMultipleContentResult", new { deleted, failed, blocked });
            }
            if (failed.Count > blocked.Count)
                await ShowModal("Some videos were kept",
                    $"Deleted {deleted.Count} of {failed.Count + deleted.Count}. {failed.Count - blocked.Count} could not be deleted.\n\n{string.Join("\n", names)}\n\nCheck for a changed file or a lock in another app. Retry the remaining selection.", "warning");
        }

        public static async Task StartWebsocket()
        {
            HttpListener listener = new HttpListener();
            listener.Prefixes.Add("http://localhost:44230/");
            listener.Start();
            Log.Information("WebSocket server started at ws://localhost:44230/");

            try
            {
                while (true)
                {
                    HttpListenerContext context = await listener.GetContextAsync();

                    string? origin = context.Request.Headers["Origin"];
                    if (context.Request.IsWebSocketRequest && origin != null && !Api.ContentServer.IsLocalOrigin(origin))
                    {
                        context.Response.StatusCode = 403;
                        context.Response.Close();
                    }
                    else if (context.Request.IsWebSocketRequest)
                    {
                        Log.Information("Received WebSocket connection request");

                        if (activeWebSocket != null && activeWebSocket.State == WebSocketState.Open)
                        {
                            await activeWebSocket.CloseAsync(WebSocketCloseStatus.NormalClosure, "New connection", CancellationToken.None);
                            Log.Information("Closed previous WebSocket connection.");
                        }

                        HttpListenerWebSocketContext wsContext = await context.AcceptWebSocketAsync(null);
                        WebSocket socket = wsContext.WebSocket;
                        SetActiveSocket(socket);

                        Log.Information("WebSocket connection established");
                        await HandleWebSocketAsync(socket);
                    }
                    else
                    {
                        Log.Information("Invalid request: Not a WebSocket request");
                        context.Response.StatusCode = 400;
                        context.Response.Close();
                    }
                }
            }
            catch (Exception ex)
            {
                Log.Information($"Exception in StartWebsocket: {ex.Message}");
                if (ex.StackTrace != null)
                {
                    Log.Information(ex.StackTrace);
                }
            }
        }

        private static TaskCompletionSource NewConnectedSignal() =>
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        private static WebSocket? GetOpenSocket()
        {
            lock (connectionGate)
            {
                return activeWebSocket?.State == WebSocketState.Open ? activeWebSocket : null;
            }
        }

        private static void SetActiveSocket(WebSocket socket)
        {
            lock (connectionGate)
            {
                activeWebSocket = socket;
                connectedSignal.TrySetResult();
            }
        }

        private static void ClearActiveSocket(WebSocket socket)
        {
            lock (connectionGate)
            {
                if (!ReferenceEquals(activeWebSocket, socket))
                    return;

                activeWebSocket = null;
                connectedSignal = NewConnectedSignal();
            }
            VideoDeletionRetry.Clear();
            RecordingPreviewService.SetVisible(false);
        }

        private static void ApplyPreviewVisibility(JsonElement state)
        {
            if (state.ValueKind != JsonValueKind.Object ||
                !state.TryGetProperty("PreviewVisible", out var visible) ||
                visible.ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
                !state.TryGetProperty("PreviewRevision", out var stamp) ||
                !stamp.TryGetInt64(out long revision) || revision <= 0) return;
            RecordingPreviewService.SetVisible(visible.GetBoolean() && GetOpenSocket() != null, revision);
        }

        // All callers share one signal, so a burst of messages waits once rather than once each.
        private static async Task<WebSocket?> WaitForConnectionAsync(int timeoutMs)
        {
            Task connected;
            lock (connectionGate)
            {
                if (activeWebSocket?.State == WebSocketState.Open)
                    return activeWebSocket;

                connected = connectedSignal.Task;
            }

            try
            {
                await connected.WaitAsync(TimeSpan.FromMilliseconds(timeoutMs));
            }
            catch (TimeoutException)
            {
                return null;
            }

            return GetOpenSocket();
        }

        public static async Task SendFrontendMessage(string method, object content)
        {
            if (GetOpenSocket() == null)
            {
                if (ResentOnConnect.Contains(method))
                {
                    return;
                }

                if (await WaitForConnectionAsync(ConnectGraceMs) == null)
                {
                    Log.Warning($"Dropped '{method}' message: no frontend connected within {ConnectGraceMs / 1000}s");
                    return;
                }
            }

            byte[] buffer;
            try
            {
                buffer = JsonSerializer.SerializeToUtf8Bytes(new { method, content }, jsonOptions);
            }
            catch (Exception ex)
            {
                Log.Error($"Error serializing '{method}' message: {ex.Message}");
                return;
            }

            await sendLock.WaitAsync();
            try
            {
                WebSocket? socket = GetOpenSocket();
                if (socket == null)
                {
                    Log.Warning($"Dropped '{method}' message: frontend disconnected before it was sent");
                    return;
                }

                await socket.SendAsync(
                    buffer,
                    WebSocketMessageType.Text,
                    endOfMessage: true,
                    cancellationToken: CancellationToken.None
                );
            }
            catch (Exception ex)
            {
                Log.Error($"Error sending '{method}' message: {ex.Message}");
            }
            finally
            {
                sendLock.Release();
            }
        }

        // A minimized or disconnected webview must not hide a capture warning.
        // Never delay an OBS stop on the tray thread or a slow websocket.
        internal static void RecordingWarning(string title, string description)
        {
            Log.Warning("{Title}. {Description}", title, description);
            _ = Task.Run(async () =>
            {
#if WINDOWS
                try { NotifyIconService.Warn(title, description); }
                catch (Exception ex) { Log.Warning(ex, "Could not display the tray warning"); }
#endif
                await ShowModal(title, description, "warning");
            });
        }

        public static async Task ShowModal(string title, string description, string type = "info", string? subtitle = null)
        {
            if (type != "info" && type != "warning" && type != "error")
            {
                Log.Warning($"Invalid modal type '{type}'. Defaulting to 'info'.");
                type = "info";
            }

            if (GetOpenSocket() == null)
            {
                QueuePendingModal(new PendingModal(title, subtitle, description, type));

                // A frontend may have connected in between; don't leave the modal waiting for the next one.
                if (GetOpenSocket() != null)
                    await FlushPendingModalsAsync();
                return;
            }

            await SendFrontendMessage("ShowModal", new { title, subtitle, description, type });
            Log.Information($"Sent modal to frontend: {title} ({type})");
        }

        private static void QueuePendingModal(PendingModal modal)
        {
            lock (pendingModals)
            {
                if (pendingModals.Any(m => m.Title == modal.Title && m.Description == modal.Description))
                {
                    Log.Information($"Modal '{modal.Title}' is already queued for the next frontend connection");
                    return;
                }

                if (pendingModals.Count >= MaxPendingModals)
                {
                    Log.Warning($"Discarding oldest queued modal '{pendingModals[0].Title}' to stay within {MaxPendingModals} pending modals");
                    pendingModals.RemoveAt(0);
                }

                pendingModals.Add(modal);
                Log.Information($"No frontend connected; queued modal '{modal.Title}' ({modal.Type}) for the next connection");
            }
        }

        private static async Task FlushPendingModalsAsync()
        {
            List<PendingModal> toSend;
            lock (pendingModals)
            {
                if (pendingModals.Count == 0)
                    return;

                toSend = new List<PendingModal>(pendingModals);
                pendingModals.Clear();
            }

            Log.Information($"Sending {toSend.Count} modal(s) queued while no frontend was connected");
            foreach (var modal in toSend)
            {
                await SendFrontendMessage("ShowModal", new
                {
                    title = modal.Title,
                    subtitle = modal.Subtitle,
                    description = modal.Description,
                    type = modal.Type
                });
            }
        }

        // Settings a recording reads when it starts; the frontend compares these to show pending changes
        private static readonly string[] RecordingStartSettingKeys =
        [
            "recordingMode", "resolution", "frameRate", "rateControl", "bitrate", "minBitrate", "maxBitrate",
            "crfValue", "cqLevel", "encoder", "codec", "canvasMode", "videoFraming", "enableHdr", "replayBufferDuration",
            "replayBufferMaxSize", "inputDevices", "outputDevices", "forceMonoInputSources", "inputNoiseSuppression",
            "enableSeparateAudioTracks", "audioOutputMode", "applicationAudioCaptures", "gameIntegrations",
            "webcamEnabled", "webcamDeviceId", "discardSessionsWithoutBookmarks", "splitSessionsIntoMatches"
        ];

        // Serialized exactly like the Settings message so the frontend can compare values directly
        public static JsonObject GetRecordingStartSettings()
        {
            var settings = JsonSerializer.SerializeToNode(Settings.Instance, jsonOptions)!.AsObject();
            var snapshot = new JsonObject();
            foreach (var key in RecordingStartSettingKeys)
            {
                if (settings[key] is { } value)
                    snapshot[key] = value.DeepClone();
            }
            return snapshot;
        }

        public static async Task SendSettingsToFrontend(string cause)
        {
            if (!Program.hasLoadedInitialSettings || Settings.Instance._isBulkUpdating)
                return;

            Log.Information("Sending settings to frontend ({Cause})", cause);
            await SendFrontendMessage("Settings", Settings.Instance);
        }

        // One push in flight at a time; changes made meanwhile are folded into the next push.
        // The returned task completes once a push that includes this change has been sent.
        public static Task SendStateToFrontend(string cause)
        {
            if (!Program.hasLoadedInitialSettings || Settings.Instance._isBulkUpdating)
                return Task.CompletedTask;

            Log.Information("Sending state to frontend ({Cause})", cause);

            lock (stateSendGate)
            {
                stateDirty = true;
                if (!statePumpRunning)
                {
                    statePumpRunning = true;
                    statePump = Task.Run(PumpStateAsync);
                }

                return statePump;
            }
        }

        private static async Task PumpStateAsync()
        {
            while (true)
            {
                lock (stateSendGate)
                {
                    stateDirty = false;
                }

                await SendFrontendMessage("State", AppState.Instance);

                lock (stateSendGate)
                {
                    if (stateDirty)
                        continue;

                    statePumpRunning = false;
                    return;
                }
            }
        }

        public static async Task SendGameList()
        {
            try
            {
                var gameList = GameUtils.GetGameList();
                await SendFrontendMessage("GameList", gameList);
                Log.Information("Sent game list to frontend ({Count} games)", gameList.Count);
            }
            catch (Exception ex)
            {
                Log.Error(ex, "Error sending game list to frontend");
                await SendFrontendMessage("GameList", new List<object>());
            }
        }

#if WINDOWS
        private static async Task SendRunningApps()
        {
            try
            {
                var apps = Windows.Display.WindowUtils.GetRunningApps();
                // Icons for saved apps, so they still show one when not running
                var savedIcons = Settings.Instance.ApplicationAudioCaptures
                    .Where(a => !string.IsNullOrEmpty(a.Path))
                    .DistinctBy(a => a.Exe, StringComparer.OrdinalIgnoreCase)
                    .ToDictionary(a => a.Exe, a => IconUtils.GetExeIconDataUrl(a.Path!), StringComparer.OrdinalIgnoreCase);
                await SendFrontendMessage("RunningApps", new { apps, savedIcons });
            }
            catch (Exception ex)
            {
                Log.Error(ex, "Failed to list running apps");
            }
        }
#endif

        private static async Task OpenLibraryFolder(JsonElement parameters)
        {
            try
            {
                string? section = parameters.GetProperty("sectionId").GetString();
                string? game = parameters.TryGetProperty("game", out var gameValue) ? gameValue.GetString() : null;
                string contentRoot = Path.GetFullPath(Settings.Instance.ContentFolder);
                string sectionFolder;
                string? filterFolder = null;
                if (section == "screenshots")
                {
                    sectionFolder = Path.Combine(contentRoot, FolderNames.Screenshots);
                    if (parameters.TryGetProperty("imported", out var imported) && imported.ValueKind == JsonValueKind.True)
                        filterFolder = Path.Combine(sectionFolder, ScreenshotService.ImportedFolderName);
                    else if (!string.IsNullOrEmpty(game))
                        filterFolder = ScreenshotService.GetGameFolder(sectionFolder, game);
                }
                else if (FolderNames.GetVideoTypeForSection(section) is { } type)
                {
                    sectionFolder = FolderNames.GetVideoFolderPath(contentRoot, type);
                    if (!string.IsNullOrEmpty(game))
                        filterFolder = Path.Combine(sectionFolder, StorageService.SanitizeGameNameForFolder(game.Replace('\\', '_')));
                }
                else
                {
                    throw new ArgumentException($"Unknown library section: {section}");
                }

                // Empty sections may not have a folder until their first recording or import.
                Directory.CreateDirectory(sectionFolder);
                await PlatformServices.Dialogs.OpenFolderAsync(Directory.Exists(filterFolder) ? filterFolder! : sectionFolder);
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Could not open library folder");
                await ShowModal("Could not open folder", "Check that your content folder is accessible and try again.", "error");
            }
        }

        private static async Task HandleCreateAiClip(JsonElement message)
        {
            Log.Information($"{message}");
            message.TryGetProperty("Id", out JsonElement idElement);
            await AiService.CreateHighlight(idElement.GetString()!);
        }

        private static async Task HandleCompressVideo(JsonElement message)
        {
            Log.Information($"CompressVideo: {message}");

            if (message.TryGetProperty("Id", out JsonElement idElement))
            {
                string id = idElement.GetString()!;
                Content? content = AppState.Instance.Content.FirstOrDefault(c => c.Id == id);

                if (content != null)
                {
                    await CompressionService.CompressVideo(content);
                }
                else
                {
                    Log.Warning($"Content not found in state for compression: {id}");
                }
            }
            else
            {
                Log.Error("Id property not found in CompressVideo message.");
            }
        }

        // The session being recorded as last opened, so clips can be made from it
        public static Content? LiveContent { get; private set; }

        private static readonly HashSet<string> _views = new(VideoAccess.Paths);
        private static long _viewRevision;
        private static string? _openingFilePath;
        private static ContentService.LiveWaveform? _snapshotWaveform;
        private static readonly SemaphoreSlim SnapshotBuilder = new(1, 1);

        private static bool QueueSourceRead(string? path, Func<Task> read) =>
            QueueSourceReads("Uploading the video", string.IsNullOrEmpty(path) ? [] : [path], read);

        private static bool QueueSourceReads(string purpose, IEnumerable<string> paths, Func<Task> read) =>
            QueueReserved(VideoAccess.TryRead(purpose, paths), _ => read());

        private static bool QueueExport(string purpose, IEnumerable<string> paths, Func<Task<bool>> export) =>
            QueueReserved(VideoAccess.TryExport(purpose, paths), async lease =>
            {
                if (await export()) lease.MarkPublished();
            });

        private static bool QueueReserved(VideoAccess.ReadLease? reservation, Func<VideoAccess.ReadLease, Task> read)
        {
            if (reservation == null) return false;
            _ = Task.Run(async () =>
            {
                using (reservation)
                {
                    try { await read(reservation); }
                    catch (Exception ex) { Log.Error(ex, "Unable to complete a reserved video operation"); }
                }
            });
            return true;
        }

        internal static bool TryBeginDiscard(string path) => VideoAccess.TryBeginChange(path, "Discarding a recording");
        internal static void EndDiscard(string path) => VideoAccess.EndChange(path);

        public static bool IsViewing(string filePath)
        {
            string key = VideoAccess.Key(filePath);
            lock (VideoAccess.Gate)
                return _views.Contains(key) || VideoAccess.Paths.Equals(_openingFilePath, key);
        }

        private static bool ApplyViewSnapshot(JsonElement message)
        {
            if (message.ValueKind != JsonValueKind.Object || !message.TryGetProperty("Views", out var views)
                || !message.TryGetProperty("ViewRevision", out var revision)) return false;
            var files = views.EnumerateArray().Select(v => VideoAccess.Key(v.GetString()!)).ToHashSet(VideoAccess.Paths);
            bool closed;
            lock (VideoAccess.Gate)
            {
                if (revision.GetInt64() <= _viewRevision) return true;
                _viewRevision = revision.GetInt64();
                closed = !_views.IsSubsetOf(files);
                _views.Clear();
                _views.UnionWith(files);
                if (_openingFilePath != null && files.Contains(_openingFilePath)) _openingFilePath = null;
            }
            if (closed) OnViewClosed();
            return true;
        }

        // Compatibility with a player opened before a frontend reload.
        private static void HandleVideoViewState(string? filePath, bool open)
        {
            if (string.IsNullOrEmpty(filePath)) return;
            string key = VideoAccess.Key(filePath);
            lock (VideoAccess.Gate)
            {
                if (VideoAccess.Paths.Equals(_openingFilePath, key)) _openingFilePath = null;
                if (open) _views.Add(key);
                else _views.Remove(key);
            }
            if (!open) OnViewClosed();
        }

        private static void OnViewClosed()
        {
            _ = Task.Delay(2000).ContinueWith(_ =>
            {
                ReleaseClosedSnapshot();
                MatchSplitService.DeletePendingOriginal();
            });
            BackgroundWork.ScheduleMemoryRelease();
        }

        private static async Task SendWaveformState()
        {
            await ContentService.SendActiveWaveforms();
            string? method = null;
            Content? item;
            lock (VideoAccess.Gate)
            {
                item = LiveContent;
                if (_snapshotWaveform is { Finished: true } waveform)
                    method = waveform.Published == null ? "WaveformFailed" : "WaveformCreated";
            }
            if (method != null && item != null)
                await SendFrontendMessage(method, new { id = item.Id, type = item.Type.ToString() });
        }

        private static void ReleaseClosedSnapshot()
        {
            ContentService.LiveWaveform? old;
            lock (VideoAccess.Gate)
            {
                if (LiveContent == null || IsViewing(LiveContent.FilePath)) return;
                // Keep the small bookmark snapshot for an export that is in flight.
                // Each open HTTP response owns its own reference until its last byte.
                LiveMp4.Current = null;
                old = _snapshotWaveform;
                _snapshotWaveform = null;
            }
            if (old != null) _ = old.ReleaseAsync();
            BackgroundWork.ScheduleMemoryRelease();
        }

        // Two launch surfaces can request the same large index at once. Never
        // let the older result arrive late and replace the active player's index.
        private static async Task HandleOpenRecordingSnapshot(string expectedPath, string? expectedFile, int requestId, double bookmarkTime)
        {
            if (!SnapshotBuilder.Wait(0))
            {
                await SendFrontendMessage("RecordingSnapshotFailed", new { requestId, message = "Another recording view is opening. Retry in a moment." });
                return;
            }
            try { await OpenSnapshot(expectedPath, expectedFile, requestId, bookmarkTime); }
            finally { SnapshotBuilder.Release(); }
        }

        // Builds a normal MP4 index for the in-progress Hybrid MP4 session, served without copying the file.
        // A session that is still being saved is complete on disk and served as is.
        private static async Task OpenSnapshot(string expectedPath, string? expectedFile, int requestId, double bookmarkTime)
        {
            var recording = AppState.Instance.Recording;
            bool finished = recording?.FilePath != expectedPath;
            if (finished)
                recording = OBSService.FinishingSession;
            // After a split only the file being written can be watched, with times moved to its start
            (string? source, TimeSpan fileStart) = recording?.CurrentFile ?? (null, TimeSpan.Zero);
            bookmarkTime = Math.Max(0, bookmarkTime - fileStart.TotalSeconds);
            if (recording == null || recording.FilePath != expectedPath || string.IsNullOrEmpty(source) || !File.Exists(source) ||
                (expectedFile != null && !VideoAccess.Same(source, expectedFile)))
            {
                var saved = AppState.Instance.Content.FirstOrDefault(c => c.Type == Content.ContentType.Session && c.FilePath == (expectedFile ?? expectedPath));
                if (saved != null)
                    await SendFrontendMessage("RecordingSnapshotReady", new { requestId, session = saved });
                else
                    await SendFrontendMessage("RecordingSnapshotFailed", new { requestId, message = "This recording is no longer available." });
                return;
            }

            try
            {
                LiveMp4? live = null;
                long dataLength;
                TimeSpan duration;
                if (finished)
                {
                    dataLength = new FileInfo(source).Length;
                    duration = await FFmpegService.GetVideoDuration(source);
                }
                else
                {
                    var started = DateTime.Now;
                    live = LiveMp4.TryBuild(source);
                    // A just-saved bookmark can be in the fragment OBS is still writing.
                    for (int retry = 0; retry < 3 && (live == null || live.Duration.TotalSeconds < bookmarkTime); retry++)
                    {
                        await Task.Delay(500);
                        if (!ReferenceEquals(recording, AppState.Instance.Recording)) break;
                        live = LiveMp4.TryBuild(source);
                    }
                    if (live == null)
                        throw new InvalidDataException("The recording has no complete fragments yet");
                    if (!ReferenceEquals(recording, AppState.Instance.Recording) ||
                        recording.CurrentFile.Path is not string currentPath || !VideoAccess.Same(source, currentPath))
                        throw new IOException("The recording changed files during indexing.");
                    Log.Information($"Live index built in {(DateTime.Now - started).TotalMilliseconds:F0} ms ({live.Duration}, {live.Header.Length / 1024} KB index)");
                    dataLength = live.DataLength;
                    duration = live.Duration;
                }

                var content = new Content
                {
                    Id = $"live-{Guid.NewGuid()}",
                    Type = Content.ContentType.Session,
                    Game = recording!.Game,
                    Bookmarks = recording.GetBookmarks().Select(b => b.ForFile(fileStart, fileStart + duration))
                        .OfType<Bookmark>().ToList(),
                    Matches = recording.GetMatches().Where(m => m.EndTime > fileStart).Select(m => { var shifted = m.Shifted(-fileStart); shifted.StartTime = shifted.StartTime < TimeSpan.Zero ? TimeSpan.Zero : shifted.StartTime; return shifted; }).ToList() is { Count: > 0 } matches ? matches : null,
                    FileName = Path.GetFileNameWithoutExtension(source),
                    FilePath = source,
                    FileSizeKb = dataLength / 1024,
                    FileSize = $"{dataLength / 1048576.0:F0} MB",
                    Duration = duration,
                    SnapshotSource = live?.Export,
                    CreatedAt = recording.StartTime + fileStart,
                    RecordingStartedAt = recording.StartTime.ToUniversalTime() + fileStart,
                    AudioTrackNames = recording.AudioTrackNames,
                    AudioTrackTypes = recording.AudioTrackTypes,
                };
                ContentService.LiveWaveform? old;
                lock (VideoAccess.Gate)
                {
                    LiveMp4.Current = live;
                    LiveContent = content;
                    _openingFilePath = VideoAccess.Key(source);
                    old = _snapshotWaveform;
                    _snapshotWaveform = Settings.Instance.ShowAudioWaveformInTimeline ? new(content) : null;
                }
                if (old != null) _ = old.ReleaseAsync();
                _ = ReleaseUnopenedSnapshot(content);
                await SendFrontendMessage("RecordingSnapshotReady", new { requestId, session = content });
            }
            catch (Exception ex)
            {
                Log.Error(ex, "Failed to open the session being recorded");
                await SendFrontendMessage("RecordingSnapshotFailed", new
                {
                    requestId,
                    message = ex is InvalidDataException ? "No complete video fragment is available yet. Wait a few seconds and retry." : "Could not read the recording. Check file access and retry."
                });
                // The requesting player displays the failure and offers a retry.
            }
        }

        // The requesting viewer may have closed before its snapshot arrived.
        private static async Task ReleaseUnopenedSnapshot(Content snapshot)
        {
            await Task.Delay(TimeSpan.FromSeconds(10));
            lock (VideoAccess.Gate)
            {
                if (_openingFilePath == null || !ReferenceEquals(LiveContent, snapshot))
                    return;
                _openingFilePath = null;
            }
            ReleaseClosedSnapshot();
            MatchSplitService.DeletePendingOriginal();
        }

        private static async Task<bool> HandleCreateClip(JsonElement message)
        {
            Log.Information($"{message}");

            if (message.TryGetProperty("Segments", out JsonElement segmentsElement))
            {
                var segments = new List<Segment>();
                foreach (var segmentElement in segmentsElement.EnumerateArray())
                {
                    if (segmentElement.TryGetProperty("id", out JsonElement idElement) &&
                        segmentElement.TryGetProperty("contentId", out JsonElement contentIdElement) &&
                        segmentElement.TryGetProperty("startTime", out JsonElement startTimeElement) &&
                        segmentElement.TryGetProperty("endTime", out JsonElement endTimeElement))
                    {
                        long id = idElement.GetInt64();
                        string contentId = contentIdElement.GetString()!;
                        double startTime = startTimeElement.GetDouble();
                        double endTime = endTimeElement.GetDouble();

                        Content? content = AppState.Instance.Content.FirstOrDefault(c => c.Id == contentId)
                            ?? (LiveContent?.Id == contentId ? LiveContent : null);

                        if (content == null)
                        {
                            Log.Warning($"Content not found in state for segment: {contentId}");
                            await ShowModal("Source unavailable", "A selected video is no longer available. Remove its segment and try again.", "error");
                            return false;
                        }

                        List<int>? mutedAudioTracks = null;
                        if (segmentElement.TryGetProperty("mutedAudioTracks", out JsonElement mutedEl)
                            && mutedEl.ValueKind == JsonValueKind.Array)
                        {
                            mutedAudioTracks = mutedEl.EnumerateArray().Select(e => e.GetInt32()).ToList();
                        }
                        Dictionary<int, double>? audioTrackVolumes = null;
                        if (segmentElement.TryGetProperty("audioTrackVolumes", out JsonElement volEl)
                            && volEl.ValueKind == JsonValueKind.Object)
                        {
                            audioTrackVolumes = new Dictionary<int, double>();
                            foreach (var prop in volEl.EnumerateObject())
                            {
                                if (int.TryParse(prop.Name, out int trackIdx) && prop.Value.TryGetDouble(out double vol))
                                    audioTrackVolumes[trackIdx] = vol;
                            }
                        }

                        segments.Add(new Segment
                        {
                            Id = id,
                            Type = content.Type.ToString(),
                            ContentId = content.Id,
                            SourceDuration = segmentElement.TryGetProperty("sourceDuration", out var clock) && clock.ValueKind == JsonValueKind.Number && clock.TryGetDouble(out double seconds) ? seconds : null,
                            StartTime = startTime,
                            EndTime = endTime,
                            FirstFrameTime = segmentElement.TryGetProperty("firstFrameTime", out var firstFrame) && firstFrame.ValueKind == JsonValueKind.Number ? firstFrame.GetDouble() : null,
                            LastFrameTime = segmentElement.TryGetProperty("lastFrameTime", out var lastFrame) && lastFrame.ValueKind == JsonValueKind.Number ? lastFrame.GetDouble() : null,
                            FileName = content.FileName,
                            FilePath = content.FilePath,
                            Game = content.Game,
                            Title = content.Title,
                            IgdbId = content.IgdbId,
                            MutedAudioTracks = mutedAudioTracks,
                            AudioTrackVolumes = audioTrackVolumes
                        });
                    }
                }

                bool separate = message.TryGetProperty("OutputMode", out JsonElement outputModeElement)
                    ? string.Equals(outputModeElement.GetString(), "separate", StringComparison.OrdinalIgnoreCase)
                    : segments.Count > 1;
                bool precise = message.TryGetProperty("ForcePrecise", out var exact) && exact.ValueKind == JsonValueKind.True;
                if (segments.Count != segmentsElement.GetArrayLength()) return false;
                return await ClipService.CreateClips(segments, createSeparateClips: separate, forcePrecise: precise);
            }
            else
            {
                Log.Information("Segments property not found in CreateClip message.");
                return false;
            }
        }

        // Joins whole videos, in the given order, into a new session (sessions) or a new clip (the rest)
        private static async Task<bool> HandleMergeContent(JsonElement message)
        {
            Log.Information($"MergeContent: {message}");

            List<string> ids = ReadIds(message);
            List<Content> contents = FindContents(ids);
            if (contents.Count != ids.Count)
            {
                await ShowModal("Merge failed", "A selected video is no longer available. Review the selection and try again.", "error");
                return false;
            }

            if (contents.Count > 0 && contents.All(c => c.Type == Content.ContentType.Session))
            {
                return await ClipService.MergeSessions(contents);
            }

            var segments = contents.Select((content, i) => new Segment
            {
                Id = i,
                Type = content.Type.ToString(),
                ContentId = content.Id,
                StartTime = 0,
                EndTime = content.Duration.TotalSeconds,
                FileName = content.FileName,
                FilePath = content.FilePath,
                Game = content.Game,
                IgdbId = content.IgdbId
            }).ToList();

            return await ClipService.CreateClips(segments, copyMatchingVideo: true);
        }

        // Tells the frontend whether merging the selected videos would have to re-encode them
        private static async Task HandleCheckMerge(JsonElement message)
        {
            List<string> ids = ReadIds(message);
            List<Content> contents = FindContents(ids);
            bool fast = contents.Count == ids.Count && await ClipService.CanMergeWithoutReencoding(contents);
            await SendFrontendMessage("MergeCheck", new { ids, fast });
        }

        private static List<string> ReadIds(JsonElement message) =>
            message.ValueKind == JsonValueKind.Object &&
            message.TryGetProperty("Ids", out JsonElement idsElement) &&
            idsElement.ValueKind == JsonValueKind.Array
                ? idsElement.EnumerateArray().Select(e => e.GetString()).OfType<string>().ToList()
                : [];

        private static List<Content> FindContents(List<string> ids) =>
            ids.Select(id => AppState.Instance.Content.FirstOrDefault(c => c.Id == id)).OfType<Content>().ToList();

        private static async Task SetVideoLocationAsync()
        {
            string? picked = await PlatformServices.Dialogs.PickFolderAsync("Select a folder to set as the video location.");
            if (picked != null)
            {
                string selectedPath = Shared.PathUtils.Normalize(picked);
                Log.Information($"Selected Folder: {selectedPath}");

                // Check if the new folder would exceed storage limit
                bool shouldProceed = await StorageWarningService.CheckContentFolderChange(selectedPath);
                if (shouldProceed)
                {
                    Settings.Instance.ContentFolder = selectedPath;

                    // Push the updated path to the frontend so the settings UI reflects the change
                    await SendSettingsToFrontend("Content folder changed");
                }
                // If not proceeding, a warning modal was sent to the frontend
            }
            else
            {
                Log.Information("Folder selection was canceled.");
            }
        }

        private static async Task SetCacheLocationAsync()
        {
            string? picked = await PlatformServices.Dialogs.PickFolderAsync("Select a folder for metadata, thumbnails, and waveforms.");
            if (picked != null)
            {
                string selectedPath = Shared.PathUtils.Normalize(picked);
                string oldCacheFolder = Settings.Instance.CacheFolder;
                Log.Information($"Selected Cache Folder: {selectedPath}");

                Settings.Instance.CacheFolder = selectedPath;
                SettingsService.SaveSettings();

                await SettingsService.MigrateCacheFolder(oldCacheFolder, selectedPath);

                await SendSettingsToFrontend("Cache folder changed");
            }
            else
            {
                Log.Information("Cache folder selection was canceled.");
            }
        }

        private static async Task HandleWebSocketAsync(WebSocket webSocket)
        {
            byte[] buffer = new byte[4096];
            try
            {
                while (webSocket.State == WebSocketState.Open)
                {
                    WebSocketReceiveResult result = await webSocket.ReceiveAsync(new ArraySegment<byte>(buffer), CancellationToken.None);

                    if (result.MessageType == WebSocketMessageType.Close)
                    {
                        Log.Information("Client initiated WebSocket closure.");
                        await webSocket.CloseAsync(WebSocketCloseStatus.NormalClosure, "Client initiated closure", CancellationToken.None);
                    }
                    else
                    {
                        string receivedMessage = Encoding.UTF8.GetString(buffer, 0, result.Count);
                        await HandleMessage(receivedMessage);
                    }
                }
            }
            catch (WebSocketException wsEx)
            {
                Log.Information($"WebSocketException in HandleWebSocketAsync: {wsEx.Message}");
                Log.Information($"WebSocket state at exception: {webSocket.State}");
                if (wsEx.InnerException != null)
                {
                    Log.Information($"Inner exception: {wsEx.InnerException.Message}");
                }
            }
            catch (Exception ex)
            {
                Log.Information($"General exception in HandleWebSocketAsync: {ex.Message}");
            }
            finally
            {
                ClearActiveSocket(webSocket);
                if (webSocket.State != WebSocketState.Closed && webSocket.State != WebSocketState.Aborted)
                {
                    await webSocket.CloseAsync(WebSocketCloseStatus.InternalServerError, "Server-side error", CancellationToken.None);
                }
                Log.Information("WebSocket connection closed.");
            }
        }

        // Without a path the file picker is shown; with one (a running app) it is used as the pick
        private static async Task HandleSelectGameExecutable(string? path = null)
        {
            try
            {
                string? pickedFile = path ?? await PlatformServices.Dialogs.PickFileAsync("Select Game Executable", "Executable Files (*.exe)", "exe");

                if (pickedFile != null)
                {
                    string filePath = Shared.PathUtils.Normalize(pickedFile);
                    string fileName = Path.GetFileNameWithoutExtension(filePath);

                    // If the selected exe is a known catalog game, link it (catalog name + igdb id + CDN
                    // icon) so it behaves exactly like adding from search; otherwise treat it as a custom
                    // game and extract the exe's own icon.
                    string? catalogName = GameUtils.GetGameNameFromExePath(pickedFile);
                    int? igdbId = GameUtils.GetIgdbIdFromExePath(pickedFile);
                    string? catalogIcon = GameUtils.GetIconFromExePath(pickedFile);
                    // Fall back to the exe's own icon whenever the catalog has no icon for it (even for a
                    // known game), so the entry always has the best icon available.
                    string? customIcon = catalogIcon == null
                        ? Shared.IconUtils.ExtractExeIconBase64(pickedFile)
                        : null;

                    var gameObject = new
                    {
                        name = catalogName ?? fileName,
                        paths = new[] { filePath },
                        igdbId,
                        icon = catalogIcon,
                        customIcon
                    };

                    await SendFrontendMessage("SelectedGameExecutable", gameObject);
                    Log.Information($"Selected game executable: {filePath}{(catalogName != null ? $" (matched catalog game '{catalogName}')" : "")}");
                }
                else
                {
                    await SendFrontendMessage("SelectedGameExecutable", new { paths = Array.Empty<string>() });
                }
            }
            catch (Exception ex)
            {
                Log.Error($"Error selecting game executable: {ex.Message}");
                await SendFrontendMessage("SelectedGameExecutable", new { paths = Array.Empty<string>() });
                await ShowModal("Error", $"Failed to select game executable: {ex.Message}", "error");
            }
        }
    }
}
