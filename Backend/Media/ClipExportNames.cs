using System.Collections.Concurrent;
using System.Text.Json;

namespace Segra.Backend.Media;

// A rename can arrive before the encoder has even chosen an output path.
// Bind it to the originating segment until the clip has a permanent library ID.
internal sealed class ClipExportNames
{
    private static readonly ConcurrentDictionary<int, ClipExportNames> Jobs = new();
    private readonly Dictionary<long, string> _titles = new();
    private readonly SemaphoreSlim _gate = new(1, 1);
    private Dictionary<long, string>? _contentIds;

    public static ClipExportNames Register(int jobId) => Jobs[jobId] = new();

    public static async Task Rename(int jobId, long segmentId, string title)
    {
        if (!Jobs.TryGetValue(jobId, out var job)) return;
        await job._gate.WaitAsync();
        try
        {
            if (job._contentIds == null)
                job._titles[segmentId] = title;
            else if (job._contentIds.TryGetValue(segmentId, out var contentId))
                await RenameContent(contentId, title);
        }
        finally { job._gate.Release(); }
    }

    public async Task Publish(Dictionary<long, string> contentIds)
    {
        await _gate.WaitAsync();
        try
        {
            _contentIds = contentIds;
            foreach (var (segmentId, title) in _titles)
                if (contentIds.TryGetValue(segmentId, out var contentId))
                    await RenameContent(contentId, title);
            _titles.Clear();
        }
        finally { _gate.Release(); }
    }

    private static Task RenameContent(string id, string title) =>
        ContentService.HandleRenameContent(JsonSerializer.SerializeToElement(new { Id = id, Title = title }));

    public async Task Release(int jobId)
    {
        // Allow already-dispatched UI commands to finish against the published IDs.
        if (_contentIds != null) await Task.Delay(TimeSpan.FromMinutes(1));
        Jobs.TryRemove(new KeyValuePair<int, ClipExportNames>(jobId, this));
    }
}
