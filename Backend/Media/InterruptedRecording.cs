using Segra.Backend.Core.Models;
using Segra.Backend.Shared;
using Serilog;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Segra.Backend.Media;

// An error does not always leave a fragmented MP4. Keep a separate receipt so a
// legible but unverified file cannot be silently adopted or removed by retention.
internal static class InterruptedRecording
{
    // Never put local camera paths in shareable MP4 metadata. A receipt can bind
    // them to this recording only when both on-disk samples still match.
    internal sealed record Camera(WebcamLayer Layer, VideoFile.Stamp? Stamp, bool Synchronized);
    internal sealed record Receipt(VideoFile.Stamp? Stamp, EmbeddedMetadata Details, string Reason,
        Camera? Webcam = null, DateTime? ReplayEndedAt = null);

    private static string ReceiptPath(string path)
    {
        string key = VideoAccess.Key(path);
        if (OperatingSystem.IsWindows()) key = key.ToUpperInvariant();
        string name = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key)));
        return Path.Combine(FolderNames.CacheFolder, "interrupted", name + ".json");
    }

    internal static bool IsPending(string path)
    {
        string file = ReceiptPath(path);
        if (!File.Exists(file)) return false;
        try
        {
            var stamp = JsonSerializer.Deserialize<Receipt>(File.ReadAllText(file))?.Stamp;
            return stamp == null || VideoFile.Inspect(path) is not { } current || stamp == current;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            Log.Warning(ex, "Unable to verify interruption details for {Path}", path);
            return true;
        }
    }

    internal static Receipt? Read(string path, VideoFile.Stamp stamp)
    {
        try
        {
            string file = ReceiptPath(path);
            if (!File.Exists(file)) return null;
            var receipt = JsonSerializer.Deserialize<Receipt>(File.ReadAllText(file));
            return receipt?.Stamp == stamp ? receipt : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            Log.Warning(ex, "Could not read the interrupted recording details");
            return null;
        }
    }

    internal static void Keep(Recording recording, string reason)
    {
        var (path, start) = recording.CurrentFile;
        if (string.IsNullOrEmpty(path)) return;
        KeepSession(recording, path, start, null, null, reason);
    }

    internal static void KeepSession(Recording recording, string path, TimeSpan start, TimeSpan? end,
        WebcamLayer? synchronizedCamera, string reason)
    {
        Write(path, reason, () => new EmbeddedMetadata
        {
            Game = recording.Game,
            GameExePath = recording.ExePath,
            RecordingStartedAt = recording.StartTime.ToUniversalTime() + start,
            AudioTrackNames = recording.AudioTrackNames,
            AudioTrackTypes = recording.AudioTrackTypes,
            Bookmarks = recording.GetBookmarks().Where(b => b.Time >= start && (!end.HasValue || b.Time < end))
                .Select(b => b.AtTime(b.Time - start)).ToList(),
            Matches = recording.GetMatches().Where(m => m.EndTime > start && (!end.HasValue || m.StartTime < end))
                .Select(m => m.Shifted(-start)).ToList()
        }, synchronizedCamera ?? recording.Webcam, synchronizedCamera != null);
    }

    internal static void KeepReplay(Recording recording, string path, DateTime endedAt,
        WebcamLayer? synchronizedCamera, string? cameraPath)
    {
        // A replay's camera is a distinct file. Never fall back to the full session's layer.
        var camera = synchronizedCamera ?? (string.IsNullOrEmpty(cameraPath) ? null : new WebcamLayer { FilePath = cameraPath });
        Write(path, "Could not verify replay details.", () => new EmbeddedMetadata
        {
            Game = recording.Game,
            GameExePath = recording.ExePath,
            CreatedAt = endedAt,
            AudioTrackNames = recording.AudioTrackNames,
            AudioTrackTypes = recording.AudioTrackTypes,
        }, camera, synchronizedCamera != null, endedAt);
    }

    private static void Write(string path, string reason, Func<EmbeddedMetadata> details,
        WebcamLayer? layer, bool synchronized, DateTime? endedAt = null)
    {
        Log.Warning("Keeping unverified recording {Path} for recovery. {Reason}", path, reason);
        try
        {
            Camera? camera = null;
            if (layer != null && !string.IsNullOrWhiteSpace(layer.FilePath) && VideoFile.IsInFolder(layer.FilePath, FolderNames.Webcam))
                camera = new(layer, VideoFile.Inspect(layer.FilePath), synchronized && !layer.Failed);
            var receipt = new Receipt(VideoFile.Inspect(path), details(), reason, camera, endedAt);
            string file = ReceiptPath(path);
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            string temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
            using (var stream = File.Open(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                JsonSerializer.Serialize(stream, receipt);
                stream.Flush(flushToDisk: true);
            }
            File.Move(temp, file, overwrite: true);
        }
        catch (Exception ex) { Log.Error(ex, "Could not persist the recovery details for {Path}", path); }
    }
}
