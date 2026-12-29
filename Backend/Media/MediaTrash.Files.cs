using System.Security.Cryptography;
using System.Text.Json;
using Segra.Backend.App;
using Segra.Backend.Core.Models;
using Segra.Backend.Shared;
using Serilog;

namespace Segra.Backend.Media;

// One instance per command, shared by every file in that selection. Collect
// only committed moves, including those from a partially successful batch.
internal sealed class ManualDeletion(ManualDeleteMode mode, int days) : IAsyncDisposable
{
    private readonly string folder = Settings.Instance.ContentFolder;
    private readonly List<Guid> moved = [];
    private string? name;
    internal ManualDeleteMode Mode { get; } = mode;
    internal int Days { get; } = days;
    internal static ManualDeletion Current => new(Settings.Instance.ManualDeleteMode, Settings.Instance.TrashRetentionDays);
    internal VideoDeletionRetry? Retry { get; init; }
    internal string? LockedId { get; set; }
    internal bool IsPermanent => Mode == ManualDeleteMode.Permanent;
    internal bool IsCurrent => Mode == Settings.Instance.ManualDeleteMode && Days == Settings.Instance.TrashRetentionDays
        && folder == Settings.Instance.ContentFolder && (Retry == null || Retry.Active);

    internal void Moved(Guid id, string fileName)
    {
        moved.Add(id);
        name = fileName;
    }

    // Notify only after the catalog locks have been released, even if a
    // refresh or the next file failed. Never infer the selection from dates.
    public async ValueTask DisposeAsync()
    {
        if (moved.Count == 0) return;
        await MessageService.SendFrontendMessage("TrashMoved", new { folder, ids = moved, name = moved.Count == 1 ? name : null });
        moved.Clear();
    }

    // A settings change and a Delete click can cross on the websocket. Never
    // silently upgrade a request to a more destructive operation.
    internal static ManualDeletion Read(JsonElement message)
    {
        var current = Current;
        if (message.TryGetProperty("DeleteMode", out var mode) && mode.GetString() != current.Mode.ToString() ||
            message.TryGetProperty("TrashDays", out var days) && days.GetInt32() != current.Days)
            return new((ManualDeleteMode)(-1), 0);
        return current;
    }
}

internal static partial class MediaTrash
{
    internal const string DirectoryName = ".rembobine-trash";
    private const string Primary = "media.bin", Camera = "camera.bin";
    private static readonly object Gate = new();

    // A video has two checks. The library id matches the encoded mdat and
    // the stamp also catches later modifications to the container.
    private sealed record FilePart(string Relative, VideoFile.Stamp Stamp, string Identity, bool Photo)
    {
        internal bool Matches(FileStream file)
        {
            if (VideoFile.Sample(file) != Stamp) return false;
            file.Position = 0;
            return Photo ? Convert.ToHexString(SHA256.HashData(file)) == Identity :
                EmbeddedMetadataService.ReadLibraryFileIdentity(file) == Identity;
        }

        internal static FilePart Describe(string root, string source, string identity, bool photo = false)
        {
            string relative = Path.GetRelativePath(root, source);
            if (string.IsNullOrEmpty(identity) || !VideoAccess.Same(Resolve(root, relative), source))
                throw new IOException("Cannot identify the selected file.");
            using var file = File.OpenRead(source);
            var part = new FilePart(relative, VideoFile.Sample(file), identity, photo);
            if (!part.Matches(file)) throw new IOException("The selected file has changed.");
            return part;
        }
    }

    private sealed record Receipt(Guid Id, DateTime DeletedUtc, DateTime? ExpiresUtc, FilePart Media,
        FilePart? Webcam, Content? Video, ScreenshotService.TrashMetadata? Image, byte[]? Poster = null)
    {
        internal IEnumerable<(FilePart File, string Slot)> Parts()
        {
            if (Webcam != null) yield return (Webcam, Camera);
            yield return (Media, Primary);
        }
    }

    private sealed record Entry(string Folder, string Manifest, Receipt Data, bool Ready);

    private static string Library
    {
        get
        {
            string value = Settings.Instance.ContentFolder;
            if (!Path.IsPathFullyQualified(value) || !Directory.Exists(value)) throw new DirectoryNotFoundException();
            return Path.GetFullPath(value);
        }
    }

    private static bool ValidName(string name) =>
        !string.IsNullOrWhiteSpace(name) && name != "." && name != ".." && name.TrimEnd('.', ' ') == name &&
        name.IndexOfAny(Path.GetInvalidFileNameChars()) < 0 && !name.Contains(':') && !name.Contains('\\') && !name.Contains('/');

