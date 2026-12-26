using Serilog;
using ObsKit.NET;
using System.Buffers;
using System.Drawing;
using ObsKit.NET.Video;
using Segra.Backend.App;
using System.Drawing.Imaging;
using ObsKit.NET.Native.Types;
using System.Runtime.InteropServices;

namespace Segra.Backend.Recorder
{
    /// <summary>
    /// Streams a low-resolution JPEG preview of the active OBS canvas to the frontend.
    /// Off by default per recording — toggled on by the user (issue #138 / #127).
    /// </summary>
    public static class RecordingPreviewService
    {
        private const uint PreviewWidth = 480;
        private const uint PreviewHeight = 270;
        private const long JpegQuality = 65L;

        private static readonly object _lock = new();
        private static RawVideoSubscription? _subscription;
        private static int _isEncoding;
        private static uint _recordingFps;
        private static bool _recordingActive;
        private static volatile bool _enabled;
        private static bool _visible;
        private static long _visibilityRevision;
        private static int _generation;
        // Only the worker owning _isEncoding touches this stream. A fresh 129,600-byte
        // buffer per JPEG used to force frequent large-object heap collections.
        private static readonly MemoryStream _jpeg = new(16 * 1024);
        // The JPEG preview uses System.Drawing/GDI+, which needs libgdiplus on Linux. Resolve it
        // lazily and defensively so a missing GDI+ never throws from this type's static constructor
        // (which would break OnRecordingStarted/OnRecordingStopped and thus every recording). When
        // null, the preview simply cannot be enabled; recording is unaffected.
        private static readonly ImageCodecInfo? _jpegCodec = TryGetJpegCodec();

        private static ImageCodecInfo? TryGetJpegCodec()
        {
            try
            {
                return ImageCodecInfo.GetImageEncoders().FirstOrDefault(c => c.MimeType == "image/jpeg");
            }
            catch (Exception ex)
            {
                Log.Warning($"Recording preview unavailable (no JPEG/GDI+ codec): {ex.Message}");
                return null;
            }
        }

        /// <summary>
        /// Whether the user wants a preview, including while its card is hidden.
        /// </summary>
        public static bool IsEnabled => _enabled;

        public static Task SendStateToFrontend() =>
            MessageService.SendFrontendMessage("RecordingPreviewState", new { enabled = IsEnabled });

        /// <summary>
        /// Called when a recording starts. Caches the recording fps for logging.
        /// Preview starts disabled and can be toggled while recording.
        /// </summary>
        public static void OnRecordingStarted(uint recordingFps)
        {
            lock (_lock)
            {
                DisposeSubscriptionLocked();
                _recordingFps = recordingFps;
                _recordingActive = true;
                _enabled = false;
            }

            _ = SendStateToFrontend();
        }

        /// <summary>
        /// Called when a recording stops. Tears down any active subscription.
        /// </summary>
        public static void OnRecordingStopped()
        {
            lock (_lock)
            {
                _recordingActive = false;
                _enabled = false;
                DisposeSubscriptionLocked();
            }

            _ = SendStateToFrontend();
        }

        /// <summary>
        /// Toggles the preview on/off. No-op if no recording is active.
        /// </summary>
        public static void Toggle()
        {
            lock (_lock)
            {
                if (!_recordingActive)
                    return;

                if (_enabled)
                {
                    _enabled = false;
                    DisposeSubscriptionLocked();
                }
                else
                {
                    _enabled = _jpegCodec != null && (!_visible || StartSubscriptionLocked());
                }
            }

            _ = SendStateToFrontend();
        }

        // With the window closed to the tray there is no consumer. Remember the
        // user's toggle, but remove the GPU readback as well as the JPEG encoder.
        // Photino dispatches messages on different workers, sometimes out of order.
        internal static void SetVisible(bool visible, long revision = 0)
        {
            bool failed = false;
            lock (_lock)
            {
                if (revision > 0)
                {
                    if (revision <= _visibilityRevision) return;
                    _visibilityRevision = revision;
                }
                _visible = visible;
                if (!visible)
                    DisposeSubscriptionLocked();
                else if (_enabled && _recordingActive && _subscription == null && !StartSubscriptionLocked())
                {
                    _enabled = false;
                    failed = true;
                }
            }
            if (failed) _ = SendStateToFrontend();
        }

