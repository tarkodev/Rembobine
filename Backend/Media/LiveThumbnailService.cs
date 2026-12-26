using Segra.Backend.App;
using Segra.Backend.Core.Models;
using Segra.Backend.Recorder;
#if WINDOWS
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
#endif

namespace Segra.Backend.Media
{
    // Captures a first thumbnail and refreshes it at low frequency on a visible card.
    internal static class LiveThumbnailService
    {
        private const int Width = 960;
        private const int BlackPixelThreshold = 20;

        private static readonly object _lock = new();
        private static string? _filePath;
        private static History _history = new();
        private static long _lastCheck;
#if WINDOWS
        private static int _refreshing;
#endif

        private readonly record struct Sample(byte[]? Jpeg, string? Issue, byte[]? Pixels = null);

        // A missing thumbnail, a dark sample and an unchanged image mean different
        // things. They are hints for the user, never reasons to discard video.
        internal sealed class History
        {
            public byte[]? Image { get; private set; }
            public string? Issue { get; private set; }
            public int Seconds { get; private set; }
            private long _since;
            private long? _previous;
            private string? _lastIssue;

            private byte[]? _reference;

            public void Observe(byte[]? jpeg, string? issue, long now) =>
                ObserveFrame(jpeg, issue, now, null);

            // Compare against the first frame in the run, not the last one. A slow
            // fade must not count as a freeze just because each step is small.
            public void ObserveFrame(byte[]? jpeg, string? issue, long now, byte[]? pixels)
            {
                bool similar = pixels == null
                    ? _reference == null && jpeg.AsSpan().SequenceEqual(Image)
                    : Similar(pixels, _reference);
                if (_previous == null || now - _previous > 35000 || issue != _lastIssue || !similar)
                {
                    _since = now;
                    _reference = pixels;
                }
                Image = jpeg;
                _previous = now;
                _lastIssue = issue;
                Seconds = (int)Math.Max(0, (now - _since) / 1000);
                Issue = issue ?? (Seconds >= 45 ? "unchanged" : null);
            }

            private static bool Similar(byte[] frame, byte[]? reference)
            {
                if (reference == null || frame.Length != reference.Length) return false;
                for (int i = 0; i < frame.Length; i++)
                    if (Math.Abs(frame[i] - reference[i]) > 3) return false;
                return true;
            }
        }

        public static void OnRecordingStarted(Recording recording)
        {
            if (recording.FilePath is not string filePath) return;
            lock (_lock)
            {
                _filePath = filePath;
                _history = new();
                _lastCheck = Environment.TickCount64;
            }
            _ = Task.Run(() => CaptureLoop(recording, filePath));
        }

        public static void OnRecordingStopped()
        {
            lock (_lock)
            {
                _filePath = null;
                _history = new();
            }
        }

        internal static void OnSourceLost(Recording recording)
        {
            lock (_lock)
            {
                if (!ReferenceEquals(AppState.Instance.Recording, recording) || _filePath != recording.FilePath) return;
                _history = new();
                _lastCheck = 0;
            }
        }

        public static byte[]? Get(string filePath)
        {
            lock (_lock)
                return _filePath != null && LiveMp4.SamePath(_filePath, filePath) ? _history.Image : null;
        }

        public static void Refresh(string path)
        {
#if WINDOWS
            var recording = AppState.Instance.Recording;
            if (recording?.FilePath is not string filePath || !LiveMp4.SamePath(filePath, path)) return;
            lock (_lock)
            {
                if (Environment.TickCount64 - _lastCheck < 12000 || Interlocked.Exchange(ref _refreshing, 1) != 0) return;
                _lastCheck = Environment.TickCount64;
            }
            _ = Task.Run(async () =>
            {
                try { await Capture(recording, filePath, reportFailure: true); }
                finally { Interlocked.Exchange(ref _refreshing, 0); }
            });
#endif
        }

        private static async Task CaptureLoop(Recording recording, string filePath)
        {
            // Back off expensive thumbnail reads on loading screens. The
            // recorder's small health sample is independent of this JPEG.
            int[] delays = [0, 500, 1000, 2000, 3000, 3500];
            for (int attempt = 0; attempt < delays.Length; attempt++)
            {
                if (delays[attempt] > 0) await Task.Delay(delays[attempt]);
                if (await Capture(recording, filePath, reportFailure: attempt == delays.Length - 1)) return;
            }
        }

