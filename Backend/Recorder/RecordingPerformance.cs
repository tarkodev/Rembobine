using System.Diagnostics;
using ObsKit.NET;
using ObsKit.NET.Outputs;
using Serilog;

namespace Segra.Backend.Recorder;

// Sample only while the recorder lock protects the outputs. A bad counter
// must never prevent an output from starting, finalizing or checking disk space.
internal sealed class RecordingPerformance
{
    private readonly record struct Sample(long Time, TimeSpan Cpu, uint Late, uint Skipped, int Dropped);
    private Sample previous;
    private int minutes = -1;

    // libobs counts can predate a recording, or restart on an output reset.
    public static long Delta(long before, long after) => after >= before ? after - before : after;

    public void Observe(Output? output, bool final = false)
    {
        if (!final && ++minutes > 1 && minutes % 5 != 0) return;
        using var process = Process.GetCurrentProcess();
        var stats = Obs.GetPerformanceStats();
        var current = new Sample(Stopwatch.GetTimestamp(), process.TotalProcessorTime, stats.LaggedFrames,
            stats.SkippedFrames, output?.FramesDropped ?? 0);
        if (previous.Time != 0)
        {
            double seconds = Stopwatch.GetElapsedTime(previous.Time, current.Time).TotalSeconds;
            double cpu = seconds <= 0 ? 0 : (current.Cpu - previous.Cpu).TotalSeconds * 100 / seconds / Environment.ProcessorCount;
            Log.Information("Recording {Phase} ({Seconds:F1}s) CPU={Cpu:F2}% private={Private} MiB working={Working} MiB " +
                "fps={Fps:F1} render={Render:F2} ms late={Late} skipped={Skipped} dropped={Dropped}",
                final ? "end" : "sample", seconds, cpu, process.PrivateMemorySize64 >> 20, process.WorkingSet64 >> 20,
                stats.ActiveFps, stats.AverageFrameRenderTime.TotalMilliseconds, Delta(previous.Late, current.Late),
                Delta(previous.Skipped, current.Skipped), Delta(previous.Dropped, current.Dropped));
        }
        previous = current;
#if WINDOWS
        // Defer WMI until after the first minute. It must not block capture,
        // the disk check or shutdown, even if a driver stops responding.
        if (final) finished = true;
        else if (minutes > 0 && !finished && Interlocked.Exchange(ref reading, 1) == 0)
            _ = Task.Run(SampleGpu);
#endif
    }

#if WINDOWS
    private volatile bool finished;
    private int reading;
    private Dictionary<string, (ulong Time, ulong Busy)>? engines;

    // Windows exposes a cumulative busy time in 100 ns units per engine.
    // Report the busiest engine in each group. Summing two encoders can
    // exceed 100% and is not the utilization of the graphics card.
    public static double? Utilization(ulong time, ulong busy, ulong previousTime, ulong previousBusy) =>
        time > previousTime && busy >= previousBusy && busy - previousBusy <= time - previousTime
            ? 100.0 * (busy - previousBusy) / (time - previousTime) : null;

    private void SampleGpu()
    {
        try
        {
            if (finished) return;
            string prefix = $"pid_{Environment.ProcessId}_";
            using var search = new System.Management.ManagementObjectSearcher(
                "SELECT Name, RunningTime, Timestamp_Sys100NS FROM Win32_PerfRawData_GPUPerformanceCounters_GPUEngine " +
                $"WHERE Name LIKE '{prefix}%'");
            search.Options.Timeout = TimeSpan.FromSeconds(5);
            using var rows = search.Get();
            Dictionary<string, (ulong Time, ulong Busy)> current = new();
            double? render = null, encode = null;
            foreach (System.Management.ManagementObject row in rows)
            {
                using (row)
                {
                    if (row["Name"] is not string name || !name.StartsWith(prefix, StringComparison.Ordinal)) continue;
                    bool video = name.EndsWith("_engtype_VideoEncode", StringComparison.OrdinalIgnoreCase);
                    if (!video && !name.EndsWith("_engtype_3D", StringComparison.OrdinalIgnoreCase)) continue;
                    if (row["RunningTime"] is not ulong busy || row["Timestamp_Sys100NS"] is not ulong time) continue;
                    current[name] = (time, busy);
                    if (engines == null || !engines.TryGetValue(name, out var before) ||
                        Utilization(time, busy, before.Time, before.Busy) is not double load) continue;
                    if (video) encode = Math.Max(encode ?? 0, load);
                    else render = Math.Max(render ?? 0, load);
                }
            }
            engines = current;
            if (!finished && (render != null || encode != null))
                Log.Information("Recording GPU per engine (process) 3D={Render:F2}% videoEncode={Encode:F2}%", render, encode);
        }
        catch (Exception ex)
        {
            finished = true;
            Log.Debug("GPU performance counters unavailable for this recording ({Reason})", ex.GetType().Name);
        }
        finally { Volatile.Write(ref reading, 0); }
    }
#endif
}
