using System.Collections.Concurrent;
using System.Text.Json;
using Segra.Backend.Core.Models;
using Segra.Backend.Shared;

namespace Segra.Backend.Media;

internal static partial class EmbeddedMetadataService
{
    // One restart attempt per unsettled revision. A catalog reload by itself
    // must not repeatedly wake FFmpeg or write a movie the user hasn't edited.
    private static readonly ConcurrentDictionary<string, Guid> Resumed = new();

    internal static void ResumePending(IEnumerable<Content> catalog)
    {
        foreach (var item in catalog)
        {
            if (item.PendingChapterRevision is not Guid revision || string.IsNullOrEmpty(item.LibraryFileIdentity)
                || _pending.ContainsKey(item.Id) || Resumed.GetValueOrDefault(item.Id) == revision) continue;
            Resumed[item.Id] = revision;
            Schedule(item.Id);
        }
    }

    private static async Task AcknowledgeAsync(Content item, Guid revision)
    {
        string sidecar = FolderNames.GetMetadataFilePath(item.Type, item.Id);
        await ContentService.MetadataWriteLock.WaitAsync();
        try
        {
            var current = JsonSerializer.Deserialize<Content>(await File.ReadAllTextAsync(sidecar));
            if (current == null || current.Id != item.Id || current.Type != item.Type ||
                !VideoAccess.Same(current.FilePath, item.FilePath) || current.LibraryFileIdentity != item.LibraryFileIdentity ||
                LibraryVideoIndex.ReadIdentity(item.FilePath) != item.LibraryFileIdentity)
                throw new IOException("The library changed while writing chapters.");
            if (current.PendingChapterRevision == revision)
            {
                current.PendingChapterRevision = null;
                await ContentService.WriteMetadataAtomically(sidecar, current);
            }
            if (item.PendingChapterRevision == revision) item.PendingChapterRevision = null;
            Resumed.TryRemove(new KeyValuePair<string, Guid>(item.Id, revision));
        }
        finally { ContentService.MetadataWriteLock.Release(); }
    }

    // Recheck the sidecar after draining the debounce queue. A share may
    // arrive after a failed write, before the next retry or after a restart.
    internal static async Task PrepareShareAsync(Content item)
    {
        await FlushAsync(item.Id);
        var saved = await PendingVideo.ReadPublished(item.FilePath, item.Type, item.Id);
        if (item.LibraryFileIdentity != null && item.LibraryFileIdentity != saved.LibraryFileIdentity)
            throw new IOException("The video changed. Refresh the library and try again.");
        if (saved.PendingChapterRevision == null) return;
        if (!await TryEmbedAsync(saved, prepareIndex: false, reload: true) ||
            (await PendingVideo.ReadPublished(item.FilePath, item.Type, item.Id)).PendingChapterRevision != null)
            throw new IOException("The latest chapters are still in the library only. Close any other app using the video and retry.");
    }
}
