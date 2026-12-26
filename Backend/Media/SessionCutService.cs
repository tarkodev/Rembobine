using System.Collections.Concurrent;
using System.Text.Json;
using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Core.Models;
using Segra.Backend.Shared;
using Serilog;

namespace Segra.Backend.Media;

internal static class SessionCutService
{
    internal sealed record Range(long Id, double Start, double End);
    internal sealed record Request(string SourceId, List<Range> Ranges, bool Separate, bool DeleteOriginal = false);
    private sealed record Piece(Range Selection, double Origin, double Length, double Offset);
    private sealed record Output(string Path, List<Piece> Pieces)
    {
        public VideoFile.Stamp? Verified { get; set; }
        public VideoFile.Stamp? VerifiedCamera { get; set; }
        public string? WebcamPath { get; set; }
        public string? Id { get; set; }
    }

    private static string OutputTitle(string sourceTitle, int count, int index) =>
        sourceTitle.Length == 0 ? string.Empty : count == 1 ? $"{sourceTitle} (Cut)" : $"{sourceTitle} ({index + 1})";

    // ClipProgress also drives the sidebar and the pending library cards for this export.
    private sealed class Job(Request request, Content source) : IDisposable
    {
        public readonly int Id = ClipService.NextExportId();
        public readonly CancellationTokenSource Stop = new();
        private readonly object _gate = new();
        private int _percent;
        private object? _outputs;
        private bool _canCancel = true;
        private readonly Segment[] _segments = request.Ranges.Select((range, index) => new Segment
        {
            Id = range.Id,
            Type = "Session",
            ContentId = source.Id,
            FileName = source.FileName,
            FilePath = source.FilePath,
            Game = source.Game,
            IgdbId = source.IgdbId,
            StartTime = range.Start,
            EndTime = range.End,
            Title = OutputTitle(source.Title, request.Separate ? request.Ranges.Count : 1, index)
        }).ToArray();

        public Task Send(int? percent = null, object? outputs = null, string? error = null)
        {
            lock (_gate)
            {
                if (percent is >= 0 and < 96 && (percent <= _percent || Stop.IsCancellationRequested))
                    return Task.CompletedTask;
                if (percent.HasValue) _percent = percent.Value;
                if (outputs != null) _outputs = outputs;
                return MessageService.SendFrontendMessage("ClipProgress", new
                {
                    id = Id,
                    progress = _percent,
                    segments = _segments,
                    separate = request.Separate,
                    outputs = _outputs,
                    outputType = "Session",
                    operation = "losslessCut",
                    error
                });
            }
        }

        public void Cancel()
        {
            lock (_gate) { if (_canCancel) Stop.Cancel(); }
        }

        public void Dispose()
        {
            lock (_gate)
            {
                _canCancel = false;
                Stop.Dispose();
            }
        }

        public void BeginPublishing()
        {
            lock (_gate)
            {
                Stop.Token.ThrowIfCancellationRequested();
                _canCancel = false;
            }
        }
    }

    private static readonly ConcurrentDictionary<string, Job> Active = new();

    internal static bool TryCancel(int id)
    {
        var job = Active.Values.FirstOrDefault(j => j.Id == id);
        job?.Cancel();
        return job != null;
    }

    internal static Task SendActive() => Task.WhenAll(Active.Values.Select(job => job.Send()));

