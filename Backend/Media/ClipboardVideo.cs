using Segra.Backend.App;
using Segra.Backend.Shared;
using Serilog;
using System.Text.Json;

namespace Segra.Backend.Media;

// Clipboard encodes are disposable copies. They never replace a library item.
internal static class ClipboardVideo
{
    internal sealed record Result(string Path, long Bytes, int? AudioTrack, long ReviewMiB = 0);
    private const int MinimumVideoKbps = 100;
    private const int MinimumAudioKbps = 64;
    private const long MiB = 1024 * 1024;
    private const double Budget = 0.95;

    private sealed record ActiveCopy(string FilePath, string? ContentId, string? RequestId, int Limit, int? Track)
    {
        internal volatile int Percent;
    }
    private static ActiveCopy? _active;

    // A user returning to the viewer can still stop a long encode.
    internal static Task SendActiveAsync(string? contentId)
    {
        var job = Volatile.Read(ref _active);
        if (contentId == null || job?.ContentId != contentId) return Task.CompletedTask;
        return MessageService.SendFrontendMessage("ClipboardCompressionProgress", new
        {
            filePath = job.FilePath,
            requestId = job.RequestId,
            status = "active",
            progress = job.Percent,
            audioTrack = job.Track,
            limit = job.Limit
        });
    }

    internal static async Task QueueAsync(JsonElement parameters)
    {
        string path = parameters.GetProperty("FilePath").GetString()!;
        string? id = parameters.TryGetProperty("ContentId", out var videoId) ? videoId.GetString() : null;
        string? requestId = parameters.TryGetProperty("RequestId", out var nonce) ? nonce.GetString() : null;
        int limit = parameters.GetProperty("MaxSizeMb").GetInt32();
        int? track = parameters.TryGetProperty("AudioTrack", out var audio) && audio.ValueKind == JsonValueKind.Number
            ? audio.GetInt32() : null;
        bool confirmed = parameters.TryGetProperty("TryAnyway", out var retry) && retry.ValueKind == JsonValueKind.True;
        var job = new ActiveCopy(path, id, requestId, limit, track);
        Task Send(string status, int progress = 0, Result? result = null, int attempt = 1)
        {
            if (status == "compressing") job.Percent = progress;
            else Interlocked.CompareExchange(ref _active, null, job);
            return MessageService.SendFrontendMessage("ClipboardCompressionProgress", new
            {
                filePath = path,
                requestId,
                status,
                progress,
                attempt,
                sizeBytes = result?.Bytes,
                audioTrack = result?.AudioTrack,
                targetMiB = result?.ReviewMiB
            });
        }

        var lease = VideoAccess.TryExport("FFmpeg · compressing for the clipboard", [path]);
        if (lease == null)
        {
            await Send("error");
            await MessageService.ShowModal("Could not copy the video", "Video is being changed.", "error");
            return;
        }

        // Register before Task.Run so a cancel or another copy cannot race the scheduled job.
        var request = new ClipboardService.CopyRequest(requestId);
        Interlocked.Exchange(ref _active, job);
        _ = Task.Run(async () =>
        {
            using var work = BackgroundWork.Begin();
            using var reservation = lease;
            using var ticket = request;
            try
            {
                ticket.Token.ThrowIfCancellationRequested();
                await ClipboardService.CheckVideoAsync(path, id);
                var result = await PrepareAsync(path, limit, track, confirmed,
                    (percent, attempt) => { _ = Send("compressing", percent, attempt: attempt); }, ticket.Token);
                ticket.Token.ThrowIfCancellationRequested();
                if (result.ReviewMiB > 0)
                {
                    await Send("review", result: result);
                    return;
                }
                await ticket.PutAsync(result.Path);
                lease.MarkPublished();
                await Send("done", 100, result);
            }
            catch (OperationCanceledException) { await Send("cancelled"); }
            catch (Exception ex)
            {
                Log.Warning(ex, "Unable to prepare a clipboard copy of {Path}", path);
                await Send("error");
                await MessageService.ShowModal("Could not copy the video", ex.Message, "error");
            }
        });
    }

    // VBR encodes may undershoot their target on very simple footage. Allow
    // an explicit attempt below the target, but never retry the same bitrate.
    internal static long MinimumTargetMiB(TimeSpan duration, bool audio) =>
        (long)Math.Ceiling(duration.TotalSeconds * (MinimumVideoKbps + (audio ? MinimumAudioKbps : 0)) * 1000 / (8 * MiB * Budget));

