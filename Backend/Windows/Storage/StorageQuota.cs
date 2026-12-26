using Segra.Backend.App;
using Segra.Backend.Core.Models;
using Segra.Backend.Media;
using Serilog;

namespace Segra.Backend.Windows.Storage;

// Snapshot the entire policy, including the library. Revalidate it after
// waiting for a writer, reading a slow disk or acquiring the recorder lock.
internal readonly record struct StorageQuota(string Folder, int Limit, StorageLimitAction Action,
    bool ExcludeReplays, bool ExcludeClips)
{
    internal static StorageQuota Current
    {
        get
        {
            var s = Settings.Instance;
            return new(s.ContentFolder, s.UnlimitedStorage ? 0 : s.StorageLimit,
                s.StorageLimitAction, s.ExcludeReplayBufferFromStorageLimit, s.ExcludeClipsFromStorageLimit);
        }
    }

    internal long Bytes => Limit * StorageService.BYTES_PER_GB;
    internal bool CanClean => Limit > 0 && Action == StorageLimitAction.CleanUp;
    internal bool Monitor(bool replayOnly) => Limit > 0 && !CanClean && !(replayOnly && ExcludeReplays);
    internal long Measure()
    {
        var usage = StorageService.ReadContentFolderUsage(Folder);
        return usage.CountedBytes(ExcludeReplays, ExcludeClips);
    }

    private static readonly Lock Gate = new();
    private static StorageQuota? warned;
    private static long blockedUntil;
    private static long blockedVersion;

    // Avoid repeatedly creating a pre-recording card and scanning the disk
    // while an over-limit game remains in the foreground. A deletion or
    // settings change releases the hold immediately.
    internal static bool DeferAutoStart(bool replayOnly)
    {
        var quota = Current;
        if (!quota.Monitor(replayOnly) || quota.Action != StorageLimitAction.Stop) return false;
        lock (Gate) return warned == quota && Environment.TickCount64 < blockedUntil &&
            ContentService.MetadataCreationVersion == blockedVersion;
    }

    internal static bool AllowsStart(bool replayOnly, bool requested)
    {
        var quota = Current;
        if (!quota.Monitor(replayOnly)) return true;
        try
        {
            long used = quota.Measure();
            if (quota != Current) return false;
            return quota.Observe(used, requested: requested);
        }
        catch (Exception ex)
        {
            Log.Warning(ex, "Unable to check storage limit");
            if (quota.Action != StorageLimitAction.Stop) return true;
            if (requested) MessageService.RecordingWarning("Recording unavailable", "Check the recording folder. Rembobine could not verify its storage limit.");
            return false;
        }
    }

    // One notification per crossing, including across automatic start
    // attempts and the final library refresh. A manual retry gets feedback.
    internal bool Observe(long used, bool stopping = false, bool requested = false)
    {
        if (this != Current) return true;
        bool stop = Action == StorageLimitAction.Stop;
        lock (Gate)
        {
            if (Limit < 1 || CanClean || used < Bytes)
            {
                warned = null;
                return true;
            }
            if (stop)
            {
                blockedUntil = Environment.TickCount64 + 30000;
                blockedVersion = ContentService.MetadataCreationVersion;
            }
            if (warned == this && !stopping && !(requested && stop)) return !stop;
            warned = this;
        }

        string title = stopping ? "Recording stopped at the storage limit" : "Storage limit reached";
        string message = stop
            ? $"The {Limit} GiB limit was reached. Free space or change the limit in Settings → Storage to record again."
            : $"The {Limit} GiB limit was reached. Recording can continue until the drive is nearly full. The limit will not delete files.";
        MessageService.RecordingWarning(title, message);
        return !stop;
    }
}
