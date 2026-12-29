using System.Text.Json;
using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Core.Models;
using Segra.Backend.Shared;
using Serilog;

namespace Segra.Backend.Media;

internal static partial class MediaTrash
{
    internal sealed record Item(Guid Id, string Kind, string Title, string? Game, string FileName,
        long Bytes, DateTime DeletedUtc, DateTime? ExpiresUtc, bool HasWebcam, bool CanPurge,
        bool HasPreview, double? DurationSeconds, bool IsImported, int? IgdbId);
    internal sealed record Snapshot(Item[] Items, int Unreadable, string Folder);
    private static DateTime nextCheck;
    private static string? checkedRoot;

    private static IEnumerable<Guid> Ids(string folder)
    {
        if (!Directory.Exists(folder)) yield break;
        foreach (var path in Directory.EnumerateDirectories(folder))
            if (Guid.TryParseExact(Path.GetFileName(path), "N", out var id)) yield return id;
    }

    private static bool Complete(Entry entry) => entry.Ready && entry.Data.Parts().All(p =>
    {
        var file = new FileInfo(Path.Combine(entry.Folder, p.Slot));
        return file.Exists && file.Length == p.File.Stamp.Length && file.LastWriteTimeUtc == p.File.Stamp.WriteUtc;
    });

    internal static Snapshot List()
    {
        lock (Gate)
        {
            string root = Library, folder = TrashFolder(root);
            int unreadable = 0;
            List<Item> items = [];
            foreach (var id in Ids(folder))
            {
                try
                {
                    var entry = ReadEntry(root, id);
                    var data = entry.Data;
                    bool complete = Complete(entry);
                    items.Add(new Item(data.Id, data.Video?.Type.ToString() ?? "Screenshot",
                        data.Video?.Title ?? data.Image?.Title ?? "", data.Video?.Game ?? data.Image?.Game,
                        PathUtils.Normalize(data.Media.Relative),
                        data.Parts().Sum(p => File.Exists(Path.Combine(entry.Folder, p.Slot)) ? p.File.Stamp.Length : 0L),
                        data.DeletedUtc, complete ? data.ExpiresUtc : null, data.Webcam != null, complete,
                        complete && HasPreview(data), data.Video?.Duration.TotalSeconds,
                        data.Video?.IsImported ?? data.Image?.IsImported ?? false, data.Video?.IgdbId));
                }
                catch (Exception ex)
                {
                    unreadable++;
                    Log.Warning(ex, "Leaving damaged trash entry {Id} untouched", id);
                }
            }
            return new Snapshot([.. items.OrderByDescending(item => item.DeletedUtc)], unreadable, folder);
        }
    }

    // Match deletion's lock order. Re-read the receipt after acquiring its
    // catalog lock so a concurrent purge or restore cannot reuse a stale entry.
    internal static Task RestoreAsync(Guid id) => RestoreInLibraryAsync(Library, id);

    private static async Task RestoreInLibraryAsync(string root, Guid id)
    {
        bool screenshot;
        lock (Gate) screenshot = ReadEntry(root, id).Data.Image != null;
        if (screenshot)
            ScreenshotService.WithLibraryLock(() => Restore(root, id, true));
        else
        {
            await ContentService.MetadataWriteLock.WaitAsync();
            try { Restore(root, id, false); }
            finally { ContentService.MetadataWriteLock.Release(); }
        }
    }

