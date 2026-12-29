using Serilog;
using System.Globalization;
using System.Buffers;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using System.Web;
using Segra.Backend.Auth;
using Segra.Backend.App;
using Segra.Backend.Media;
using Segra.Backend.Shared;
using Segra.Backend.Core.Models;

namespace Segra.Backend.Api
{
    internal class ContentServer
    {
        internal static int Port { get; private set; }
        private const int StreamBufferSize = 262144;

        public static void StartServer()
        {
            // Keep the media listener separate from Segra, whichever app starts first.
            // Windows can reserve that entire range even when no process is listening.
            int port = 44232;
            for (int attempt = 0; ; attempt++)
            {
                var listener = new HttpListener();
                string prefix = $"http://localhost:{port}/";
                listener.Prefixes.Add(prefix);
                try
                {
                    listener.Start();
                }
                catch (HttpListenerException ex)
                {
                    listener.Close();
                    if (attempt >= 5) throw;
                    Log.Warning(ex, "Media port {Port} unavailable, selecting a free loopback port", port);
                    using var probe = new TcpListener(IPAddress.Loopback, 0);
                    probe.Start();
                    port = ((IPEndPoint)probe.LocalEndpoint).Port;
                    continue;
                }

                Port = port;
                Log.Information("Server started at {Prefix}", prefix);
                _ = AcceptRequestsAsync(listener);
                return;
            }
        }

        private static async Task AcceptRequestsAsync(HttpListener listener)
        {
            Log.Information("ContentServer now accepting requests");

            while (listener.IsListening)
            {
                try
                {
                    var context = await listener.GetContextAsync();
                    _ = ProcessRequestAsync(context);
                }
                catch (HttpListenerException ex) when (ex.ErrorCode == 995)
                {
                    Log.Information("ContentServer listener stopped");
                    break;
                }
                catch (ObjectDisposedException)
                {
                    Log.Information("ContentServer listener disposed");
                    break;
                }

                catch (Exception ex)
                {
                    Log.Error(ex, "Error accepting request");
                }
            }

            Log.Information("ContentServer stopped accepting requests");
        }

        private static async Task ProcessRequestAsync(HttpListenerContext context)
        {
            var response = context.Response;

            try
            {
                var rawUrl = context.Request.RawUrl ?? "";
                var path = context.Request.Url?.AbsolutePath ?? "";

                if (path == "/api/trash-preview")
                {
                    AddCorsHeader(context);
                    response.AddHeader("Cache-Control", "private, no-store");
                    response.AddHeader("X-Content-Type-Options", "nosniff");
                    if (context.Request.HttpMethod != "GET" ||
                        !Guid.TryParse(context.Request.QueryString["id"], out var id) ||
                        MediaTrash.ReadPreview(id) is not { } preview)
                    {
                        response.StatusCode = (int)HttpStatusCode.NotFound;
                        return;
                    }
                    response.ContentType = preview.ContentType;
                    response.ContentLength64 = preview.Bytes.Length;
                    await response.OutputStream.WriteAsync(preview.Bytes);
                }
                else if (rawUrl.StartsWith("/api/thumbnail"))
                {
                    await HandleThumbnailRequest(context);
                }
                else if (rawUrl.StartsWith("/api/content"))
                {
                    await HandleContentRequest(context);
                }
                else if (path == "/api/screenshots")
                {
                    await HandleScreenshotUpload(context);
                }
                else if (DiscordLoginService.IsCallbackPath(path))
                {
                    await DiscordLoginService.HandleCallbackAsync(context);
                }
                else
                {
                    response.StatusCode = (int)HttpStatusCode.NotFound;
                    response.ContentType = "text/plain";
                    using (var writer = new StreamWriter(response.OutputStream))
                    {
                        await writer.WriteAsync("Invalid endpoint.");
                    }
                }
            }
            catch (HttpListenerException)
            {
            }
            catch (Exception ex)
            {
                // Path only: auth callback query strings carry session tokens.
                Log.Error(ex, "Error processing request for {Path}", context.Request.Url?.AbsolutePath);
                try
                {
                    if (!response.OutputStream.CanWrite)
                        return;

                    response.StatusCode = (int)HttpStatusCode.InternalServerError;
                    response.ContentType = "text/plain";
                    using (var writer = new StreamWriter(response.OutputStream))
                    {
                        await writer.WriteAsync("Internal server error");
                    }
                }
                catch
                {
                }
            }
            finally
            {
                try
                {
                    response.Close();
                }
                catch
                {
                }
            }
        }

