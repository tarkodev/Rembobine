using Serilog;
using System.Text.Json;
using Segra.Backend.App;
using Segra.Backend.Core.Models;

namespace Segra.Backend.Windows.Storage
{
    /// <summary>
    /// Service for handling storage-related warnings and user confirmations
    /// </summary>
    public static class StorageWarningService
    {
        private static string LimitEffect => Settings.Instance.StorageLimitAction switch
        {
            StorageLimitAction.CleanUp => "Older eligible recordings may be permanently deleted to free space.",
            StorageLimitAction.Stop => "Recording stops at the limit. Free space or raise the limit to record again. The limit will not delete files.",
            _ => "Rembobine will warn you and continue recording. The limit will not delete files."
        };

        // Store pending imports waiting for user confirmation
        private static readonly Dictionary<string, PendingImport> _pendingImports = new();

        // Store pending content folder changes waiting for user confirmation
        private static readonly Dictionary<string, string> _pendingContentFolderChanges = new();

        private class PendingImport
        {
            public required string[] Files { get; set; }
            public required Content.ContentType ContentType { get; set; }
        }

        /// <summary>
        /// Handles the storage warning confirmation from the frontend
        /// </summary>
        public static async Task HandleStorageWarningConfirm(JsonElement parameters)
        {
            try
            {
                if (!parameters.TryGetProperty("warningId", out JsonElement warningIdElement) ||
                    !parameters.TryGetProperty("confirmed", out JsonElement confirmedElement) ||
                    !parameters.TryGetProperty("action", out JsonElement actionElement))
                {
                    Log.Error("Missing required parameters in StorageWarningConfirm");
                    return;
                }

                string warningId = warningIdElement.GetString()!;
                bool confirmed = confirmedElement.GetBoolean();
                string action = actionElement.GetString()!;

                if (action == "import")
                {
                    if (!_pendingImports.TryGetValue(warningId, out PendingImport? pendingImport))
                    {
                        Log.Warning($"No pending import found for warningId: {warningId}");
                        return;
                    }

                    _pendingImports.Remove(warningId);

                    if (confirmed)
                    {
                        Log.Information($"User confirmed import despite storage warning");
                        _ = Task.Run(() => Media.ImportService.ExecuteImport(pendingImport.Files, pendingImport.ContentType));
                    }
                    else
                    {
                        Log.Information($"User cancelled import due to storage warning");
                    }
                }
                else if (action == "contentFolder")
                {
                    if (!_pendingContentFolderChanges.TryGetValue(warningId, out string? newContentFolder))
                    {
                        Log.Warning($"No pending content folder change found for warningId: {warningId}");
                        return;
                    }

                    _pendingContentFolderChanges.Remove(warningId);

                    if (confirmed)
                    {
                        Log.Information($"User confirmed content folder change despite storage warning");
                        Settings.Instance.ContentFolder = newContentFolder;
                        // Push the updated path to the frontend so the settings UI reflects the change
                        await MessageService.SendSettingsToFrontend("Content folder changed");
                    }
                    else
                    {
                        Log.Information($"User cancelled content folder change due to storage warning");
                        // Send settings back to frontend to reset the UI
                        await MessageService.SendSettingsToFrontend("Content folder change cancelled");
                    }
                }
            }
            catch (Exception ex)
            {
                Log.Error($"Error handling storage warning confirmation: {ex.Message}");
            }
        }

