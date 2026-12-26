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

    private static readonly HashSet<string> Changing = new(Paths);
    private static readonly Dictionary<string, int> Readers = new(Paths);
    private static readonly Dictionary<string, HashSet<CacheJob>> Caches = new(Paths);

    internal sealed class ReadLease(string[] files) : IDisposable
    {
        private bool _disposed;
        internal bool Owns(string key) => !_disposed && files.Contains(key, Paths);

        public void Dispose()
        {
            lock (Gate)
            {
                if (_disposed) return;
                _disposed = true;
                foreach (var key in files)
                    if (--Readers[key] == 0) Readers.Remove(key);
            }
            if (files.Any(MatchSplitService.IsPendingDeletion))
                _ = Task.Run(MatchSplitService.DeletePendingOriginal);
        }
    }

    internal static ReadLease? TryRead(params IEnumerable<string> paths)
    {
        var keys = paths.Select(Key).Distinct(Paths).ToArray();
        lock (Gate)
        {
            if (keys.Any(Changing.Contains)) return null;
            foreach (var key in keys) Readers[key] = Readers.GetValueOrDefault(key) + 1;
            return new ReadLease(keys);
        }
    }

    internal static bool IsBusy(string path)
    {
        string key = Key(path);
        lock (Gate) return Changing.Contains(key) || Readers.ContainsKey(key) || MessageService.IsViewing(key);
    }

    internal static bool TryBeginChange(string path, bool allowPlayer = false, ReadLease? owner = null)
    {
        string key = Key(path);
        lock (Gate)
        {
            if (owner != null && !owner.Owns(key)) return false;
            if (Readers.GetValueOrDefault(key) > (owner == null ? 0 : 1)) return false;
            if (!allowPlayer && MessageService.IsViewing(key)) return false;
            return Changing.Add(key);
        }
    }

    internal static void EndChange(string path)
    {
        lock (Gate) Changing.Remove(Key(path));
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
            if (Changing.Contains(key)) return null;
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