        private static async Task HandleThumbnailRequest(HttpListenerContext context)
        {
            var query = HttpUtility.ParseQueryString(context.Request?.Url?.Query ?? "");
            string rawInput = query["input"] ?? "";
            string timeParam = query["time"] ?? "";
            var response = context.Response;

            AddCorsHeader(context);

            string? input = ValidateUserPath(rawInput);
            if (input == null || !File.Exists(input))
            {
                Log.Warning("Thumbnail request file not found or invalid: {Input}", rawInput);
                response.StatusCode = (int)HttpStatusCode.NotFound;
                response.ContentType = "text/plain";
                using (var writer = new StreamWriter(response.OutputStream))
                {
                    await writer.WriteAsync("File not found.");
                }
                return;
            }

            if (query["live"] == "1")
            {
                await HandleLiveThumbnailRequest(input, response);
            }
            else if (string.IsNullOrEmpty(timeParam))
            {
                response.ContentType = "image/jpeg";
                response.AddHeader("Cache-Control", "public, max-age=86400");
                response.AddHeader("Expires", DateTime.UtcNow.AddDays(7).ToString("R"));

                try
                {
                    var lastModified = File.GetLastWriteTimeUtc(input);
                    response.AddHeader("Last-Modified", lastModified.ToString("R"));
                }
                catch (Exception ex)
                {
                    Log.Warning(ex, "Could not get last modified time for {Input}", input);
                }

                using (var fs = new FileStream(input, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 81920, useAsync: true))
                {
                    response.ContentLength64 = fs.Length;
                    await fs.CopyToAsync(response.OutputStream);
                }
            }
            else
            {
                if (!double.TryParse(timeParam, System.Globalization.NumberStyles.AllowDecimalPoint, System.Globalization.CultureInfo.InvariantCulture, out double timeSeconds))
                {
                    Log.Warning("Could not parse timeParam={TimeParam}, using 0.0", timeParam);
                    timeSeconds = 0.0;
                }

                if (!FFmpegService.FFmpegExists())
                {
                    Log.Error("FFmpeg executable not found");
                    response.StatusCode = (int)HttpStatusCode.InternalServerError;
                    response.ContentType = "text/plain";
                    using (var writer = new StreamWriter(response.OutputStream))
                    {
                        await writer.WriteAsync("FFmpeg not found on server.");
                    }
                    return;
                }

                // Card-sized frames ask for a width and get card quality; timeline frames stay small
                byte[] jpegBytes = int.TryParse(query["width"], out int width)
                    ? await FFmpegService.GenerateThumbnail(input, timeSeconds, Math.Clamp(width, 160, 1920), quality: 6)
                    : await FFmpegService.GenerateThumbnail(input, timeSeconds);

                if (jpegBytes != null && jpegBytes.Length > 0)
                {
                    response.ContentType = "image/jpeg";
                    response.AddHeader("Cache-Control", "no-cache, no-store, must-revalidate");
                    response.AddHeader("Pragma", "no-cache");
                    response.AddHeader("Expires", "0");
                    response.ContentLength64 = jpegBytes.Length;
                    await response.OutputStream.WriteAsync(jpegBytes, 0, jpegBytes.Length);
                }
                else
                {
                    Log.Error("No thumbnail data received from FFmpeg");
                    response.StatusCode = (int)HttpStatusCode.InternalServerError;
                    response.ContentType = "text/plain";
                    using (var writer = new StreamWriter(response.OutputStream))
                    {
                        await writer.WriteAsync("Failed to generate thumbnail.");
                    }
                }
            }
        }

        // 204 until the backend has captured a frame that is not black
        private static async Task HandleLiveThumbnailRequest(string input, HttpListenerResponse response)
        {
            byte[]? jpegBytes = LiveThumbnailService.Get(input);
            if (jpegBytes == null)
            {
                response.StatusCode = (int)HttpStatusCode.NoContent;
                return;
            }

            response.ContentType = "image/jpeg";
            response.AddHeader("Cache-Control", "no-cache, no-store, must-revalidate");
            response.ContentLength64 = jpegBytes.Length;
            await response.OutputStream.WriteAsync(jpegBytes, 0, jpegBytes.Length);
        }