    private static void NoLink(string path)
    {
        // LinkTarget also detects a dangling symlink for which Exists is false.
        if (new FileInfo(path).LinkTarget != null || (Path.Exists(path) && File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint)))
            throw new IOException("A trash or media path contains a link.");
    }

    private static string Resolve(string root, string relative, bool createParents = false)
    {
        if (Path.IsPathRooted(relative)) throw new IOException("Invalid media path.");
        NoLink(root);
        string current = root;
        string[] parts = relative.Split(['/', '\\']);
        for (int i = 0; i < parts.Length; i++)
        {
            if (!ValidName(parts[i])) throw new IOException("Invalid file name.");
            current = Path.Combine(current, parts[i]);
            NoLink(current);
            if (createParents && i < parts.Length - 1)
            {
                Directory.CreateDirectory(current);
                NoLink(current);
            }
        }
        return current;
    }

    private static string TrashFolder(string root, bool create = false)
    {
        string path = Resolve(root, DirectoryName);
        if (create && !Directory.Exists(path))
        {
            Directory.CreateDirectory(path);
            NoLink(path);
            if (OperatingSystem.IsWindows()) File.SetAttributes(path, File.GetAttributes(path) | FileAttributes.Hidden);
        }
        return path;
    }

    private static void Validate(string root, Receipt data)
    {
        var media = data.Media;
        string destination = Resolve(root, media.Relative);
        string section = media.Relative.Split(['/', '\\'])[0];
        if (data.Id == Guid.Empty || data.DeletedUtc.Kind != DateTimeKind.Utc ||
            (data.ExpiresUtc is { } expiry && (expiry.Kind != DateTimeKind.Utc || expiry < data.DeletedUtc.AddDays(1))) ||
            data.Parts().Any(p => p.File.Stamp.Length < 0 || p.File.Identity.Length != 64))
            throw new IOException("Invalid trash receipt.");

        if (data.Video is not { } video)
        {
            if (data.Image == null || !media.Photo || data.Webcam != null ||
                !VideoAccess.Paths.Equals(section, FolderNames.Screenshots) || ScreenshotService.GetScreenshotContentType(destination) == null)
                throw new IOException("Invalid screenshot receipt.");
            return;
        }

        if (data.Image != null || media.Photo || !ValidName(video.Id) || video.LibraryFileIdentity != media.Identity ||
            !Path.GetExtension(destination).Equals(".mp4", StringComparison.OrdinalIgnoreCase) ||
            !(VideoAccess.Paths.Equals(section, FolderNames.GetVideoFolderName(video.Type)) ||
              VideoAccess.Paths.Equals(section, FolderNames.GetLegacyVideoFolderName(video.Type))))
            throw new IOException("Invalid video receipt.");
        video.FilePath = destination;
        if (data.Webcam is { } camera)
        {
            if (camera.Photo || video.Webcam?.LibraryFileIdentity != camera.Identity ||
                !VideoAccess.Paths.Equals(camera.Relative.Split(['/', '\\'])[0], FolderNames.Webcam) ||
                !Path.GetExtension(camera.Relative).Equals(".mp4", StringComparison.OrdinalIgnoreCase))
                throw new IOException("Invalid webcam receipt.");
            video.Webcam.FilePath = Resolve(root, camera.Relative);
        }
        else if (video.Webcam is { } shared && !VideoFile.IsInFolder(shared.FilePath, FolderNames.Webcam))
        {
            // Never introduce an arbitrary external path from a receipt.
            video.Webcam = null;
        }
    }

    private static Entry ReadEntry(string root, Guid id)
    {
        string folder = Resolve(TrashFolder(root), id.ToString("N"));
        var file = Directory.EnumerateFiles(folder, "*.json").Single();
        NoLink(file);
        using var stream = File.OpenRead(file);
        if (stream.Length is 0 or > 32 * 1024 * 1024) throw new InvalidDataException("Invalid trash receipt size.");
        string hash = Convert.ToHexString(SHA256.HashData(stream));
        string name = Path.GetFileName(file);
        bool ready = name == "ready-" + hash + ".json";
        if (!ready && name != "pending-" + hash + ".json") throw new InvalidDataException("Trash receipt changed.");
        stream.Position = 0;
        var data = JsonSerializer.Deserialize<Receipt>(stream);
        if (data == null || data.Id != id) throw new InvalidDataException("Trash entry id changed.");
        Validate(root, data);
        foreach (var (_, slot) in data.Parts()) NoLink(Path.Combine(folder, slot));
        return new Entry(folder, file, data, ready);
    }

    internal static void StoreVideo(Content video, bool ownWebcam, ManualDeletion policy)
    {
        string root = Library;
        var media = FilePart.Describe(root, video.FilePath, video.LibraryFileIdentity!);
        FilePart? webcam = ownWebcam && video.Webcam is { LibraryFileIdentity: { Length: > 0 } identity } camera
            ? FilePart.Describe(root, camera.FilePath, identity) : null;
        if (policy.Retry is { } retry && (media.Stamp != retry.Stamp?.Contents || (webcam != null && webcam.Stamp != retry.CameraStamp?.Contents)))
            throw new IOException("The video changed while waiting for removal.");
        Store(root, media, webcam, video, null, policy);
    }

    internal static void StoreScreenshot(string path, string digest, ScreenshotService.TrashMetadata image, ManualDeletion policy)
    {
        string root = Library;
        Store(root, FilePart.Describe(root, path, digest, true), null, null, image, policy);
    }

    private static void Store(string root, FilePart media, FilePart? webcam, Content? video,
        ScreenshotService.TrashMetadata? image, ManualDeletion policy)
    {
        lock (Gate)
        {
            if (!policy.IsCurrent || policy.Mode is not (ManualDeleteMode.Rembobine or ManualDeleteMode.Windows)
                || policy.Days is < 0 or > 3650 || !VideoAccess.Same(root, Library))
                throw new IOException("The library or removal setting changed. Please retry.");

            DateTime now = DateTime.UtcNow;
            var data = new Receipt(Guid.NewGuid(), now,
                policy.Mode == ManualDeleteMode.Rembobine && policy.Days > 0 ? now.AddDays(policy.Days) : null,
                media, webcam, video, image);
            Validate(root, data);
            // Keep the existing, small JPEG with the receipt. Browsing Trash never opens a
            // recording or starts a decoder, and restores and purges leave no preview behind.
            if (policy.Mode == ManualDeleteMode.Rembobine && video != null)
                data = data with { Poster = ReadPoster(video) };
            byte[] json = JsonSerializer.SerializeToUtf8Bytes(data);
            if (json.Length > 32 * 1024 * 1024 && data.Poster != null)
                json = JsonSerializer.SerializeToUtf8Bytes(data with { Poster = null });
            if (json.Length > 32 * 1024 * 1024) throw new IOException("Trash receipt is too large.");
            string suffix = Convert.ToHexString(SHA256.HashData(json)) + ".json";
            string folder = Resolve(TrashFolder(root, true), data.Id.ToString("N"));
            Directory.CreateDirectory(folder);
            NoLink(folder);
            string manifest = Path.Combine(folder, "pending-" + suffix);
            try
            {
                // Commit a durable recovery record before the first move. Pending
                // records are restorable but can never be automatically purged.
                using (var stream = new FileStream(manifest, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    stream.Write(json);
                    stream.Flush(true);
                }
                foreach (var (part, slot) in data.Parts())
                {
                    var original = Resolve(root, part.Relative);
                    var expected = slot == Primary ? policy.Retry?.Stamp : policy.Retry?.CameraStamp;
                    VideoFile.MoveChecked(original, Path.Combine(folder, slot), file =>
                        policy.IsCurrent && (expected == null || expected.SameFile(file)) && part.Matches(file));
                }
                if (policy.Mode == ManualDeleteMode.Rembobine)
                {
                    File.Move(manifest, Path.Combine(folder, "ready-" + suffix));
                    policy.Moved(data.Id, Path.GetFileName(media.Relative));
                    return;
                }

                // Keep one verified name on this volume until Windows confirms
                // that every original has a recoverable Recycle Bin item.
                foreach (var (part, slot) in data.Parts())
                {
                    string original = Resolve(root, part.Relative);
                    WindowsRecycleBin.Move(Path.Combine(folder, slot), original, part.Matches);
                }
            }
            catch
            {
                foreach (var (part, slot) in data.Parts().Reverse())
                {
                    string backup = Path.Combine(folder, slot);
                    if (!File.Exists(backup)) continue;
                    try
                    {
                        string original = Resolve(root, part.Relative);
                        if (!Path.Exists(original)) VideoFile.MoveChecked(backup, original, part.Matches);
                        else if (policy.Mode == ManualDeleteMode.Windows && Verified(original, part))
                            VideoFile.RemoveChecked(backup, part.Matches);
                    }
                    catch (Exception ex) { Log.Error(ex, "Unable to undo move. Kept at {Backup}", backup); }
                }
                CleanFolder(folder, manifest);
                throw;
            }

            // Releasing a guard is cleanup, not another user operation. If
            // that fails the item remains recoverable in the app as well.
            foreach (var (part, slot) in data.Parts())
            {
                try { VideoFile.RemoveChecked(Path.Combine(folder, slot), part.Matches); }
                catch (Exception ex) { Log.Warning(ex, "Retained recovery copy for {Id}", data.Id); }
            }
            CleanFolder(folder, manifest);
        }
    }

    private static bool Verified(string path, FilePart part)
    {
        NoLink(path);
        using var file = File.OpenRead(path);
        return part.Matches(file);
    }

    private static void CleanFolder(string folder, string manifest)
    {
        try
        {
            NoLink(folder);
            if (Directory.EnumerateFileSystemEntries(folder).Any(path => path != manifest)) return;
            NoLink(manifest);
            File.Delete(manifest);
            Directory.Delete(folder);
        }
        catch (Exception ex) { Log.Warning(ex, "Could not remove empty trash folder {Path}", folder); }
    }
}
