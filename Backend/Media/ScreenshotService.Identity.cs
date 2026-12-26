using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using Segra.Backend.Core;
using Segra.Backend.Core.Models;
using Segra.Backend.Shared;
using Serilog;

namespace Segra.Backend.Media;

internal static partial class ScreenshotService
{
    // Keep only the hashes belonging to the current gallery. In particular, do not
    // read every PNG again on each video index update or on every new screenshot.
    private static readonly ConcurrentDictionary<string, byte> _changedImages =
        new(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);

    internal static void InvalidateImage(string path)
    {
        if (ImageType(path) != null) _changedImages[Path.GetFullPath(path)] = 0;
    }

    private static string Digest(string path)
    {
        using var stream = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        return Convert.ToHexString(SHA256.HashData(stream));
    }

    private static string? ReadDigest(FileInfo file, Screenshot? previous)
    {
        try
        {
            if (!_changedImages.TryRemove(file.FullName, out _) && previous?.Digest != null &&
                previous.FileSizeBytes == file.Length && previous.CreatedAt == file.LastWriteTimeUtc &&
                previous.CreatedUtc == file.CreationTimeUtc) return previous.Digest;
            return Digest(file.FullName);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Log.Debug(ex, "Screenshot unavailable at {Path}", file.FullName);
            return null;
        }
    }

    private static Screenshot RequireCurrent(string path, Guid? selection)
    {
        if (selection == null || AppState.Instance.Screenshots.FirstOrDefault(image =>
            image.SelectionId == selection && string.Equals(image.FilePath, path, PathComparison)) is not { Digest: not null } current)
            throw new IOException("The screenshot selection has changed.");
        return current;
    }

    internal static async Task<bool> IsCurrentAsync(FileStream file, string path, Guid selection)
    {
        try
        {
            string? expected = RequireCurrent(path, selection).Digest;
            string actual = Convert.ToHexString(await SHA256.HashDataAsync(file));
            file.Position = 0;
            return actual == expected;
        }
        catch (IOException) { return false; }
    }

    private static void VerifyCapture(Capture? capture, Screenshot current)
    {
        if (capture?.PendingPath != null || (capture?.Digest != null && capture.Digest != current.Digest) ||
            (capture?.MediaId != null && capture.MediaId != current.MediaId))
            throw new IOException("The screenshot metadata changed. Refresh the gallery.");
    }

    // Only image keys are ever interpreted as paths. Missing identities are kept in
    // the same atomic JSON transaction without reserving the old name indefinitely.
    private static string DetachedKey() => $".unlinked/{Guid.NewGuid():N}";

    private static HashSet<string> ReconcileCaptures(string root, FileInfo[] files, Dictionary<string, string?> digests,
        Dictionary<string, Capture> captures)
    {
        // Missing network volumes and inaccessible folders must not detach the whole map.
        if (files.Length == 0) return [];
        var comparison = StringComparer.FromComparison(PathComparison);
        var conflicts = new HashSet<string>(comparison);
        bool changed = false;
        foreach (var (key, entry) in captures.ToArray())
        {
            if (entry.PendingPath != null || entry.MediaId == null || ImageType(key) == null) continue;
            bool exists = digests.TryGetValue(key, out string? digest);
            if (exists && digest == null) continue; // An open writer is not evidence that the file moved.
            if (!exists && (Path.IsPathRooted(key) || GetScreenshotContentType(Path.Combine(root, key), root) == null ||
                FileExistsForRecovery(Path.Combine(root, key)))) continue;
            if (exists && entry.Digest == null)
            {
                captures[key] = entry with { Digest = digest };
                changed = true;
            }
            else if (!exists || entry.Digest != digest)
            {
                captures.Remove(key);
                captures.Add(DetachedKey(), entry with { OriginalKey = key });
                changed = true;
            }
        }

        // Do not guess in the presence of equivalent images or multiple displaced
        // identities. A subsequent refresh can resolve a genuinely unique match.
        var candidates = files.Where(file => !string.Equals(file.DirectoryName,
            Path.Combine(root, ImportedFolderName), PathComparison))
            .Select(file => FileKey(root, file.FullName))
            .Where(key => !captures.ContainsKey(key) && digests[key] != null)
            .ToLookup(key => digests[key]!);
        var detached = captures.Where(p => p.Value.OriginalKey != null && p.Value.Digest != null)
            .GroupBy(p => p.Value.Digest!).ToArray();
        foreach (var group in detached)
        {
            var matches = candidates[group.Key].ToArray();
            if (group.Count() > 1)
            {
                // A directory may temporarily disappear. Distinct original paths and
                // exact bytes can settle that case even when several frames are equal.
                foreach (var (oldKey, item) in group)
                {
                    if (item.OriginalKey == null || !matches.Contains(item.OriginalKey, comparison) ||
                        captures.ContainsKey(item.OriginalKey)) continue;
                    captures.Add(item.OriginalKey, item with { OriginalKey = null });
                    captures.Remove(oldKey);
                    changed = true;
                }
                conflicts.UnionWith(matches.Where(key => !captures.ContainsKey(key)));
                continue;
            }
            if (matches.Length != 1)
            {
                conflicts.UnionWith(matches);
                continue;
            }
            var (previous, entry) = group.First();
            string target = matches[0];
            if (Digest(Path.Combine(root, target)) != entry.Digest) continue;
            captures.Remove(previous);
            captures.Add(target, entry with
            {
                OriginalKey = null,
                Named = entry.Named || !string.Equals(Path.GetFileName(target), Path.GetFileName(entry.OriginalKey), PathComparison),
                KeepLocationForMode = Settings.Instance.GameSubfolders
            });
            changed = true;
        }

        if (changed) WriteMap(root, CapturesFileName, captures);
        return conflicts;
    }