    internal static async Task Export(Request request)
    {
        var library = AppState.Instance.Content.ToList();
        var source = library.FirstOrDefault(c => c.Id == request.SourceId && c.Type == Content.ContentType.Session);
        if (source == null || request.Ranges is not { Count: > 0 })
        {
            await MessageService.ShowModal("Lossless Cut", "Select a passage within a finished Full Session.", "error");
            return;
        }
        using var input = VideoAccess.TryRead(source.FilePath);
        if (input == null)
        {
            await MessageService.ShowModal("Lossless Cut", "This session is being changed.", "error");
            return;
        }
        using var job = new Job(request, source);
        if (!Active.TryAdd(source.Id, job)) return;
        var names = ClipExportNames.Register(job.Id);
        var token = job.Stop.Token;
        using var work = BackgroundWork.Begin();
        var outputs = new List<Output>();
        string? scratch = null;
        bool committed = false;
        try
        {
            await job.Send();
            await EmbeddedMetadataService.FlushAsync(source.Id);
            string sidecar = FolderNames.GetMetadataFilePath(source.Type, source.Id);
            string originalMetadata = await File.ReadAllTextAsync(sidecar);
            source = JsonSerializer.Deserialize<Content>(originalMetadata) ?? throw new InvalidDataException("Could not read the session metadata.");
            if (LibraryFolderSync.IsRecordingPath(source.FilePath))
                throw new InvalidOperationException("Wait for this Full Session to finish recording.");
            if (!input.Owns(VideoAccess.Key(source.FilePath))) throw new IOException("The session moved before export.");
            var originalStamp = request.DeleteOriginal ? VideoFile.Inspect(source.FilePath) : null;
            var originalFile = new FileInfo(source.FilePath);
            long originalSize = originalFile.Length;
            DateTime originalWrite = originalFile.LastWriteTimeUtc;
            var originalCamera = request.DeleteOriginal && source.Webcam != null ? new FileInfo(source.Webcam.FilePath) : null;
            long? cameraSize = originalCamera?.Length;
            DateTime? cameraWrite = originalCamera?.LastWriteTimeUtc;
            double duration = source.Duration.TotalSeconds;
            if (request.Ranges.Any(r =>
                !double.IsFinite(r.Start) || !double.IsFinite(r.End) || r.Start < 0 || r.End <= r.Start ||
                r.Start >= duration || r.End > duration + 0.1))
                throw new InvalidDataException("Select a passage within this Full Session.");

            scratch = Path.Combine(Settings.Instance.ContentFolder, $".rembobine-cut-{Guid.NewGuid():N}");
            Directory.CreateDirectory(scratch);
            var markers = SourceMarkers(source, library);
            List<List<Range>> groups = request.Separate ? request.Ranges.Select(r => new List<Range> { r }).ToList() : [request.Ranges];
            double totalLength = request.Ranges.Sum(r => r.End - r.Start);
            double finishedLength = 0;
            foreach (var group in groups)
            {
                token.ThrowIfCancellationRequested();
                double length = group.Sum(r => r.End - r.Start);
                double videoWeight = source.Webcam == null ? 1 : 0.8;
                void Report(double fraction) => _ = job.Send((int)(94 * (finishedLength + length * fraction) / totalLength));
                string suffix = groups.Count == 1 ? "_cut" : $"_part-{outputs.Count + 1:000}";
                string folder = Path.GetDirectoryName(source.FilePath)!;
                var output = new Output(ClipService.ReserveOutputFilePath(Path.Combine(folder, source.FileName + suffix + ".mp4")), []);
                outputs.Add(output);
                var spans = group.Select(r => new TimeSegment { StartTime = r.Start, EndTime = Math.Min(duration, r.End) }).ToList();
                string staged = Path.Combine(scratch, "session.mp4");
                if (!await HighlightService.ExtractAndConcatenateSegments(source.FilePath, staged, spans,
                    progressCallback: (fraction, _) => Report(fraction * videoWeight), cancellationToken: token,
                    audioTrackNames: source.AudioTrackNames, workingDirectory: scratch, throwOnError: true,
                    onExtractedRange: (origin, length, offset) => output.Pieces.Add(new(group[output.Pieces.Count], origin, length, offset))))
                    throw new IOException("Could not copy the selected video.");
                double actual = (await FFmpegService.GetVideoDuration(staged)).TotalSeconds;
                double expected = output.Pieces.Sum(p => p.Length);
                if (actual <= 0 || output.Pieces.Count != group.Count || Math.Abs(actual - expected) > 0.1 ||
                    output.Pieces.Any(p => p.Origin + p.Length < Math.Min(duration, p.Selection.End) - 0.1))
                    throw new InvalidDataException("The exported video does not cover the expected passages.");
                var webcam = source.Webcam == null ? null : await CutWebcam(source.Webcam, output, scratch,
                    fraction => Report(videoWeight + (1 - videoWeight) * fraction), token);
                token.ThrowIfCancellationRequested();
                File.Move(staged, output.Path, true);

                var marks = new List<Bookmark>();
                var matches = new List<GameMatch>();
                var excerpts = new List<SourceExcerpt>();
                foreach (var p in output.Pieces)
                {
                    var start = TimeSpan.FromSeconds(Math.Max(0, p.Origin));
                    var end = TimeSpan.FromSeconds(Math.Min(duration, p.Origin + p.Length));
                    var shift = TimeSpan.FromSeconds(p.Offset - p.Origin);
                    marks.AddRange(ClipBookmarks.InRange(markers, start, end, start + shift, keepSourceLinks: true));
                    foreach (var match in source.Matches ?? [])
                    {
                        if (match.StartTime >= end || match.EndTime <= start) continue;
                        var kept = match.Clone();
                        kept.StartTime = (match.StartTime > start ? match.StartTime : start) + shift;
                        kept.EndTime = (match.EndTime < end ? match.EndTime : end) + shift;
                        matches.Add(kept);
                    }
                    // Carry the actual recording clock through repeated cuts and reordered passages.
                    if (source.SourceExcerpts is { Count: > 0 } prior)
                    {
                        foreach (var span in prior)
                        {
                            double left = Math.Max(start.TotalSeconds, span.Offset);
                            double right = Math.Min(end.TotalSeconds, span.Offset + span.End - span.Start);
                            if (left < right)
                                excerpts.Add(new(span.SourceId, span.Start + left - span.Offset, span.Start + right - span.Offset,
                                    left + shift.TotalSeconds, span.RecordedAt?.AddSeconds(left - span.Offset)));
                        }
                    }
                    else
                        excerpts.Add(new(source.Id, start.TotalSeconds, end.TotalSeconds, (start + shift).TotalSeconds,
                            source.GetRecordingStartTime()?.Add(start)));
                }
                string title = OutputTitle(source.Title, groups.Count, outputs.Count - 1);
                output.Id = await ContentService.CreateMetadataFile(output.Path, source.Type, source.Game,
                    marks.OrderBy(b => b.Time).ToList(), title, source.CreatedAt, source.IgdbId, source.IsImported,
                    source.AudioTrackNames, source.AudioTrackTypes, source.Compressed, source.GameExePath, webcam, matches,
                    exportedAt: DateTime.Now, sourceExcerpts: excerpts, protectFromCleanup: source.ProtectFromCleanup) ?? throw new IOException("Could not save the cut session.");
                Report(1);
                finishedLength += length;
            }

            job.BeginPublishing();
            originalFile.Refresh();
            if (!originalFile.Exists || originalFile.Length != originalSize || originalFile.LastWriteTimeUtc != originalWrite)
                throw new IOException("The session changed during export. Review the segments and try again.");
            committed = true;

            var saved = outputs.ToDictionary(o => o.Pieces[0].Selection.Id, o => o.Id!);
            var published = saved.Select(p => new { segmentId = p.Key, contentId = p.Value }).ToArray();
            await job.Send(96, published);
            foreach (var o in outputs)
                await ContentService.CreateThumbnail(o.Path, source.Type, o.Id);
            await job.Send(98);
            if (request.DeleteOriginal)
            {
                foreach (var output in outputs)
                {
                    await PendingVideo.ReadPublished(output.Path, source.Type, output.Id);
                    var expected = TimeSpan.FromSeconds(output.Pieces.Sum(p => p.Length));
                    output.Verified = VideoFile.Inspect(output.Path) ?? throw new IOException("A cut is unavailable. The original was kept.");
                    await PendingVideo.Validate(output.Path, expected, await PendingVideo.AudioTracks(source.FilePath), tolerance: 0.1);
                    if (output.WebcamPath is string camera)
                    {
                        output.VerifiedCamera = VideoFile.Inspect(camera) ?? throw new IOException("A webcam export is unavailable. The original was kept.");
                        await PendingVideo.Validate(camera);
                    }
                }

                await ContentService.MetadataWriteLock.WaitAsync();
                try
                {
                    foreach (var o in outputs) await PendingVideo.ReadPublished(o.Path, source.Type, o.Id);
                    if (outputs.Any(o => o.Verified != VideoFile.Inspect(o.Path) ||
                        (o.WebcamPath != null && o.VerifiedCamera != VideoFile.Inspect(o.WebcamPath))))
                        throw new IOException("An exported file is missing. The original was kept.");
                    originalFile.Refresh();
                    originalCamera?.Refresh();
                    if (originalStamp == null || originalStamp != VideoFile.Inspect(source.FilePath) ||
                        !originalFile.Exists || originalFile.Length != originalSize || originalFile.LastWriteTimeUtc != originalWrite ||
                        (originalCamera != null && (!originalCamera.Exists || originalCamera.Length != cameraSize || originalCamera.LastWriteTimeUtc != cameraWrite)) ||
                        source.Id != request.SourceId || await File.ReadAllTextAsync(sidecar) != originalMetadata ||
                        LibraryFolderSync.IsRecordingPath(source.FilePath))
                        throw new IOException("The original changed during export and was kept.");
                    if (!await ContentService.RemoveVideo(source.FilePath, source.Type, source.Id, source.LibraryFileIdentity, owner: input, metadataLockHeld: true))
                        throw new IOException("The cuts were exported, but the original could not be deleted.");
                }
                finally { ContentService.MetadataWriteLock.Release(); }

                var ranges = outputs.SelectMany(o => o.Pieces.Select(p => new
                {
                    p.Selection.Id,
                    contentId = o.Id,
                    filePath = PathUtils.Normalize(o.Path),
                    fileName = Path.GetFileNameWithoutExtension(o.Path),
                    p.Origin,
                    p.Length,
                    p.Offset,
                    p.Selection.Start,
                    p.Selection.End
                }));
                await MessageService.SendFrontendMessage("SessionCutOriginalDeleted", new { request.SourceId, ranges });
            }
            await SettingsService.LoadContentFromFolderIntoState(sendToFrontend: false);
            await names.Publish(saved);
            await MessageService.SendStateToFrontend("Session cut");
            await job.Send(100);
        }
        catch (Exception ex)
        {
            if (!token.IsCancellationRequested) Log.Error(ex, "Lossless cut failed for {Source}", request.SourceId);
            if (!committed)
            {
                foreach (var o in outputs)
                {
                    if (o.Id != null)
                        await ContentService.DeleteContent(o.Path, Content.ContentType.Session, o.Id, reloadState: false);
                    else if (VideoFile.Inspect(o.Path) is { Length: 0 } reservation)
                        VideoFile.RemoveUnindexed(o.Path, reservation);
                }
            }
            await SettingsService.LoadContentFromFolderIntoState();
            if (token.IsCancellationRequested)
                await job.Send(100);
            else
            {
                string error = ex is FFmpegException ff ? FFmpegErrors.DescribeForUser(ff) : ex.Message;
                await job.Send(-1, error: error);
                await MessageService.ShowModal("Lossless Cut", error, "error");
            }
        }
        finally
        {
            if (scratch != null && Directory.Exists(scratch))
                try { Directory.Delete(scratch, true); } catch (IOException ex) { Log.Warning(ex, "Could not remove session cut temporary files"); }
            Active.TryRemove(request.SourceId, out _);
            _ = names.Release(job.Id);
        }

        // The exported sessions are playable. Waveform generation has its own progress in the player.
        if (committed)
            foreach (var output in outputs)
                if (AppState.Instance.Content.FirstOrDefault(c => c.Id == output.Id) is Content session)
                    await ContentService.CreateWaveformFile(session.FilePath, source.Type, session.Id);
    }

