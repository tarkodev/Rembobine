using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Core.Models;
using Segra.Backend.Shared;
using Serilog;

namespace Segra.Backend.Media;

// An offer is inert until the user accepts it. It is valid for one video,
// one library and one removal policy, and never survives a disconnected UI.
internal sealed class VideoDeletionRetry
{
    internal sealed record Notice(string Id, Guid Token, string Name, string[] Tasks, string Mode, int Days, bool CanRetry);
    private static readonly object Gate = new();
    private static readonly Dictionary<Guid, VideoDeletionRetry> Offers = [];
    private static readonly TimeSpan Lifetime = TimeSpan.FromHours(2);

    private readonly CancellationTokenSource stop = new();
    private readonly DateTime expires = DateTime.UtcNow + Lifetime;
    private readonly string root = Settings.Instance.ContentFolder;
    private readonly string cache = Settings.Instance.CacheFolder;
    private readonly Content.ContentType type;
    private readonly string path;
    private readonly string? identity;
    private readonly bool protectedFromCleanup;
    private readonly string? cameraPath;
    private readonly string? cameraId;
    private readonly ManualDeleteMode mode;
    private readonly string[] paths;
    private readonly VideoAccess.ExportWatch exports;
    private bool waiting;
    internal Notice Info { get; }
    internal VideoFile.RetryStamp? Stamp { get; }
    internal VideoFile.RetryStamp? CameraStamp { get; }

    private VideoDeletionRetry(Content item, ManualDeletion policy, string[] tasks, string[] paths, VideoAccess.ExportWatch exports)
    {
        path = item.FilePath;
        type = item.Type;
        identity = item.LibraryFileIdentity;
        protectedFromCleanup = item.ProtectFromCleanup;
        mode = policy.Mode;
        this.paths = paths;
        this.exports = exports;
        if (VideoFile.IsManaged(path, type) && !string.IsNullOrEmpty(identity))
            Stamp = VideoFile.InspectForRetry(path);
        cameraPath = item.Webcam?.FilePath;
        cameraId = item.Webcam?.LibraryFileIdentity;
        if (cameraPath != null && cameraId != null && VideoFile.IsInFolder(cameraPath, FolderNames.Webcam))
            CameraStamp = VideoFile.InspectForRetry(cameraPath);
        bool safe = Stamp != null && (string.IsNullOrEmpty(cameraPath) || CameraStamp != null) && !LibraryFolderSync.IsRecordingPath(path);
        Info = new(item.Id, Guid.NewGuid(), item.FileName, tasks, mode.ToString(), policy.Days, safe);
    }

    internal static Notice? Offer(Content item, ManualDeletion policy)
    {
        if (!policy.IsCurrent) return null;
        string[] paths = item.Webcam?.FilePath is { Length: > 0 } camera ? [item.FilePath, camera] : [item.FilePath];
        var exports = VideoAccess.WatchExports(paths);
        VideoDeletionRetry offer;
        try
        {
            var work = VideoAccess.BlockingWork(paths);
            if (work == null && policy.LockedId != item.Id && !exports.Failed)
            {
                exports.Dispose();
                return null;
            }
            offer = new VideoDeletionRetry(item, policy, work?.Tasks ?? ["File locked by another process"], paths, exports);
        }
        catch
        {
            exports.Dispose();
            throw;
        }
        lock (Gate)
        {
            foreach (var old in Offers.Values.Where(r => !r.waiting &&
                         (r.expires <= DateTime.UtcNow || r.Info.Id == item.Id)).ToList())
                Remove(old);
            var active = Offers.Values.FirstOrDefault(r => r.waiting && r.Info.Id == item.Id);
            if (active == null && offer.Info.CanRetry) Offers.Add(offer.Info.Token, offer);
            else Remove(offer);
            return active?.Info ?? offer.Info;
        }
    }

    private static void Remove(VideoDeletionRetry request)
    {
        Offers.Remove(request.Info.Token);
        request.exports.Dispose();
        request.stop.Dispose();
    }