        /// <summary>
        /// Checks if changing to a new content folder would exceed the storage limit.
        /// Returns true if the change should proceed, false if a warning was sent.
        /// </summary>
        public static async Task<bool> CheckContentFolderChange(string newContentFolder)
        {
            try
            {
                if (Settings.Instance.UnlimitedStorage)
                    return true;

                if (!Directory.Exists(newContentFolder))
                {
                    // New folder doesn't exist yet, no content to check
                    return true;
                }

                long newFolderSizeBytes = StorageService.CalculateLimitedSize(newContentFolder);
                double newFolderSizeGb = (double)newFolderSizeBytes / StorageService.BYTES_PER_GB;
                int storageLimitGb = Settings.Instance.StorageLimit;

                if (newFolderSizeGb >= storageLimitGb)
                {
                    // Store pending change and send warning to frontend
                    string warningId = Guid.NewGuid().ToString();
                    _pendingContentFolderChanges[warningId] = newContentFolder;

                    await MessageService.SendFrontendMessage("StorageWarning", new
                    {
                        warningId,
                        title = "Storage Limit Warning",
                        description = $"The selected folder contains {newFolderSizeGb:F2} GiB. Your storage limit is {storageLimitGb} GiB.\n\n" +
                                     $"{LimitEffect}\n\n" +
                                     $"Do you want to use this folder anyway?",
                        confirmText = "Use Folder",
                        cancelText = "Cancel",
                        action = "contentFolder",
                        actionData = new { warningId }
                    });

                    Log.Information($"Storage warning sent for content folder change. Folder size: {newFolderSizeGb:F2} GiB, Limit: {storageLimitGb} GiB");
                    return false;
                }

                return true;
            }
            catch (Exception ex)
            {
                Log.Error($"Error checking content folder size: {ex.Message}");
                return true; // Allow the change on error
            }
        }

        /// <summary>
        /// Checks if importing files would exceed the storage limit.
        /// Returns true if the import should proceed, false if a warning was sent.
        /// </summary>
        public static async Task<bool> CheckImportStorageLimit(string[] selectedFiles, Content.ContentType contentType)
        {
            try
            {
                if (Settings.Instance.UnlimitedStorage)
                    return true;

                if (contentType == Content.ContentType.Buffer && Settings.Instance.ExcludeReplayBufferFromStorageLimit)
                    return true;

                if (Settings.Instance.ExcludeClipsFromStorageLimit && contentType is Content.ContentType.Clip or Content.ContentType.Highlight)
                    return true;

                long totalImportSizeBytes = 0;
                foreach (string file in selectedFiles)
                {
                    if (File.Exists(file))
                    {
                        totalImportSizeBytes += new FileInfo(file).Length;
                    }
                }

                double totalImportSizeGb = (double)totalImportSizeBytes / StorageService.BYTES_PER_GB;
                string contentFolder = Settings.Instance.ContentFolder;
                double currentFolderSizeGb = string.IsNullOrEmpty(contentFolder) || !Directory.Exists(contentFolder)
                    ? 0
                    : (double)StorageService.CalculateLimitedSize(contentFolder) / StorageService.BYTES_PER_GB;
                double projectedSizeGb = currentFolderSizeGb + totalImportSizeGb;
                int storageLimitGb = Settings.Instance.StorageLimit;

                if (projectedSizeGb >= storageLimitGb)
                {
                    // Store pending import and send warning to frontend
                    string warningId = Guid.NewGuid().ToString();
                    _pendingImports[warningId] = new PendingImport
                    {
                        Files = selectedFiles,
                        ContentType = contentType
                    };

                    await MessageService.SendFrontendMessage("StorageWarning", new
                    {
                        warningId,
                        title = "Storage Limit Warning",
                        description = $"Importing these files ({totalImportSizeGb:F2} GiB) will reach or exceed your storage limit.\n\n" +
                                     $"Current folder size: {currentFolderSizeGb:F2} GiB\n" +
                                     $"Files to import: {totalImportSizeGb:F2} GiB\n" +
                                     $"Projected total: {projectedSizeGb:F2} GiB\n" +
                                     $"Storage limit: {storageLimitGb} GiB\n\n" +
                                     $"{LimitEffect}\n\n" +
                                     $"Do you want to continue with the import?",
                        confirmText = "Import Anyway",
                        cancelText = "Cancel",
                        action = "import",
                        actionData = new { warningId }
                    });

                    Log.Information($"Storage warning sent for import. Projected: {projectedSizeGb:F2} GiB, Limit: {storageLimitGb} GiB");
                    return false;
                }

                return true;
            }
            catch (Exception ex)
            {
                Log.Error($"Error checking import storage limit: {ex.Message}");
                return true; // Allow the import on error
            }
        }

    }
}
