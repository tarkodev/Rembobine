using System.Text.Json;
using System.Text.Json.Nodes;
using System.Xml.Linq;
using Segra.Backend.Core.Models;
using Segra.Backend.Media;
using Segra.Backend.Shared;
using Serilog;

namespace Segra.Backend.Core;

// Early Windows builds of the fork used Segra's Velopack id and roaming directory.
// The package manifest distinguishes those builds from an installation of upstream Segra.
internal static class LegacyRembobineProfile
{
    internal static JsonObject? Recover(string manifest, string previousProfile, string destinationProfile, string library)
    {
        if (!Directory.Exists(library) || IsLink(library) || !File.Exists(manifest) ||
            (Directory.Exists(destinationProfile) && IsLink(destinationProfile))) return null;
        try
        {
            var package = XDocument.Load(manifest).Root;
            var metadata = package?.Element(package.Name.Namespace + "metadata");
            string? Field(string key) => metadata?.Element(metadata.Name.Namespace + key)?.Value;
            if (Field("id") != "Segra" || Field("title") != "Rembobine" || Field("mainExe") != "Rembobine.exe")
                return null;
        }
        catch (Exception ex) when (ex is System.Xml.XmlException or IOException or UnauthorizedAccessException)
        {
            Log.Warning(ex, "Unrecognized legacy package manifest");
            return null;
        }

        if (!Directory.Exists(previousProfile) || IsLink(previousProfile)) return null;
        string path = Path.Combine(previousProfile, "settings.json");
        var settings = ReadLegacySettings(path) ?? ReadLegacySettings(path + ".bak");
        if (settings == null || !SamePath(library, (string)settings["contentFolder"]!))
            return null;

        string cache = (string?)settings["cacheFolder"] ?? previousProfile;
        if (Path.IsPathFullyQualified(cache) && Directory.Exists(cache) && !IsLink(cache))
        {
            foreach (var type in Enum.GetValues<Content.ContentType>())
                CopyVideoMetadata(cache, destinationProfile, library, type);
            CopyScreenshotMaps(cache, destinationProfile, library);
        }

        settings["contentFolder"] = PathUtils.Normalize(library);
        settings["cacheFolder"] = PathUtils.Normalize(destinationProfile);
        settings["unlimitedStorage"] = true;
        settings["autoDeleteOldContent"] = false;
        return settings;
    }

    private static JsonObject? ReadLegacySettings(string path)
    {
        var settings = ReadObject(path);
        if (settings?["contentFolder"] is not JsonValue folder || !folder.TryGetValue<string>(out string? saved) ||
            !IsAbsolutePath(saved)) return null;
        if (settings["cacheFolder"] != null && (settings["cacheFolder"] is not JsonValue value ||
            !value.TryGetValue<string>(out var cache) || !IsAbsolutePath(cache))) return null;
        return settings;
    }

    private static bool IsAbsolutePath(string path)
    {
        if (!Path.IsPathFullyQualified(path)) return false;
        try { _ = Path.GetFullPath(path); return true; }
        catch (Exception ex) when (ex is ArgumentException or IOException or NotSupportedException) { return false; }
    }