    internal static void Clear()
    {
        lock (Gate)
        {
            foreach (var request in Offers.Values.ToArray())
            {
                if (request.waiting) request.stop.Cancel();
                else Remove(request);
            }
        }
    }

    internal static Task Respond(Guid token, bool cancel)
    {
        lock (Gate)
        {
            if (!Offers.TryGetValue(token, out var request))
                return cancel ? Task.CompletedTask : Result(token, "expired");
            if (cancel)
            {
                if (request.waiting) request.stop.Cancel();
                else Remove(request);
                return Task.CompletedTask;
            }
            if (request.waiting) return Task.CompletedTask;
            request.waiting = true;
            return Task.Run(request.RunAsync);
        }
    }

    // Repeat this check against the sidecar under the metadata lock. The
    // file stamp is also checked on the actual handle used to move/delete.
    internal bool Active =>
        !stop.IsCancellationRequested && DateTime.UtcNow < expires &&
        root == Settings.Instance.ContentFolder && cache == Settings.Instance.CacheFolder;

    internal bool Matches(Content item) => Active && !exports.Failed &&
        item.Id == Info.Id && item.Type == type && item.FilePath == path &&
        item.LibraryFileIdentity == identity && item.ProtectFromCleanup == protectedFromCleanup &&
        item.Webcam?.FilePath == cameraPath && item.Webcam?.LibraryFileIdentity == cameraId &&
        Stamp != null && VideoFile.InspectForRetry(path) == Stamp &&
        (cameraId == null || VideoFile.InspectForRetry(cameraPath!) == CameraStamp);

    private static Task Result(Guid token, string status) =>
        MessageService.SendFrontendMessage("VideoDeletionResult", new { token, status });

    private async Task RunAsync()
    {
        string status = "failed";
        try
        {
            var remaining = expires - DateTime.UtcNow;
            if (remaining <= TimeSpan.Zero) { status = "expired"; return; }
            stop.CancelAfter(remaining);
            string[] displayed = Info.Tasks;
            while (true)
            {
                stop.Token.ThrowIfCancellationRequested();
                if (exports.Failed) { status = "exportFailed"; return; }
                var work = VideoAccess.BlockingWork(paths);
                // A foreign reader can outlive FFmpeg. Probe both files on
                // every transition, even when the offer started in-process.
                string[] tasks;
                if (work != null) tasks = work.Value.Tasks;
                else if (VideoFile.HasSharingLock(path)) tasks = ["File locked by another process"];
                else if (cameraPath is { Length: > 0 } && VideoFile.HasSharingLock(cameraPath))
                    tasks = ["Linked webcam locked by another process"];
                else break;
                if (!tasks.SequenceEqual(displayed))
                {
                    displayed = tasks;
                    await MessageService.SendFrontendMessage("VideoDeletionWaiting", new { Info.Token, tasks = displayed });
                }
                if (work != null) await work.Value.Changed.WaitAsync(stop.Token);
                else await Task.Delay(TimeSpan.FromSeconds(2), stop.Token);
            }

            stop.Token.ThrowIfCancellationRequested();
            using var activity = BackgroundWork.Begin();
            await using var policy = new ManualDeletion(mode, Info.Days) { Retry = this };
            var current = AppState.Instance.Content.FirstOrDefault(c => c.Id == Info.Id);
            if (!policy.IsCurrent || current == null || !Matches(current))
            {
                status = "changed";
                return;
            }
            if (await ContentService.RemoveVideo(path, type, Info.Id, identity, deletion: policy))
            {
                status = "deleted";
                await SettingsService.LoadContentFromFolderIntoState();
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        catch (Exception ex) { Log.Warning(ex, "Unable to retry removal of {Id}", Info.Id); }
        finally
        {
            lock (Gate)
            {
                if (exports.Failed && status != "deleted") status = "exportFailed";
                if (stop.IsCancellationRequested && status != "deleted")
                    status = DateTime.UtcNow >= expires ? "expired" : "cancelled";
                Remove(this);
            }
            await Result(Info.Token, status);
        }
    }
}
