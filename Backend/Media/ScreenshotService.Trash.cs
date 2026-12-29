namespace Segra.Backend.Media;

internal static partial class ScreenshotService
{
    internal sealed record TrashMetadata(string Title, string? Game, Capture? Index, string? SavedTitle, string? LegacyGame, bool IsImported = false);

    internal static void WithLibraryLock(Action action)
    {
        lock (_libraryLock) action();
    }

    // The catalog stays locked through the file move and maps. If a map could
    // not be written, the caller returns the image to Trash for a later retry.
    internal static void RestoreTrashMetadata(string path, TrashMetadata data, string digest)
    {
        string directory = Path.GetFullPath(DirectoryPath);
        string key = FileKey(directory, path);
        var captures = ReadMap<Capture>(directory, CapturesFileName);
        var titles = ReadMap<string>(directory, TitlesFileName);
        var games = ReadMap<string>(directory, GamesFileName);
        if (captures.TryGetValue(key, out var existing) && existing != data.Index ||
            titles.TryGetValue(key, out var title) && title != data.SavedTitle)
            throw new IOException("This screenshot already has another index entry.");

        if (data.Index is { } index)
        {
            if (index.PendingPath != null || index.Digest != null && !string.Equals(index.Digest, digest, StringComparison.Ordinal))
                throw new IOException("The screenshot index has changed.");
            captures[key] = index;
            WriteMap(directory, CapturesFileName, captures);
            if (index.MediaId != null && data.LegacyGame != null && games.TryAdd(index.MediaId, data.LegacyGame))
                WriteMap(directory, GamesFileName, games);
        }
        if (data.SavedTitle != null)
        {
            titles[key] = data.SavedTitle;
            WriteMap(directory, TitlesFileName, titles);
        }
    }
}
