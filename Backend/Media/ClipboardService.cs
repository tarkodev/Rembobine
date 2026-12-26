using System.Text.Json;
using Segra.Backend.App;
using Segra.Backend.Core.Models;
using Segra.Backend.Platform;
using Serilog;

namespace Segra.Backend.Media;

internal static class ClipboardService
{
    internal static async Task CheckVideoAsync(string path, string? id)
    {
        if (string.IsNullOrEmpty(id) || AppState.Instance.Content.FirstOrDefault(c =>
                c.Id == id && VideoAccess.Same(c.FilePath, path)) is not { } video)
            throw new IOException("This video changed. Refresh the library and retry.");
        await EmbeddedMetadataService.PrepareShareAsync(video);
    }

    internal static async Task PutAsync(params string[] paths)
    {
        if (!await PlatformServices.Dialogs.CopyFilesToClipboard(paths))
            throw new IOException("The clipboard was unavailable. Try copying again.");
    }

    internal static async Task CopyAsync(JsonElement request)
    {
        bool copied = false;
        string? requestId = request.TryGetProperty("RequestId", out var nonce) ? nonce.GetString() : null;
        try
        {
            string[] paths = request.TryGetProperty("FilePaths", out var files)
                ? files.Deserialize<string[]>() ?? [] : [request.GetProperty("FilePath").GetString()!];
            if (paths.Length == 0 || !paths.All(File.Exists)) throw new IOException("The selected files are no longer available.");
            using var lease = VideoAccess.TryRead(paths) ?? throw new IOException("One of the selected files is being changed.");
            if (paths.Length == 1 && Path.GetExtension(paths[0]).Equals(".mp4", StringComparison.OrdinalIgnoreCase))
            {
                await CheckVideoAsync(paths[0], request.TryGetProperty("ContentId", out var id) ? id.GetString() : null);
            }
            else
            {
                Guid[] selections = request.TryGetProperty("SelectionIds", out var ids)
                    ? ids.Deserialize<Guid[]>() ?? [] : [request.GetProperty("SelectionId").GetGuid()];
                if (selections.Length != paths.Length) throw new IOException("This selection has changed.");
                for (int i = 0; i < paths.Length; i++)
                {
                    using var file = File.OpenRead(paths[i]);
                    if (!await ScreenshotService.IsCurrentAsync(file, paths[i], selections[i]))
                        throw new IOException("A screenshot has changed. Check the selection and retry.");
                }
            }
            await PutAsync(paths);
            copied = true;
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "Could not copy the selected files");
            await MessageService.ShowModal("Could not copy", ex is IOException ? ex.Message : "Refresh the selection and retry.", "error");
        }
        finally
        {
            if (requestId != null) await MessageService.SendFrontendMessage("FileCopyResult", new { requestId, copied });
        }
    }
}
