using Segra.Backend.Core.Models;

namespace Segra.Backend.Media;

internal static class RecordedFrameTime
{
    internal static DateTime? Resolve(Content video, TimeSpan position, IReadOnlyList<Content> library, Recording? recording)
    {
        var path = new HashSet<Content>();
        return Find(video, position.TotalSeconds);

        DateTime? Find(Content source, double seconds)
        {
            if (source.Type == Content.ContentType.Session && source.SourceExcerpts is { Count: > 0 } spans)
            {
                foreach (var span in spans)
                    if (span.RecordedAt is DateTime recorded && Map(span.Start, span.End, span.Offset) is double time)
                        return At(recorded, time - span.Start);
                return null;
            }
            if (source.GetRecordingStartTime() is DateTime start)
                return At(start, seconds);
            if (source.Type is not (Content.ContentType.Clip or Content.ContentType.Highlight) || !path.Add(source))
                return null;

            try
            {
                // Highlights store their cuts on the output. Clips have reverse links on their sources.
                foreach (var cut in source.SourceExcerpts ?? [])
                {
                    if (Map(cut.Start, cut.End, cut.Offset) is double time &&
                        library.FirstOrDefault(c => c.Id == cut.SourceId) is Content parent &&
                        Find(parent, time) is DateTime frame)
                        return frame;
                }
                foreach (var parent in library)
                {
                    if (path.Contains(parent)) continue;
                    foreach (var time in LinkedPositions(parent.GetBookmarks()))
                        if (Find(parent, time) is DateTime frame) return frame;
                }
                if (recording != null)
                {
                    foreach (var time in LinkedPositions(recording.GetBookmarks()))
                        if (At(recording.StartTime.ToUniversalTime(), time) is DateTime frame) return frame;
                }
                return null;
            }
            finally { path.Remove(source); }

            IEnumerable<double> LinkedPositions(IEnumerable<Bookmark> bookmarks)
            {
                foreach (var mark in bookmarks)
                {
                    if (!mark.Inherited && mark.Type == BookmarkType.ClipSaved && mark.MediaId == source.Id &&
                        mark.ClipStart is TimeSpan from && mark.ClipOffset is double offset &&
                        Map(from.TotalSeconds, mark.Time.TotalSeconds, offset) is double time)
                        yield return time;
                }
            }

            double? Map(double from, double to, double offset)
            {
                double elapsed = seconds - offset;
                double length = to - from;
                if (elapsed < 0 || !(length > 0)) return null;
                // At a cut boundary the displayed frame belongs to the next excerpt.
                return elapsed < length || (elapsed == length && seconds == source.Duration.TotalSeconds)
                    ? from + elapsed : null;
            }
        }
    }

    private static DateTime? At(DateTime start, double seconds)
    {
        if (!double.IsFinite(seconds) || seconds < 0 || seconds >= TimeSpan.MaxValue.TotalSeconds)
            return null;
        var offset = TimeSpan.FromSeconds(seconds);
        return offset <= DateTime.MaxValue - start ? start + offset : null;
    }
}
