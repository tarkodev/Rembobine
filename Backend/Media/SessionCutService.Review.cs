using System.Collections.Concurrent;
using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Core.Models;
using Segra.Backend.Shared;
using Serilog;

namespace Segra.Backend.Media;

internal static partial class SessionCutService
{
    // Do not block a recorder, an export, or a manual delete while the user
    // reviews their copies. Recheck all media on a separate, one-use decision.
    private sealed record Review(Content Source, string Metadata, VideoFile.Stamp Original, VideoFile.Stamp? Camera,
        List<Output> Outputs)
    {
        public Guid Id { get; } = Guid.NewGuid();
        public ManualDeletion Deletion { get; } = ManualDeletion.Current;
        public DateTime ExpiresUtc { get; } = DateTime.UtcNow.AddMinutes(10);

        public object Details() => new
        {
            reviewId = Id,
            deleteMode = Deletion.Mode.ToString(),
            trashDays = Deletion.Days,
            sourceId = Source.Id,
            name = string.IsNullOrWhiteSpace(Source.Title) ? Source.FileName : Source.Title,
            sourceDuration = Source.Duration.TotalSeconds,
            hasWebcam = Source.Webcam != null,
            ExpiresUtc,
            ranges = Outputs.SelectMany(o => o.Pieces.Select(p => new
            {
                p.Selection.Id,
                contentId = o.Id,
                filePath = PathUtils.Normalize(o.Path),
                fileName = Path.GetFileNameWithoutExtension(o.Path),
                p.Origin,
                p.FirstFrame,
                p.Length,
                p.Offset,
                p.Selection.Start,
                p.Selection.End
            })).ToArray()
        };

        public Task Send() => MessageService.SendFrontendMessage("SessionCutReview", Details());
    }

    private static readonly ConcurrentDictionary<Guid, Review> Reviews = new();
    internal static bool WaitingForReview(string id) =>
        !Reviews.IsEmpty && Reviews.Values.Any(value => value.Source.Id == id && value.ExpiresUtc > DateTime.UtcNow);

    private static async Task RequestReview(Review review)
    {
        if (!Reviews.TryAdd(review.Id, review)) return;
        _ = Expire(review.Id);
        await review.Send();

        static async Task Expire(Guid id)
        {
            await Task.Delay(TimeSpan.FromMinutes(10));
            Reviews.TryRemove(id, out _);
        }
    }

    internal static async Task AnswerReview(Guid id, bool delete)
    {
        if (!Reviews.TryRemove(id, out var review) || review.ExpiresUtc <= DateTime.UtcNow)
        {
            if (delete) await MessageService.ShowModal("Review expired", "No video was deleted. Check the original in Full Sessions.", "info");
            return;
        }
        if (!delete) return;
        using var work = BackgroundWork.Begin();
        await using var deletion = review.Deletion;
        var source = review.Source;
        bool removed = false;
        try
        {
            // Reserve every output during the commit so that cleanup cannot
            // remove a verified copy just before the original goes away.
            using var lease = VideoAccess.TryRead("Reviewing the original and exported cuts", review.Outputs.Select(o => o.Path).Append(source.FilePath));
            if (lease == null) throw new IOException("A video is being changed. The original was kept.");
            await ContentService.MetadataWriteLock.WaitAsync();
            try
            {
                foreach (var o in review.Outputs)
                {
                    await PendingVideo.ReadPublished(o.Path, source.Type, o.Id);
                    if (o.Verified == null || o.Verified != VideoFile.Inspect(o.Path) ||
                        (o.WebcamPath != null && (o.VerifiedCamera == null || o.VerifiedCamera != VideoFile.Inspect(o.WebcamPath))))
                        throw new IOException("An exported file is missing or changed. The original was kept.");
                }
                string metadata = FolderNames.GetMetadataFilePath(source.Type, source.Id);
                if (review.Original != VideoFile.Inspect(source.FilePath) ||
                    (source.Webcam != null && (review.Camera == null || review.Camera != VideoFile.Inspect(source.Webcam.FilePath))) ||
                    await File.ReadAllTextAsync(metadata) != review.Metadata || LibraryFolderSync.IsRecordingPath(source.FilePath))
                    throw new IOException("The original or its bookmarks changed. No video was deleted.");
                removed = await ContentService.RemoveVideo(source.FilePath, source.Type, source.Id, source.LibraryFileIdentity,
                    owner: lease, metadataLockHeld: true, deletion: deletion);
                if (!removed) throw new IOException("The original is busy or was changed. No video was deleted.");
            }
            finally { ContentService.MetadataWriteLock.Release(); }

            await MessageService.SendFrontendMessage("SessionCutOriginalDeleted", review.Details());
            await SettingsService.LoadContentFromFolderIntoState();
        }
        catch (Exception ex)
        {
            Log.Error(ex, "Unable to finish reviewing the cut of {Id}", source.Id);
            await MessageService.ShowModal("Review cut", removed
                ? "The original was removed, but the library could not refresh. Reopen Full Sessions."
                : $"The exported sessions were kept. {ex.Message}", "error");
        }
    }
}
