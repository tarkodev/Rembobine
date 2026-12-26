using Segra.Backend.Core.Models;
using Segra.Backend.Shared;
using Serilog;
using System.Text.Json;

namespace Segra.Backend.Media;

// Reserve one private sibling per operation. Temporary names are never .mp4 files,
// so the library watcher can't discover an incomplete video. FFmpeg must use -f mp4.
internal sealed class PendingVideo : IDisposable
{
    internal string TemporaryPath { get; }
    private bool published;

    internal PendingVideo(string destination)
    {
        TemporaryPath = PathUtils.Combine(Path.GetDirectoryName(destination)!, $".rembobine-{Guid.NewGuid():N}.partial");
        using var reserved = File.Open(TemporaryPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
    }

    internal void Publish(string destination)
    {
        File.Move(TemporaryPath, destination);
        published = true;
    }

    internal string PublishUnique(string requested)
    {
        string actual = PublishUnique(TemporaryPath, requested);
        published = true;
        return actual;
    }

    // Only the completed file claims a public name. Never truncate an empty
    // placeholder that may have been replaced between allocation and encoding.
    internal static string PublishUnique(string staged, string requested)
    {
        var folder = Path.GetDirectoryName(requested)!;
        var stem = Path.GetFileNameWithoutExtension(requested);
        var extension = Path.GetExtension(requested);
        for (int i = 0; ; ++i)
        {
            string target = i == 0 ? requested : PathUtils.Combine(folder, $"{stem}_{i}{extension}");
            if (Path.Exists(target)) continue;
            try
            {
                File.Move(staged, target);
                return target;
            }
            catch (IOException) when (File.Exists(staged) && Path.Exists(target)) { }
        }
    }

    public void Dispose()
    {
        if (published) return;
        try { File.Delete(TemporaryPath); }
        catch (Exception ex) { Log.Warning(ex, "Unable to remove temporary file {Path}", TemporaryPath); }
    }

    internal static async Task<int> AudioTracks(string path) =>
        (await Mp4BoxReader.ReadAudioTrackNamesAsync(path, includeSingle: true))?.Count
            ?? throw new InvalidDataException("Unable to read the audio track layout.");

    internal static async Task<TimeSpan> Validate(string path, TimeSpan? expected = null, int? audioTracks = null,
        double tolerance = 0.25, double? extra = null, bool decode = true, CancellationToken token = default)
    {
        if (!File.Exists(path) || LibraryVideoIndex.ReadIdentity(path) == null || EmbeddedMetadataService.IsUnfinishedFragmented(path))
            throw new InvalidDataException("A video file is incomplete or has an invalid MP4 index.");
        var info = await Mp4BoxReader.ReadVideoInfoAsync(path);
        if (info == null || info.Duration <= TimeSpan.Zero)
            throw new InvalidDataException("The video has no valid duration.");
        if (expected is { } length && ((info.Duration - length).TotalSeconds < -tolerance ||
            (info.Duration - length).TotalSeconds > (extra ?? tolerance)))
            throw new InvalidDataException($"Expected {length} of video, found {info.Duration}.");
        if (audioTracks is { } count && await AudioTracks(path) != count)
            throw new InvalidDataException("The number of audio tracks changed.");
        // Stream copy can exit successfully with a partial last packet. Verify the
        // actual frames and audio before retiring a source or accepting a repair.
        if (decode)
            await FFmpegService.RunSimple(["-nostdin", "-v", "error", "-xerror", "-abort_on", "empty_output_stream",
                "-threads", "2", "-i", path, "-map", "0:v:0", "-map", "0:a?", "-f", "null", "-"], cancellationToken: token);
        return info.Duration;
    }

    internal static async Task<Content> ReadPublished(string path, Content.ContentType type, string? id)
    {
        if (string.IsNullOrEmpty(id)) throw new IOException("Could not save library details.");
        string sidecar = FolderNames.GetMetadataFilePath(type, id);
        var item = JsonSerializer.Deserialize<Content>(await File.ReadAllTextAsync(sidecar));
        if (item == null || item.Id != id || item.Type != type || !VideoAccess.Same(item.FilePath, path)
            || item.Duration <= TimeSpan.Zero || item.LibraryFileIdentity == null ||
            item.LibraryFileIdentity != LibraryVideoIndex.ReadIdentity(path))
            throw new IOException("Could not verify the video and its library details.");
        return item;
    }
}
