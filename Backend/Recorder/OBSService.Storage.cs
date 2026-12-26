using Segra.Backend.App;
using Segra.Backend.Core.Models;
using Segra.Backend.Games;
using Segra.Backend.Media;
using Segra.Backend.Windows.Storage;
using Serilog;

namespace Segra.Backend.Recorder;

public static partial class OBSService
{
    private static System.Threading.Timer? _quotaTimer;

    // The usual case only stats the two growing outputs. A catalog change,
    // a split, a new policy, or a minute on disk invalidates the baseline.
    // Always remeasure the library before acting on an estimated crossing.
    private sealed class QuotaMonitor(Recording recording)
    {
        private int checking;
        private StorageQuota previous;
        private long measuredAt, revision, baseline;
        private string? video, webcam;
        private bool reached;

        private bool Active => !_isExiting && !_isStoppingOrStopped &&
            ReferenceEquals(AppState.Instance.Recording, recording) && recording.EndTime == null;

        private static long Length(string? path) => path != null && new FileInfo(path) is { Exists: true } file ? file.Length : 0;

        public void Tick(object? state)
        {
            if (!Active || Interlocked.Exchange(ref checking, 1) != 0) return;
            try
            {
                var quota = StorageQuota.Current;
                if (!quota.Monitor(recording.FilePath == null))
                {
                    measuredAt = 0;
                    return;
                }

                string? current = recording.CurrentFile.Path;
                string? camera = recording.Webcam?.FilePath;
                long version = ContentService.MetadataCreationVersion;
                long now = Environment.TickCount64;
                long live = Length(current) + Length(camera);
                if (previous == quota && measuredAt != 0 && now - measuredAt < 60000 && revision == version &&
                    current == video && webcam == camera && (reached || baseline + live < quota.Bytes)) return;

                long usage = quota.Measure();
                if (!Active || quota != StorageQuota.Current) return;
                previous = quota;
                measuredAt = now;
                revision = version;
                video = current;
                webcam = camera;
                baseline = Math.Max(0, usage - live);
                reached = usage >= quota.Bytes;
                if (!reached || quota.Action != StorageLimitAction.Stop)
                {
                    quota.Observe(usage);
                    return;
                }

                // Recheck identity and policy inside the same critical section
                // as a manual stop. A stale callback cannot stop a later game.
                _ = StopRecordingCore(null, false, null, storageStop: () =>
                    Active && quota == StorageQuota.Current && !quota.Observe(usage, stopping: true));
            }
            catch (Exception ex) { Log.Warning(ex, "Failed to measure the recording limit"); }
            finally { Volatile.Write(ref checking, 0); }
        }
    }

    private static void StopForLowDiskSpace(Recording recording, long freeBytes)
    {
        _ = StopRecordingCore(null, false, null, storageStop: () =>
        {
            if (!ReferenceEquals(AppState.Instance.Recording, recording)) return false;
            if (StorageService.GetContentDriveFreeBytes() >= GetRecordingFreeSpaceThresholdBytes()) return false;
            GameDetectionService.PreventRetryRecording = true;
            MessageService.RecordingWarning("Recording stopped: running low on disk space",
                $"Only {freeBytes / (1024 * 1024)} MiB free. Recording stopped to finalize the file. Free up space before recording again.");
            _ = Task.Run(() => PlaySound("error"));
            return true;
        });
    }
}