    private static void Restore(string root, Guid id, bool screenshot)
    {
        lock (Gate)
        {
            var entry = ReadEntry(root, id);
            var data = entry.Data;
            if (screenshot != (data.Image != null) || !VideoAccess.Same(root, Library))
                throw new IOException("The current library changed.");
            string original = Resolve(root, data.Media.Relative);
            if (!VideoAccess.TryBeginChange(original, "Restoring from Trash")) throw new IOException("This path is already in use.");
            List<(FilePart File, string Slot, string Destination)> moved = [];
            string manifest = entry.Manifest;
            try
            {
                foreach (var (part, slot) in data.Parts())
                {
                    string target = Resolve(root, part.Relative, true);
                    string source = Path.Combine(entry.Folder, slot);
                    // A previous attempt may already have returned one file from a pair.
                    if (!File.Exists(source) && !entry.Ready && Verified(target, part)) continue;
                    if (Path.Exists(target) || LibraryFolderSync.IsRecordingPath(target))
                        throw new IOException("The original name is taken. Rename the newer file first.");
                    if (!Verified(source, part)) throw new IOException("The item has changed.");
                }
                if (entry.Ready)
                {
                    // A crash mid-restore must leave a resumable item without a deadline.
                    string pending = Path.Combine(entry.Folder, "pending-" + Path.GetFileName(manifest)["ready-".Length..]);
                    File.Move(manifest, pending);
                    manifest = pending;
                }
                foreach (var (part, slot) in data.Parts())
                {
                    string source = Path.Combine(entry.Folder, slot);
                    string target = Resolve(root, part.Relative);
                    if (!File.Exists(source) && !entry.Ready && Verified(target, part)) continue;
                    VideoFile.MoveChecked(source, target, part.Matches);
                    moved.Add((part, source, target));
                }

                if (data.Video is { } video) RestoreVideoMetadata(video);
                else ScreenshotService.RestoreTrashMetadata(original, data.Image!, data.Media.Identity);
                CleanFolder(entry.Folder, manifest);
                ContentService.NotifyCatalogChanged();
            }
            catch
            {
                foreach (var (part, slot, path) in moved.AsEnumerable().Reverse())
                {
                    try { VideoFile.MoveChecked(path, slot, part.Matches); }
                    catch (Exception ex) { Log.Error(ex, "Unable to undo restore of {Path}", path); }
                }
                if (manifest != entry.Manifest && Complete(entry))
                    File.Move(manifest, entry.Manifest);
                throw;
            }
            finally { VideoAccess.EndChange(original); }
        }
    }