        private static async Task<bool> Capture(Recording recording, string filePath, bool reportFailure)
        {
            if (!ReferenceEquals(AppState.Instance.Recording, recording)) return true;
            History requested;
            lock (_lock) requested = _history;
            var sample = recording.CaptureUnavailable
                ? new Sample(null, "unavailable")
                : await TryCapture(filePath);
            string? issue;
            int seconds;
            lock (_lock)
            {
                if (!ReferenceEquals(AppState.Instance.Recording, recording) || _filePath != filePath ||
                    !ReferenceEquals(_history, requested)) return true;
                _history.ObserveFrame(sample.Jpeg, sample.Issue, Environment.TickCount64, sample.Pixels);
                (issue, seconds) = (_history.Issue, _history.Seconds);
            }
            if (sample.Jpeg != null || reportFailure)
                await MessageService.SendFrontendMessage("LiveThumbnailReady",
                    new { filePath, available = sample.Jpeg != null, issue, seconds });
            return sample.Jpeg != null;
        }

#if WINDOWS
        private static Task<Sample> TryCapture(string filePath)
        {
            var screenshot = OBSService.TakeCanvasScreenshot();
            if (screenshot == null) return Task.FromResult(new Sample(null, "unavailable"));
            if (IsBlack(screenshot.Pixels)) return Task.FromResult(new Sample(null, "black"));
            try
            {
                var image = EncodeJpeg(screenshot.Pixels, (int)screenshot.Width, (int)screenshot.Height);
                return Task.FromResult(new Sample(image, null,
                    SampleColors(screenshot.Pixels, (int)screenshot.Width, (int)screenshot.Height)));
            }
            catch { return Task.FromResult(new Sample(null, "unavailable")); }
        }

        // A still D3D surface can produce several distinct JPEG bitstreams. Keep
        // a small RGB grid before compression and ignore alpha and rounding noise.
        private static byte[] SampleColors(byte[] bgra, int width, int height)
        {
            const int columns = 160, rows = 90;
            var grid = new byte[columns * rows * 3];
            int target = 0;
            for (int y = 0; y < rows; y++)
            {
                int row = ((2 * y + 1) * height / (2 * rows)) * width;
                for (int x = 0; x < columns; x++)
                {
                    int source = (row + (2 * x + 1) * width / (2 * columns)) * 4;
                    grid[target++] = bgra[source];
                    grid[target++] = bgra[source + 1];
                    grid[target++] = bgra[source + 2];
                }
            }
            return grid;
        }

        // True when no sampled pixel is brighter than near-black
        private static bool IsBlack(byte[] bgra)
        {
            for (int i = 0; i + 3 < bgra.Length; i += 4 * 7)
            {
                if (0.114 * bgra[i] + 0.587 * bgra[i + 1] + 0.299 * bgra[i + 2] > BlackPixelThreshold)
                    return false;
            }
            return true;
        }

        private static readonly ImageCodecInfo _jpegCodec = ImageCodecInfo.GetImageEncoders().First(c => c.MimeType == "image/jpeg");

        private static byte[] EncodeJpeg(byte[] bgra, int width, int height)
        {
            using var source = new Bitmap(width, height, PixelFormat.Format32bppRgb);
            var data = source.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
            try
            {
                for (int y = 0; y < height; y++)
                    Marshal.Copy(bgra, y * width * 4, data.Scan0 + y * data.Stride, width * 4);
            }
            finally
            {
                source.UnlockBits(data);
            }

            int targetWidth = Math.Min(Width, width);
            int targetHeight = Math.Max(1, (int)Math.Round(height * (double)targetWidth / width));
            using var scaled = new Bitmap(targetWidth, targetHeight, PixelFormat.Format24bppRgb);
            using (var g = Graphics.FromImage(scaled))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.DrawImage(source, 0, 0, targetWidth, targetHeight);
            }

            using var ms = new MemoryStream();
            using var encoderParams = new EncoderParameters(1);
            encoderParams.Param[0] = new EncoderParameter(Encoder.Quality, 85L);
            scaled.Save(ms, _jpegCodec, encoderParams);
            return ms.ToArray();
        }
#else
        // No GDI+ off Windows, so the frame is read back from the file being written
        private static async Task<Sample> TryCapture(string filePath)
        {
            if (LiveMp4.TryBuild(filePath) is not { Duration: var complete })
                return new(null, "unavailable");

            try
            {
                // Seeking past the fully written fragments lands on the partial tail, which does not decode
                var result = await FFmpegService.GenerateLiveThumbnail(filePath, Math.Max(0, complete.TotalSeconds - 1), Width);
                return new(result, result == null ? "unavailable" : null);
            }
            catch (Exception)
            {
                return new(null, "unavailable");
            }
        }
#endif
    }
}
