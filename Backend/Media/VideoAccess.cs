using Segra.Backend.App;
using Segra.Backend.Shared;
using Serilog;

namespace Segra.Backend.Media;

// Reserve inputs before scheduling exports. A mutation can cancel derived files, never a user's job.
// Gate is also the lock for the player snapshot, so the view check and admission are indivisible.
internal static class VideoAccess
{
    internal static readonly object Gate = new();
    internal static readonly StringComparer Paths = OperatingSystem.IsWindows()
        ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;

    internal static string Key(string path) => PathUtils.Normalize(Path.GetFullPath(path));
    internal static bool Same(string a, string b) => Paths.Equals(Key(a), Key(b));

    private static readonly Dictionary<string, string> Changing = new(Paths);
    private static readonly Dictionary<string, HashSet<ReadLease>> Readers = new(Paths);
    private static readonly Dictionary<string, TaskCompletionSource> WorkChanges = new(Paths);
    private static readonly Dictionary<string, HashSet<CacheJob>> Caches = new(Paths);
    private static readonly HashSet<ExportWatch> Watches = [];

    // A removal can be accepted after the blocking export finished, or another
    // export may run while waiting on an external handle. Remember any failure
    // for the lifetime of that offer only, including failures between wakeups.
    internal sealed class ExportWatch(string[] keys) : IDisposable
    {
        private volatile bool failed;
        internal bool Failed => failed;

        internal void FailIfReading(string[] files)
        {
            if (files.Any(f => keys.Contains(f, Paths))) failed = true;
        }

        public void Dispose()
        {
            lock (Gate) Watches.Remove(this);
        }
    }

    internal static ExportWatch WatchExports(string[] paths)
    {
        var watch = new ExportWatch(paths.Select(Key).ToArray());
        lock (Gate) Watches.Add(watch);
        return watch;
    }

    internal sealed class ReadLease(string[] files, string purpose, bool export) : IDisposable
    {
        internal string Purpose { get; } = purpose;
        private bool _disposed;
        private bool _published;
        internal bool Owns(string key) => !_disposed && files.Contains(key, Paths);
        internal void MarkPublished() => _published = true;

        public void Dispose()
        {
            lock (Gate)
            {
                if (_disposed) return;
                _disposed = true;
                if (export && !_published)
                    foreach (var watch in Watches) watch.FailIfReading(files);
                foreach (var key in files)
                {
                    if (Readers[key].Remove(this) && Readers[key].Count == 0) Readers.Remove(key);
                    SignalChange(key);
                }
            }
            if (files.Any(MatchSplitService.IsPendingDeletion))
                _ = Task.Run(MatchSplitService.DeletePendingOriginal);
        }
    }

    internal static ReadLease? TryRead(string purpose, params IEnumerable<string> paths) =>
        Reserve(purpose, paths, export: false);

    internal static ReadLease? TryExport(string purpose, params IEnumerable<string> paths) =>
        Reserve(purpose, paths, export: true);

    private static ReadLease? Reserve(string purpose, IEnumerable<string> paths, bool export)
    {
        var keys = paths.Select(Key).Distinct(Paths).ToArray();
        lock (Gate)
        {
            if (keys.Any(Changing.ContainsKey)) return null;
            var lease = new ReadLease(keys, purpose, export);
            foreach (var key in keys)
            {
                if (!Readers.TryGetValue(key, out var group)) Readers[key] = group = [];
                group.Add(lease);
                SignalChange(key);
            }
            return lease;
        }
    }

    internal static bool IsBusy(string path)
    {
        string key = Key(path);
        lock (Gate) return Changing.ContainsKey(key) || Readers.ContainsKey(key) || MessageService.IsViewing(key);
    }

    // Subscribe under the admission lock so even a job that finishes before
    // the dialog opens cannot lose the notification. Cache jobs are cancellable.
    internal static (string[] Tasks, Task Changed)? BlockingWork(string[] paths)
    {
        lock (Gate)
        {
            var tasks = new HashSet<string>();
            var signals = new List<Task>();
            foreach (var key in paths.Select(Key))
            {
                if (!Changing.ContainsKey(key) && !Readers.ContainsKey(key)) continue;
                if (!WorkChanges.TryGetValue(key, out var signal))
                    WorkChanges[key] = signal = new(TaskCreationOptions.RunContinuationsAsynchronously);
                signals.Add(signal.Task);
                if (Changing.TryGetValue(key, out var reason)) tasks.Add(reason);
                if (Readers.TryGetValue(key, out var group))
                    foreach (var reader in group) tasks.Add(reader.Purpose);
            }
            return signals.Count == 0 ? null : ([.. tasks], Task.WhenAny(signals));
        }
    }

    private static void SignalChange(string key)
    {
        if (WorkChanges.Remove(key, out var signal)) signal.TrySetResult();
    }

    internal static bool TryBeginChange(string path, string purpose, bool allowPlayer = false, ReadLease? owner = null)
    {
        string key = Key(path);
        lock (Gate)
        {
            if (owner != null && !owner.Owns(key)) return false;
            if (Readers.TryGetValue(key, out var readers) && readers.Count > (owner == null ? 0 : 1)) return false;
            if (!allowPlayer && MessageService.IsViewing(key)) return false;
            if (!Changing.TryAdd(key, purpose)) return false;
            SignalChange(key);
            return true;
        }
    }

    internal static void EndChange(string path)
    {
        string key = Key(path);
        lock (Gate)
        {
            Changing.Remove(key);
            SignalChange(key);
        }
    }

    internal sealed class CacheJob(string key) : IDisposable
    {
        private readonly CancellationTokenSource _stop = new();
        private readonly TaskCompletionSource _finished = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal CancellationToken Token => _stop.Token;

        internal Task Cancel()
        {
            try { _stop.Cancel(); }
            catch (ObjectDisposedException) { }
            return _finished.Task;
        }

        public void Dispose()
        {
            lock (Gate)
            {
                if (!Caches.TryGetValue(key, out var jobs) || !jobs.Remove(this)) return;
                if (jobs.Count == 0) Caches.Remove(key);
            }
            _finished.TrySetResult();
            _stop.Dispose();
        }
    }

    internal static CacheJob? TryStartCache(string path)
    {
        string key = Key(path);
        lock (Gate)
        {
            if (Changing.ContainsKey(key)) return null;
            if (!Caches.TryGetValue(key, out var jobs)) Caches[key] = jobs = [];
            var job = new CacheJob(key);
            jobs.Add(job);
            return job;
        }
    }

    // Call after reserving the file, outside Gate and before taking the metadata lock.
    internal static async Task<bool> DrainCaches(string path)
    {
        CacheJob[] jobs;
        lock (Gate)
            jobs = Caches.TryGetValue(Key(path), out var active) ? [.. active] : [];
        if (jobs.Length == 0) return true;
        try
        {
            await Task.WhenAll(jobs.Select(job => job.Cancel())).WaitAsync(TimeSpan.FromSeconds(8));
            return true;
        }
        catch (TimeoutException)
        {
            Log.Warning("Cache jobs still have {Path} open. Keeping the original", path);
            return false;
        }
    }
}