    private static void RestoreVideoMetadata(Content video)
    {
        string meta = FolderNames.GetMetadataFilePath(video.Type, video.Id);
        NoLink(meta);
        if (File.Exists(meta))
        {
            // A crash between moving the video and removing its sidecar can
            // leave the original receipt in both locations. Never overwrite it.
            var existing = JsonSerializer.Deserialize<Content>(File.ReadAllText(meta));
            if (existing?.Id != video.Id || existing.LibraryFileIdentity != video.LibraryFileIdentity ||
                !VideoAccess.Same(existing.FilePath, video.FilePath))
                throw new IOException("This library id is already in use.");
            return;
        }

        Directory.CreateDirectory(Path.GetDirectoryName(meta)!);
        string temporary = meta + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                JsonSerializer.Serialize(stream, video);
                stream.Flush(true);
            }
            File.Move(temporary, meta);
        }
        finally
        {
            try { File.Delete(temporary); }
            catch (Exception ex) { Log.Warning(ex, "Could not remove temporary metadata {Path}", temporary); }
        }
    }

    internal static void Purge(Guid id, DateTime? onlyIfExpired = null) =>
        PurgeInLibrary(Library, id, onlyIfExpired);

    private static void PurgeInLibrary(string root, Guid id, DateTime? onlyIfExpired = null)
    {
        lock (Gate)
        {
            if (!VideoAccess.Same(root, Library)) throw new IOException("The current library changed.");
            var entry = ReadEntry(root, id);
            var data = entry.Data;
            if (onlyIfExpired is { } now && (data.ExpiresUtc == null || data.ExpiresUtc > now)) return;
            if (!Complete(entry)) throw new IOException("Incomplete trash item. No automatic deletion.");
            VideoFile.RemoveGroup(data.Parts().Select(p =>
                (Path.Combine(entry.Folder, p.Slot), (Func<FileStream, bool>)p.File.Matches)).ToArray());
            CleanFolder(entry.Folder, entry.Manifest);

            if (data.Video is { } video && !AppState.Instance.Content.Any(c => c.Id == video.Id))
                ContentService.ForgetLinks(video.Type, video.Id);
            if (data.Image?.Index?.MediaId is { } mediaId && !AppState.Instance.Screenshots.Any(s => s.MediaId == mediaId))
                ContentService.RemoveBookmarksForDeletedMedia(BookmarkType.ScreenshotSaved, mediaId);
        }
    }

    internal static async Task ExpireDue(DateTime now, CancellationToken token)
    {
        if (!Directory.Exists(Settings.Instance.ContentFolder)) return;
        string root = Library;
        if (checkedRoot == root && nextCheck > now) return;
        nextCheck = now.AddMinutes(15);
        checkedRoot = root;
        string folder = TrashFolder(root);
        bool changed = false;
        foreach (var id in Ids(folder).ToArray())
        {
            token.ThrowIfCancellationRequested();
            try
            {
                lock (Gate)
                {
                    if (!VideoAccess.Same(root, Library)) break;
                    var item = ReadEntry(root, id);
                    if (!item.Ready || item.Data.ExpiresUtc is not { } expiry || expiry > now) continue;
                    PurgeInLibrary(root, id, now);
                    changed = true;
                }
            }
            catch (Exception ex) { Log.Warning(ex, "Could not expire trash item {Id}", id); }
        }
        if (changed)
        {
            await SettingsService.LoadContentFromFolderIntoState();
            await MessageService.SendFrontendMessage("TrashChanged", new { });
        }
    }

    internal static async Task HandleAsync(JsonElement request)
    {
        using var work = BackgroundWork.Begin();
        int done = 0, failed = 0;
        string? error = null;
        string? requestId = null;
        Snapshot? snapshot = null;
        bool undo = false;
        try
        {
            requestId = request.GetProperty("RequestId").GetString();
            string? action = request.GetProperty("Action").GetString();
            if (action is "restore" or "undo" or "purge")
            {
                // The exact receipt IDs belong to one selection. Never include
                // items added after the confirmation or in another library.
                undo = action == "undo";
                string root = Library;
                if (undo && request.GetProperty("Folder").GetString() != Settings.Instance.ContentFolder)
                    throw new IOException("The current library changed.");
                if (!undo && request.TryGetProperty("Folder", out var folder) && folder.GetString() != TrashFolder(root))
                    throw new IOException("The current library changed.");
                Guid[] ids = action == "restore" && request.TryGetProperty("Id", out var single)
                    ? [single.GetGuid()] : request.GetProperty("Ids").Deserialize<Guid[]>() ?? [];
                foreach (var id in ids.Distinct())
                {
                    try
                    {
                        if (action == "purge") PurgeInLibrary(root, id);
                        else await RestoreInLibraryAsync(root, id);
                        done++;
                    }
                    catch (Exception ex)
                    {
                        failed++;
                        Log.Warning(ex, "Kept trash entry {Id}", id);
                    }
                }
            }
            if (done > 0) await SettingsService.LoadContentFromFolderIntoState();
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "Could not complete the trash operation");
            error = done > 0 ? "The operation finished. Reopen the library to refresh it." :
                "Could not complete the Trash action. Check the current library and refresh Trash.";
        }

        if (undo)
        {
            // Do not deserialize every receipt for a transient Undo notice.
            await MessageService.SendFrontendMessage("TrashResult", new { requestId, done, failed, error });
            if (done > 0) await MessageService.SendFrontendMessage("TrashChanged", new { });
            return;
        }
        try { snapshot = List(); }
        catch (Exception ex)
        {
            Log.Warning(ex, "Could not list trash");
            error = "Cannot read Trash. Check the recording folder and permissions.";
        }
        await MessageService.SendFrontendMessage("TrashResult", new { requestId, snapshot, done, failed, error });
    }
}