        private static bool StartSubscriptionLocked()
        {
            if (_jpegCodec == null)
            {
                Log.Warning("Cannot enable recording preview: no JPEG encoder available on this platform.");
                return false;
            }

            DisposeSubscriptionLocked();

            try
            {
                // The optional JPEG monitor does not need to encode at game frame rate.
                uint divisor = Math.Max(1u, (_recordingFps + 14) / 15);
                _subscription = Obs.SubscribeRawVideo(
                    VideoFormat.BGRA,
                    PreviewWidth,
                    PreviewHeight,
                    OnFrame,
                    frameRateDivisor: divisor);
                Log.Information("Recording preview enabled ({W}x{H} @ {Fps}fps)",
                    PreviewWidth, PreviewHeight, _recordingFps / (double)divisor);
                return true;
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Failed to enable recording preview");
                _subscription = null;
                return false;
            }
        }

        private static void DisposeSubscriptionLocked()
        {
            var sub = _subscription;
            if (sub == null) return;
            _subscription = null;
            Interlocked.Increment(ref _generation);
            try
            {
                sub.Dispose();
                Log.Information("Recording preview disabled");
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Error disposing recording preview subscription");
            }
        }

        private static void OnFrame(in RawVideoFrame frame)
        {
            int generation = Volatile.Read(ref _generation);
            if (!_enabled || Volatile.Read(ref _subscription) == null)
                return;

            // Drop frames if the previous one is still encoding/sending.
            if (Interlocked.CompareExchange(ref _isEncoding, 1, 0) != 0)
                return;

            int width = (int)frame.Width;
            int height = (int)frame.Height;
            int srcStride = (int)frame.GetLinesize(0);
            int rowBytes = width * 4;
            int packedSize = rowBytes * height;

            // Copy out of the native buffer (only valid during this callback) into a tightly-packed array.
            var buffer = ArrayPool<byte>.Shared.Rent(packedSize);
            try
            {
                var src = frame.GetPlane(0, frame.Height);
                if (src.IsEmpty)
                {
                    ArrayPool<byte>.Shared.Return(buffer);
                    Interlocked.Exchange(ref _isEncoding, 0);
                    return;
                }

                for (int y = 0; y < height; y++)
                {
                    src.Slice(y * srcStride, rowBytes).CopyTo(buffer.AsSpan(y * rowBytes, rowBytes));
                }
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Preview frame copy failed");
                ArrayPool<byte>.Shared.Return(buffer);
                Interlocked.Exchange(ref _isEncoding, 0);
                return;
            }

            // Off-thread: encode to JPEG and ship over WebSocket. Free the buffer when done.
            _ = Task.Run(async () =>
            {
                try
                {
                    if (_enabled && generation == Volatile.Read(ref _generation))
                        await EncodeAndSendAsync(buffer, width, height, generation);
                }
                catch (Exception ex)
                {
                    Log.Warning(ex, "Preview frame encode/send failed");
                }
                finally
                {
                    ArrayPool<byte>.Shared.Return(buffer);
                    Interlocked.Exchange(ref _isEncoding, 0);
                }
            });
        }

        private static async Task EncodeAndSendAsync(byte[] bgra, int width, int height, int generation)
        {
            if (_jpegCodec == null)
                return;

            _jpeg.Position = 0;
            _jpeg.SetLength(0);
            // The input is packed by OnFrame and stays rented until this method returns.
            // Reuse it directly for GDI+ and release the pin before sending anything.
            var pixels = GCHandle.Alloc(bgra, GCHandleType.Pinned);
            try
            {
                using var bmp = new Bitmap(width, height, width * 4, PixelFormat.Format32bppArgb, pixels.AddrOfPinnedObject());
                using var encoderParams = new EncoderParameters(1);
                encoderParams.Param[0] = new EncoderParameter(Encoder.Quality, JpegQuality);
                bmp.Save(_jpeg, _jpegCodec, encoderParams);
            }
            finally
            {
                pixels.Free();
            }

            if (!_enabled || generation != Volatile.Read(ref _generation)) return;
            var b64 = Convert.ToBase64String(_jpeg.GetBuffer(), 0, (int)_jpeg.Length);
            await MessageService.SendFrontendMessage("RecordingPreviewFrame", new
            {
                jpegBase64 = b64,
                width,
                height
            });
        }
    }
}
