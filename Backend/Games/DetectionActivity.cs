namespace Segra.Backend.Games;

// Focus events, process discovery and periodic checks run on different threads.
// Retain counts only. There is no process list, window title or path to expire.
internal sealed class DetectionActivity(long start)
{
    private long last = start;
    private int starts, focus, path, description, manual;

    public void ProcessStarted() => Interlocked.Increment(ref starts);
    public void ForegroundChanged() => Interlocked.Increment(ref focus);
    public void ExcludedPath() => Interlocked.Increment(ref path);
    public void ExcludedDescription() => Interlocked.Increment(ref description);
    public void ManualOnly() => Interlocked.Increment(ref manual);

    // Called only by the existing non-overlapping process poll.
    public string? TakeSummary(long now)
    {
        long elapsed = now - last;
        if (elapsed < 300000) return null;
        last = now;
        int started = Interlocked.Exchange(ref starts, 0);
        int switched = Interlocked.Exchange(ref focus, 0);
        int byPath = Interlocked.Exchange(ref path, 0);
        int byDescription = Interlocked.Exchange(ref description, 0);
        int bySetting = Interlocked.Exchange(ref manual, 0);
        if (started + switched + byPath + byDescription + bySetting == 0) return null;
        return $"Game detection ({elapsed / 1000}s) starts={started} focus={switched} " +
            $"excludedByPath={byPath} excludedByDescription={byDescription} disabledBySetting={bySetting}";
    }
}