    // A null track preserves the historical automatic choice, -1 explicitly removes audio.
    internal static async Task<Result> PrepareAsync(string path, int limit, int? selectedTrack, bool confirmed,
        Action<int, int>? progress, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (limit <= 0) throw new InvalidDataException("Choose a positive size limit.");
        long maxBytes = limit * MiB;
        var source = VideoFile.Inspect(path) ?? throw new IOException("The video is no longer available.");
        if (source.Length <= maxBytes && selectedTrack == null)
            return new(path, source.Length, null);

        var info = await Mp4BoxReader.ReadVideoInfoAsync(path);
        if (info == null || info.Duration <= TimeSpan.Zero) throw new InvalidDataException("Could not read video duration.");
        int count = await PendingVideo.AudioTracks(path);
        int track = selectedTrack ?? (count > 0 ? 0 : -1);
        if (track < -1 || track >= count) throw new InvalidDataException("The selected audio track is no longer available.");
        long minimum = MinimumTargetMiB(info.Duration, track >= 0);
        if (minimum > limit && !confirmed) return new(path, source.Length, track, minimum);
        token.ThrowIfCancellationRequested();

        string folder = PathUtils.Combine(FolderNames.CacheFolder, "clipboard");
        Directory.CreateDirectory(folder);
        ExpireCopies(folder);
        string name = Path.GetFileNameWithoutExtension(path);
        if (name.Length > 180) name = "video";
        string destination = PathUtils.Combine(folder, $"rb-{Guid.NewGuid():N}-{name}.mp4");
        using var copy = new PendingVideo(destination);
        double seconds = info.Duration.TotalSeconds;
        int total = (int)Math.Min(500000, maxBytes * Budget * 8 / seconds / 1000);
        int audioKbps = track < 0 ? 0 : total < 428 ? MinimumAudioKbps : 128;
        int videoKbps = Math.Max(MinimumVideoKbps, total - audioKbps);
        string audioArgs = track < 0 ? "-an" : $"-map 0:a:{track} -c:a aac -b:a {audioKbps}k";

        for (int attempt = 1; attempt <= 3; attempt++)
        {
            int current = attempt;
            progress?.Invoke(0, current);
            int height = videoKbps < 500 ? 480 : videoKbps < 1500 ? 720 : 1080;
            string args = $"-nostdin -y -i \"{path}\" -map 0:v:0 {audioArgs} " +
                $"-vf \"scale=-2:'min({height},ih)'\" -c:v libx264 -preset veryfast " +
                $"-b:v {videoKbps}k -maxrate {videoKbps}k -bufsize {videoKbps * 2}k " +
                $"-fs {maxBytes + 1} -movflags +faststart -f mp4 \"{copy.TemporaryPath}\"";
            await FFmpegService.RunWithProgress(Guid.NewGuid().GetHashCode(), args, seconds,
                fraction => progress?.Invoke(Math.Min(99, (int)(fraction * 100)), current), token: token);
            token.ThrowIfCancellationRequested();
            long actual = new FileInfo(copy.TemporaryPath).Length;
            if (actual <= maxBytes)
            {
                await PendingVideo.Validate(copy.TemporaryPath, info.Duration, track < 0 ? 0 : 1, decode: false);
                if (VideoFile.Inspect(path) != source) throw new IOException("The source changed. Check the video and retry.");
                token.ThrowIfCancellationRequested();
                copy.Publish(destination);
                return new(destination, actual, track);
            }
            if (videoKbps == MinimumVideoKbps) break;
            // -fs stops writing once the cap is exceeded. Account for the missing duration as well.
            var written = await Mp4BoxReader.ReadVideoInfoAsync(copy.TemporaryPath);
            double fraction = written == null ? 1 : Math.Clamp(written.Duration.TotalSeconds / seconds, 0, 1);
            videoKbps = Math.Max(MinimumVideoKbps, (int)(videoKbps * ((double)maxBytes / actual) * fraction * 0.9));
        }
        throw new IOException($"Could not fit the complete video in {limit} MiB. Choose a larger size or a shorter clip.");
    }

    private static void ExpireCopies(string folder)
    {
        if ((File.GetAttributes(folder) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("The clipboard cache is a link. Choose a regular cache folder.");
        foreach (string old in Directory.EnumerateFiles(folder, "rb-*.mp4"))
        {
            string name = Path.GetFileName(old);
            if (name.Length < 40 || name[35] != '-' || !Guid.TryParseExact(name.AsSpan(3, 32), "N", out _)) continue;
            try
            {
                if (File.GetLastWriteTimeUtc(old) >= DateTime.UtcNow.AddDays(-1) ||
                    (File.GetAttributes(old) & FileAttributes.ReparsePoint) != 0) continue;
                // Refuse to expire a file held by a reader on Windows, even if it allows delete sharing.
                using var unused = File.Open(old, FileMode.Open, FileAccess.Read, FileShare.Delete);
                File.Delete(old);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
}
