using Segra.Backend.Core.Models;
using Segra.Backend.Shared;
using Serilog;

namespace Segra.Backend.Media;

internal static partial class MediaTrash
{
    private const int MaxPoster = 128 * 1024;
    private const int MaxPhoto = 16 * 1024 * 1024;
    internal sealed record Preview(string ContentType, byte[] Bytes);

    private static bool HasPreview(Receipt data) => data.Image != null
        ? data.Media.Stamp.Length is > 0 and <= MaxPhoto
        : data.Poster is { Length: > 0 and <= MaxPoster };

    private static byte[]? ReadPoster(Content video)
    {
        try
        {
            string path = FolderNames.GetThumbnailFilePath(video.Type, video.Id);
            if (!File.Exists(path)) return null;
            NoLink(path);
            using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            if (file.Length is < 4 or > MaxPoster) return null;
            byte[] jpeg = new byte[(int)file.Length];
            file.ReadExactly(jpeg);
            return jpeg is [0xff, 0xd8, 0xff, ..] ? jpeg : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Log.Debug(ex, "No cached preview for {Id}", video.Id);
            return null;
        }
    }

    // Only the receipt ID crosses the API. Release the file before writing to the client
    // so even a very slow reader can't hold up a restore or a permanent deletion.
    internal static Preview? ReadPreview(Guid id)
    {
        try
        {
            string root = Library;
            var entry = ReadEntry(root, id);
            var data = entry.Data;
            if (!HasPreview(data) || !Complete(entry) || !VideoAccess.Same(root, Library)) return null;
            if (data.Video != null) return new Preview("image/jpeg", data.Poster!);
            var type = ScreenshotService.ImageType(data.Media.Relative);
            if (type == null) return null;
            using var file = new FileStream(Path.Combine(entry.Folder, Primary), FileMode.Open,
                FileAccess.Read, FileShare.Read | FileShare.Delete);
            if (!data.Media.Matches(file)) return null;
            file.Position = 0;
            byte[] bytes = new byte[(int)data.Media.Stamp.Length];
            file.ReadExactly(bytes);
            return new Preview(type, bytes);
        }
        catch (Exception ex) when (ex is IOException or InvalidDataException or UnauthorizedAccessException or
            InvalidOperationException or System.Text.Json.JsonException)
        {
            // The entry can disappear between a list response and a lazy image request.
            return null;
        }
    }
}