    private static JsonObject? ReadObject(string path)
    {
        try
        {
            if (!File.Exists(path) || IsLink(path)) return null;
            return JsonNode.Parse(File.ReadAllText(path)) as JsonObject;
        }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException)
        {
            Log.Warning(ex, "Skipping unreadable legacy data at {Path}", path);
            return null;
        }
    }

    private static void CopyScreenshotMaps(string cache, string destination, string library)
    {
        string screenshots = Path.Combine(library, FolderNames.Screenshots);
        if (!Directory.Exists(screenshots) || !Inside(library, screenshots)) return;
        string maps = ScreenshotService.MetadataDirectory(screenshots, cache);
        // Earlier fork builds renamed Videos/Segra, but the screenshot index was keyed by the old root.
        string oldLibrary = Path.Combine(Path.GetDirectoryName(library)!, "Segra");
        string oldMaps = ScreenshotService.MetadataDirectory(Path.Combine(oldLibrary, FolderNames.Screenshots), cache);
        foreach (string name in new[] { ".titles.json", ".games.json", ".captures.json" })
        {
            string path = Path.Combine(maps, name);
            string target = Path.Combine(destination, Path.GetRelativePath(cache, path));
            string oldPath = Path.Combine(oldMaps, name);
            if (File.Exists(path))
            {
                CopySidecar(cache, destination, path);
                // Keep both maps so the verified reconciliation can run in the new profile.
                if (name == ".captures.json" && !Path.Exists(oldLibrary))
                    CopySidecar(cache, destination, oldPath);
            }
            else if (!Path.Exists(oldLibrary) && Inside(cache, oldPath) && Inside(destination, target) &&
                ReadObject(oldPath) is JsonObject legacy)
            {
                foreach (string key in legacy.Select(pair => pair.Key).ToList())
                {
                    string file = Path.Combine(screenshots, key);
                    if (Path.IsPathRooted(key) || !Inside(screenshots, file) || !File.Exists(file) ||
                        legacy[key] is JsonObject capture && capture["PendingPath"] != null)
                        legacy.Remove(key);
                }
                if (legacy.Count != 0) WriteOnce(target, legacy.ToJsonString());
            }
        }
    }

    private static void CopyVideoMetadata(string cache, string destination, string library, Content.ContentType type)
    {
        string section = FolderNames.GetMetadataSubfolderName(type);
        string folder = Path.Combine(cache, FolderNames.Metadata, section);
        if (!Directory.Exists(folder) || !Inside(cache, folder)) return;
        foreach (string path in Directory.EnumerateFiles(folder, "*.json"))
        {
            JsonObject? data = ReadObject(path);
            if (data?["FilePath"] is not JsonValue file || !file.TryGetValue<string>(out var video) ||
                !IsAbsolutePath(video) || !File.Exists(video) || !Inside(library, video))
                continue;
            string stem = Path.GetFileNameWithoutExtension(path);
            if (data["Id"] is JsonValue id && (!id.TryGetValue<string>(out var value) || (value.Length != 0 && value != stem)))
                continue;
            if (data["Webcam"] is JsonObject webcam && (webcam["FilePath"] is not JsonValue webcamPath ||
                !webcamPath.TryGetValue<string>(out var camera) || !IsAbsolutePath(camera) || !Inside(library, camera)))
                data.Remove("Webcam");

            string target = Path.Combine(destination, FolderNames.Metadata, section, Path.GetFileName(path));
            if (!Inside(destination, target)) continue;
            WriteOnce(target, data.ToJsonString());
            CopySidecar(cache, destination, Path.Combine(cache, FolderNames.Thumbnails, section, stem + ".jpeg"));
            CopySidecar(cache, destination, Path.Combine(cache, FolderNames.Waveforms, section, stem + ".peaks.json"));
        }
    }

    private static bool SamePath(string first, string second) =>
        string.Equals(Path.TrimEndingDirectorySeparator(Path.GetFullPath(first)),
            Path.TrimEndingDirectorySeparator(Path.GetFullPath(second)), StringComparison.OrdinalIgnoreCase);

    private static bool IsLink(string path) => (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;

    // Check existing ancestors as well as the leaf so a linked game folder cannot escape the library.
    internal static bool Inside(string root, string path)
    {
        string full = Path.GetFullPath(path);
        string prefix = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root)) + Path.DirectorySeparatorChar;
        if (!full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return false;
        for (string? item = full; item != null && item.Length >= prefix.Length; item = Path.GetDirectoryName(item))
            if (Path.Exists(item) && IsLink(item)) return false;
        return true;
    }

    private static void CopySidecar(string cache, string destination, string path)
    {
        if (!File.Exists(path) || !Inside(cache, path)) return;
        string target = Path.Combine(destination, Path.GetRelativePath(cache, path));
        if (File.Exists(target) || !Inside(destination, target)) return;
        Publish(target, temp => File.Copy(path, temp));
    }

    internal static void WriteOnce(string path, string json)
    {
        if (!File.Exists(path))
            Publish(path, temp => File.WriteAllText(temp, json));
    }

    private static void Publish(string target, Action<string> write)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        string temp = target + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            write(temp);
            File.Move(temp, target);
        }
        finally { File.Delete(temp); }
    }
}
