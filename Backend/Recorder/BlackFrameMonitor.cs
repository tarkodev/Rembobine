namespace Segra.Backend.Recorder;

// Sampling is independent of the thumbnail and of the preview subscription.
// A missed frame, a frozen menu and a verified black output are different.
internal sealed class BlackFrameMonitor
{
    internal const int IntervalMs = 5000;
    private const int MinimumDurationMs = 15000;
    private const int AlertCooldownMs = 120000;
    private long? first, previous, lastAlert;
    private long nextRefresh;
    private int dark, healthy;
    public int Attempts { get; private set; }
    public bool Active { get; private set; }

    // True exactly once per sustained incident, with a cooldown across
    // short recoveries. Two healthy samples clear the in-app warning.
    public bool Observe(bool? black, long now)
    {
        if (previous != null && now - previous > IntervalMs * 2)
        {
            first = null;
            healthy = dark = 0;
        }
        previous = now;
        if (black != true)
        {
            first = null;
            dark = 0;
            healthy = black == false ? healthy + 1 : 0;
            if (healthy >= 2)
            {
                Active = false;
                Attempts = 0;
                nextRefresh = 0;
            }
            return false;
        }

        healthy = 0;
        first ??= now;
        if (++dark < 4 || now - first < MinimumDurationMs || Active) return false;
        Active = true;
        if (lastAlert != null && now - lastAlert < AlertCooldownMs) return false;
        lastAlert = now;
        return true;
    }

    // Notification cooldown must not prevent recovery. After a gap, a hook
    // transition or even one good frame, require fresh evidence before acting.
    public bool RefreshDue => Active && dark >= 4 &&
        previous - first >= MinimumDurationMs && previous >= nextRefresh;

    public void Refreshed(long now)
    {
        // A missing window does not consume an attempt. For a genuinely dark
        // scene, progressively space out source resets while keeping the file open.
        nextRefresh = now + (++Attempts switch
        {
            1 => 20000,
            2 => 60000,
            3 => 120000,
            _ => 300000
        });
    }

    // Ignore alpha, row padding and isolated compression noise. Never
    // retain a frame or copy it out of the OBS callback.
    internal static bool? IsBlack(ReadOnlySpan<byte> pixels, int width, int height, int stride)
    {
        if (width <= 0 || height <= 0 || stride < width * 4L || pixels.Length < height * (long)stride) return null;
        int remaining = width * height / 1000;
        for (int y = 0; y < height; y++)
        {
            var row = pixels.Slice(y * stride, width * 4);
            for (int x = 0; x < row.Length; x += 4)
                if ((row[x] > 20 || row[x + 1] > 20 || row[x + 2] > 20) && --remaining < 0)
                    return false;
        }
        return true;
    }
}