        private static async Task HandleContentRequest(HttpListenerContext context)
        {
            var query = HttpUtility.ParseQueryString(context.Request?.Url?.Query ?? "");
            string rawInput = query["input"] ?? "";
            var response = context.Response;

            AddCorsHeader(context);

            string? fileName = ValidateUserPath(rawInput);
            if (fileName == null || !File.Exists(fileName))
            {
                response.StatusCode = (int)HttpStatusCode.NotFound;
                response.ContentType = "text/plain";
                using (var writer = new StreamWriter(response.OutputStream))
                {
                    await writer.WriteAsync("File not found.");
                }
                return;
            }

            if (fileName.EndsWith(".mp4", StringComparison.OrdinalIgnoreCase))
            {
                // An older HTTP range request must never pick up bytes from a
                // different index while the active file continues to grow.
                if (query["live"] is string snapshotId &&
                    AppState.Instance.Recording?.CurrentFile.Path is string recordingPath && VideoAccess.Same(recordingPath, fileName))
                {
                    LiveMp4? live;
                    lock (VideoAccess.Gate)
                        live = MessageService.LiveContent?.Id == snapshotId ? LiveMp4.Find(fileName) : null;
                    if (live == null)
                    {
                        response.StatusCode = (int)HttpStatusCode.Gone;
                        return;
                    }
                    await StreamLiveVideo(live, context);
                }
                else
                    await StreamVideoFile(fileName, context, query["playback"] == "1");
            }
            else if (fileName.EndsWith(".peaks.json", StringComparison.OrdinalIgnoreCase) && query["pixels"] != null)
            {
                if (!double.TryParse(query["pixels"], NumberStyles.Float, CultureInfo.InvariantCulture, out double pixels) ||
                    !double.IsFinite(pixels) || pixels <= 0 || pixels > int.MaxValue ||
                    !int.TryParse(query["left"], out int left) || left < 0 || left >= pixels ||
                    !int.TryParse(query["width"], out int width) || width is < 1 or > WaveformView.MaxWidth)
                {
                    response.StatusCode = (int)HttpStatusCode.BadRequest;
                    return;
                }
                byte[] bars = await WaveformView.RenderAsync(fileName, pixels, left, width);
                response.ContentType = "application/octet-stream";
                response.AddHeader("Cache-Control", "no-store");
                response.ContentLength64 = bars.Length;
                await response.OutputStream.WriteAsync(bars);
            }
            else if (fileName.EndsWith(".json", StringComparison.OrdinalIgnoreCase))
            {
                await StreamJsonFile(fileName, response);
            }
            else if (ScreenshotService.GetScreenshotContentType(fileName) is string imageType)
            {
                response.ContentType = imageType;
                await using var image = new FileStream(fileName, FileMode.Open, FileAccess.Read,
                    FileShare.Read | FileShare.Delete, 81920, useAsync: true);
                if (query["selection"] is string selection && (!Guid.TryParse(selection, out var identity) ||
                    !await ScreenshotService.IsCurrentAsync(image, fileName, identity)))
                {
                    response.StatusCode = (int)HttpStatusCode.Conflict;
                    return;
                }
                response.ContentLength64 = image.Length;
                await image.CopyToAsync(response.OutputStream);
            }
            else
            {
                response.StatusCode = (int)HttpStatusCode.BadRequest;
                response.ContentType = "text/plain";
                using (var writer = new StreamWriter(response.OutputStream))
                {
                    await writer.WriteAsync("Unsupported file type.");
                }
            }
        }