    // The fork originally renamed the default video root, leaving a second
    // screenshot map keyed by the original path. Never import from a live sibling.
    private static void RestorePreviousCaptures(string root, FileInfo[] files,
        Dictionary<string, string?> digests, Dictionary<string, Capture> current)
    {
        var library = Directory.GetParent(root);
        if (library?.Parent == null || !string.Equals(library.Name, "Rembobine", PathComparison) ||
            library.LinkTarget != null) return;
        string previous = Path.Combine(library.Parent.FullName, "Segra");
        string cache = FolderNames.CacheFolder;
        string oldMap = Path.Combine(MetadataDirectory(Path.Combine(previous, FolderNames.Screenshots), cache), CapturesFileName);
        string directory = MetadataDirectory(root);
        string marker = Path.Combine(directory, ".previous-library-checked");
        if (File.Exists(marker) || !File.Exists(oldMap) || Path.Exists(previous) ||
            new DirectoryInfo(previous).LinkTarget != null || !LegacyRembobineProfile.Inside(cache, oldMap) ||
            !LegacyRembobineProfile.Inside(cache, directory)) return;

        var old = ReadMapFile<Capture>(oldMap);
        var ids = current.Values.Select(x => x.MediaId).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var duplicates = old.Values.GroupBy(x => x.MediaId, StringComparer.OrdinalIgnoreCase)
            .Where(g => g.Count() > 1).Select(g => g.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var additions = new Dictionary<string, Capture>(StringComparer.FromComparison(PathComparison));
        foreach (var file in files)
        {
            string key = FileKey(root, file.FullName);
            if (!old.TryGetValue(key, out var item) || current.ContainsKey(key) || string.IsNullOrEmpty(item.MediaId) ||
                ids.Contains(item.MediaId) || duplicates.Contains(item.MediaId) || item.PendingPath != null ||
                item.OriginalKey != null || ImageType(key) != "image/png" || digests[key] is not { } digest ||
                string.Equals(file.DirectoryName, Path.Combine(root, ImportedFolderName), PathComparison)) continue;

            if (item.Digest != null)
            {
                if (item.Digest != digest) continue;
            }
            else
            {
                // Older indices did not store hashes. Require the native timestamp
                // and the on-disk capture time to agree. User-named items need review.
                string? stem = ReplayStem(file.Name);
                if (item.Named || stem == null || !DateTime.TryParseExact(stem, CaptureDateFormat,
                    CultureInfo.InvariantCulture, DateTimeStyles.None, out DateTime taken) ||
                    Math.Abs((file.LastWriteTime - taken).TotalSeconds) >= 3) continue;
                using var png = File.OpenRead(file.FullName);
                byte[] header = new byte[_pngHeader.Length];
                if (png.ReadAtLeast(header, header.Length, throwOnEndOfStream: false) != header.Length ||
                    !header.AsSpan().SequenceEqual(_pngHeader)) continue;
            }
            additions.Add(key, item with { Digest = digest, KeepLocationForMode = Settings.Instance.GameSubfolders });
        }
        if (additions.Count == 0) return;
        Directory.CreateDirectory(directory);
        string active = Path.Combine(directory, CapturesFileName);
        string backup = Path.Combine(directory, ".captures.before-merge.json");
        if (File.Exists(active) && !File.Exists(backup)) File.Copy(active, backup);
        foreach (var (key, item) in additions) current.Add(key, item);
        WriteMap(root, CapturesFileName, current);
        LegacyRembobineProfile.WriteOnce(marker, JsonSerializer.Serialize(new { Restored = additions.Count }));
        Log.Information("Restored {Count} matching screenshot identities from the previous library", additions.Count);
    }
}