    private static List<Bookmark> SourceMarkers(Content source, List<Content> library)
    {
        var markers = new List<Bookmark>();
        foreach (var mark in source.GetBookmarks())
        {
            if (mark.Type == BookmarkType.ReplaySaved && mark.ClipStart == null &&
                library.FirstOrDefault(c => c.Id == mark.MediaId && c.Type == Content.ContentType.Buffer) is Content replay)
            {
                var range = mark.AtTime(mark.Time);
                range.ClipStart = mark.Time - replay.Duration;
                range.ClipOffset = 0;
                markers.Add(range);
            }
            else markers.Add(mark);
        }
        // Highlights store their links on the highlight itself. Copy the links that intersect the exported passages.
        foreach (var highlight in library.Where(c => c.Type == Content.ContentType.Highlight))
            foreach (var link in highlight.SourceExcerpts?.Where(e => e.SourceId == source.Id) ?? [])
                markers.Add(new()
                {
                    Type = BookmarkType.ClipSaved,
                    MediaId = highlight.Id,
                    ClipStart = TimeSpan.FromSeconds(link.Start),
                    Time = TimeSpan.FromSeconds(link.End),
                    ClipOffset = link.Offset
                });
        return markers;
    }

    private static async Task<WebcamLayer?> CutWebcam(WebcamLayer camera, Output output, string scratch, Action<double> report, CancellationToken token)
    {
        if (!File.Exists(camera.FilePath)) throw new IOException("The session's webcam file is missing.");
        double duration = (await FFmpegService.GetVideoDuration(camera.FilePath)).TotalSeconds;
        if (duration <= 0) throw new IOException("Could not read the webcam duration.");
        var spans = new List<TimeSegment>();
        var pieces = new List<Piece>();
        foreach (var p in output.Pieces)
        {
            double end = Math.Min(duration, p.Origin + p.Length - camera.Offset);
            if (end <= Math.Max(0, p.Origin - camera.Offset)) continue;
            // Seek from the requested cut, like the main encoder. Its actual origin can be a
            // few audio samples before the video keyframe, which would select an entire extra GOP.
            double start = Math.Clamp(p.Selection.Start - camera.Offset, 0, Math.Max(0, end - 0.000001));
            spans.Add(new() { StartTime = start, EndTime = end });
            pieces.Add(p);
        }
        if (spans.Count == 0) return null;
        var offsets = new List<double>();
        string staged = Path.Combine(scratch, "webcam.mp4");
        if (!await HighlightService.ExtractAndConcatenateSegments(camera.FilePath, staged, spans, (fraction, _) => report(fraction), workingDirectory: scratch, cancellationToken: token,
            throwOnError: true, onExtractedRange: (origin, _, offset) =>
            {
                var p = pieces[offsets.Count];
                offsets.Add(p.Offset + camera.Offset + origin - p.Origin - offset);
            }))
            throw new IOException("Could not copy the webcam recording.");
        // One webcam layer has a single time offset. Check that it stays in sync across the exported passages.
        if (offsets.Any(offset => Math.Abs(offset - offsets[0]) > 0.08))
            throw new InvalidDataException("These webcam cuts cannot stay in sync in a combined session. Use Separate for these segments.");
        output.WebcamPath = ClipService.ReserveOutputFilePath(Path.Combine(Path.GetDirectoryName(camera.FilePath)!, Path.GetFileName(output.Path)));
        File.Move(staged, output.WebcamPath, true);
        return new() { FilePath = output.WebcamPath, Offset = offsets[0], X = camera.X, Y = camera.Y, Size = camera.Size, Hidden = camera.Hidden };
    }
}
