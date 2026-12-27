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

    internal sealed class ReadLease(string[] files, string purpose) : IDisposable
    {
        internal string Purpose { get; } = purpose;
        private bool _disposed;
        internal bool Owns(string key) => !_disposed && files.Contains(key, Paths);

        public void Dispose()
        {
            lock (Gate)
            {
                if (_disposed) return;
                _disposed = true;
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

    internal static ReadLease? TryRead(string purpose, params IEnumerable<string> paths)
    {
        var keys = paths.Select(Key).Distinct(Paths).ToArray();
        lock (Gate)
        {
            if (keys.Any(Changing.ContainsKey)) return null;
            var lease = new ReadLease(keys, purpose);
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
    internal static (string[] Tasks, Task Changed)? BlockingWork(string path)
    {
        string key = Key(path);
        lock (Gate)
        {
            if (!Changing.ContainsKey(key) && !Readers.ContainsKey(key)) return null;
            if (!WorkChanges.TryGetValue(key, out var signal))
                WorkChanges[key] = signal = new(TaskCreationOptions.RunContinuationsAsynchronously);
            var tasks = new HashSet<string>();
            if (Changing.TryGetValue(key, out var reason)) tasks.Add(reason);
            if (Readers.TryGetValue(key, out var group))
                foreach (var reader in group) tasks.Add(reader.Purpose);
            return ([.. tasks], signal.Task);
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