        private static async Task HandleScreenshotUpload(HttpListenerContext context)
        {
            var request = context.Request;
            var response = context.Response;
            if (!IsLocalOrigin(request.Headers["Origin"]))
            {
                response.StatusCode = (int)HttpStatusCode.Forbidden;
                return;
            }

            AddCorsHeader(context);
            if (request.HttpMethod == "OPTIONS")
            {
                response.AddHeader("Access-Control-Allow-Methods", "POST");
                response.AddHeader("Access-Control-Allow-Headers", "Content-Type");
                response.StatusCode = (int)HttpStatusCode.NoContent;
                return;
            }

            if (request.HttpMethod != "POST")
            {
                response.StatusCode = (int)HttpStatusCode.MethodNotAllowed;
                return;
            }

            if (!string.Equals(request.ContentType, "image/png", StringComparison.OrdinalIgnoreCase)
                || request.ContentLength64 < ScreenshotService.PngHeaderBytes)
            {
                response.StatusCode = (int)HttpStatusCode.BadRequest;
                return;
            }

            if (request.ContentLength64 > ScreenshotService.MaxUploadBytes)
            {
                response.StatusCode = (int)HttpStatusCode.RequestEntityTooLarge;
                return;
            }

            try
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
                double? frameTime = double.TryParse(request.QueryString["frameTime"], CultureInfo.InvariantCulture, out var seconds) ? seconds : null;
                var bookmark = await ScreenshotService.SavePlayerFrameAsync(request.InputStream, request.ContentLength64,
                    request.QueryString["game"], timeout.Token, request.QueryString["sourceVideoId"] ?? request.QueryString["replayId"], frameTime,
                    request.QueryString["livePath"]);
                response.StatusCode = (int)HttpStatusCode.Created;
                response.ContentType = "application/json";
                await JsonSerializer.SerializeAsync(response.OutputStream, bookmark, JsonSerializerOptions.Web);
            }
            catch (Exception ex) when (ex is InvalidDataException or EndOfStreamException)
            {
                response.StatusCode = (int)HttpStatusCode.BadRequest;
            }
        }

        // The player and its MP4 index reader make single byte-range requests,
        // including suffixes when the recording's index is at the end.
        private static bool SetVideoRange(HttpListenerContext context, long length, out long start, out long end)
        {
            var response = context.Response;
            string header = context.Request.Headers["Range"] ?? "";
            if (!TryVideoRange(header, length, out start, out end))
            {
                response.StatusCode = (int)HttpStatusCode.RequestedRangeNotSatisfiable;
                response.AddHeader("Content-Range", $"bytes */{length}");
                return false;
            }
            response.StatusCode = header.Length == 0 ? (int)HttpStatusCode.OK : (int)HttpStatusCode.PartialContent;
            response.ContentType = "video/mp4";
            response.AddHeader("Accept-Ranges", "bytes");
            response.AddHeader("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges");
            if (header.Length > 0) response.AddHeader("Content-Range", $"bytes {start}-{end}/{length}");
            response.ContentLength64 = end - start + 1;
            return true;
        }

        internal static bool TryVideoRange(string header, long length, out long start, out long end)
        {
            static bool Number(ReadOnlySpan<char> digits, out long number) =>
                long.TryParse(digits, NumberStyles.None, CultureInfo.InvariantCulture, out number);

            start = 0;
            end = length - 1;
            if (length <= 0) return false;
            if (header.Length == 0) return true;
            if (!header.StartsWith("bytes=", StringComparison.OrdinalIgnoreCase)) return false;
            var bytes = header.AsSpan(6).Trim();
            int split = bytes.IndexOf('-');
            if (split < 0) return false;
            if (split == 0)
            {
                if (!Number(bytes[1..], out var suffix) || suffix <= 0) return false;
                start = Math.Max(0, length - suffix);
                return true;
            }
            if (!Number(bytes[..split], out start) || start >= length) return false;
            if (split + 1 < bytes.Length)
            {
                if (!Number(bytes[(split + 1)..], out var last) || last < start) return false;
                end = Math.Min(last, end);
            }
            return true;
        }

        private static async Task StreamVideoFile(string fileName, HttpListenerContext context, bool playback)
        {
            using var fs = new FileStream(fileName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1,
                FileOptions.Asynchronous | FileOptions.SequentialScan);
            if (!SetVideoRange(context, fs.Length, out long start, out long end)) return;

            var item = playback ? AppState.Instance.Content.FirstOrDefault(c =>
                c.Type == Content.ContentType.Session && !c.IsImported && c.Duration.TotalHours >= 6 &&
                string.Equals(fileName, TryGetFullPath(c.FilePath), StringComparison.OrdinalIgnoreCase)) : null;
            var clocks = EmbeddedMetadataService.GetPlaybackClocks(fs, item);
            if (clocks.Length > 0) context.Response.AddHeader("Cache-Control", "no-store");
            fs.Position = start;
            byte[] buffer = ArrayPool<byte>.Shared.Rent(StreamBufferSize);
            try
            {
                for (long position = start; position <= end;)
                {
                    int read = await fs.ReadAsync(buffer.AsMemory(0, (int)Math.Min(StreamBufferSize, end - position + 1)));
                    if (read == 0) break;
                    foreach (var clock in clocks) clock.Apply(position, buffer.AsSpan(0, read));
                    await context.Response.OutputStream.WriteAsync(buffer.AsMemory(0, read));
                    position += read;
                }
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(buffer);
            }
        }

        private static async Task StreamLiveVideo(LiveMp4 live, HttpListenerContext context)
        {
            var response = context.Response;
            if (!SetVideoRange(context, live.Length, out long start, out long end)) return;
            // Each open builds a new index with a new length, so nothing may be cached.
            response.AddHeader("Cache-Control", "no-store");

            using var fs = new FileStream(live.SourcePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1);
            byte[] buffer = ArrayPool<byte>.Shared.Rent(StreamBufferSize);
            try
            {
                for (long position = start; position <= end;)
                {
                    int read = live.Read(fs, position, buffer, (int)Math.Min(StreamBufferSize, end - position + 1));
                    if (read == 0) break;
                    await response.OutputStream.WriteAsync(buffer.AsMemory(0, read));
                    position += read;
                }
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(buffer);
            }
        }

        private static async Task StreamJsonFile(string fileName, HttpListenerResponse response)
        {
            var fileInfo = new FileInfo(fileName);

            response.StatusCode = (int)HttpStatusCode.OK;
            response.ContentType = "application/json";
            response.AddHeader("Accept-Ranges", "bytes");
            response.ContentLength64 = fileInfo.Length;

            using (var fs = new FileStream(fileName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 81920, useAsync: true))
            {
                await fs.CopyToAsync(response.OutputStream);
            }
        }

        internal static bool IsLocalOrigin(string? origin)
        {
            return Uri.TryCreate(origin, UriKind.Absolute, out var uri) &&
                (uri.Host == "localhost" || uri.Host == "127.0.0.1");
        }

        private static void AddCorsHeader(HttpListenerContext context)
        {
            string? origin = context.Request.Headers["Origin"];
            if (origin != null && IsLocalOrigin(origin))
                context.Response.AddHeader("Access-Control-Allow-Origin", origin);
        }

        private static string? ValidateUserPath(string userPath)
        {
            if (string.IsNullOrWhiteSpace(userPath) || !Path.IsPathFullyQualified(userPath))
                return null;

            string? canonical = TryGetFullPath(userPath);
            if (canonical == null)
                return null;

            var allowedRoots = new[]
            {
                Settings.Instance.ContentFolder,
                FolderNames.CacheFolder
            };

            foreach (var root in allowedRoots)
            {
                if (string.IsNullOrEmpty(root))
                    continue;

                string rootCanonical;
                try
                {
                    rootCanonical = Path.GetFullPath(root);
                }
                catch
                {
                    continue;
                }

                if (!rootCanonical.EndsWith(Path.DirectorySeparatorChar) &&
                    !rootCanonical.EndsWith(Path.AltDirectorySeparatorChar))
                {
                    rootCanonical += Path.DirectorySeparatorChar;
                }

                if (canonical.StartsWith(rootCanonical, StringComparison.OrdinalIgnoreCase))
                    return canonical;
            }

            // Recordings made before the recording path changed, and imported videos, sit
            // outside both roots but are still in the library. Allow those exact files so they
            // stay playable; matching the whole path rather than a prefix keeps this from
            // exposing the rest of the folder they happen to live in.
            if (IsTrackedContentFile(canonical))
                return canonical;

            return null;
        }

        private static bool IsTrackedContentFile(string canonical)
        {
            return AppState.Instance.Content.Any(c =>
                (!string.IsNullOrEmpty(c.FilePath) &&
                 string.Equals(TryGetFullPath(c.FilePath), canonical, StringComparison.OrdinalIgnoreCase)) ||
                (!string.IsNullOrEmpty(c.Webcam?.FilePath) &&
                 string.Equals(TryGetFullPath(c.Webcam.FilePath), canonical, StringComparison.OrdinalIgnoreCase)));
        }

        private static string? TryGetFullPath(string path)
        {
            try
            {
                return Path.GetFullPath(path);
            }
            catch
            {
                return null;
            }
        }
    }
}
