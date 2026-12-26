using System.Buffers;
using System.Text.Json;

namespace Segra.Backend.Media;

// The portable .peaks.json sidecar remains readable by previous builds. Index just
// the last opened sidecar in pages. The player receives a byte per canvas pixel.
internal sealed class WaveformView
{
    internal const int MaxWidth = 16384;
    private const int Page = 65536;
    private const int Group = 256;
    private const int MaxCachedColumns = 16 * 1024 * 1024;
    private readonly List<byte[]> pages = [];
    private readonly List<byte[]> summaries = [];
    private int count;
    private byte peak;

    private static readonly SemaphoreSlim loadGate = new(1, 1);
    private sealed record Entry(string Path, long Size, DateTime WriteTime, WaveformView View);
    private static Entry? cached;
    private static readonly System.Threading.Timer release = new(_ => Interlocked.Exchange(ref cached, null));

    internal static void Release(string path)
    {
        if (Volatile.Read(ref cached) is { } entry && VideoAccess.Same(entry.Path, path))
            Interlocked.CompareExchange(ref cached, null, entry);
    }

    internal static async Task<byte[]> RenderAsync(string path, double totalWidth, int left, int width)
    {
        if (!double.IsFinite(totalWidth) || totalWidth <= 0 || totalWidth > int.MaxValue ||
            left < 0 || left >= totalWidth || width < 1 || width > MaxWidth)
            throw new ArgumentOutOfRangeException(nameof(width));

        WaveformView view;
        await loadGate.WaitAsync().ConfigureAwait(false);
        try
        {
            var file = new FileInfo(path);
            long length = file.Length;
            var stamp = file.LastWriteTimeUtc;
            var item = Volatile.Read(ref cached);
            if (item != null && item.Size == length && item.WriteTime == stamp && VideoAccess.Paths.Equals(path, item.Path))
                view = item.View;
            else
            {
                Interlocked.Exchange(ref cached, null);
                view = await Task.Run(() => Read(path)).ConfigureAwait(false);
                if (view.count <= MaxCachedColumns)
                    Interlocked.Exchange(ref cached, new Entry(path, length, stamp, view));
            }
            release.Change(TimeSpan.FromMinutes(2), Timeout.InfiniteTimeSpan);
        }
        finally { loadGate.Release(); }

        var bytes = new byte[width + 1];
        bytes[0] = view.peak;
        double scale = view.count / totalWidth;
        for (int x = 0; x < width; x++)
        {
            double start = (double)left + x;
            if (start >= totalWidth) break;
            int first = (int)Math.Floor(start * scale);
            int end = (int)Math.Min(view.count, Math.Ceiling((start + 1) * scale));
            bytes[x + 1] = view.Maximum(first, end);
        }
        return bytes;
    }

    private byte Maximum(int first, int end)
    {
        byte max = 0;
        while (first < end && max < peak)
        {
            int page = first / Page;
            int offset = first % Page;
            if (offset % Group == 0 && end - first >= Group)
            {
                max = Math.Max(max, summaries[page][offset / Group]);
                first += Group;
            }
            else
            {
                max = Math.Max(max, pages[page][offset]);
                first++;
            }
        }
        return max;
    }

    private void Append(byte amplitude)
    {
        int position = count % Page;
        if (position == 0)
        {
            pages.Add(new byte[Page]);
            summaries.Add(new byte[Page / Group]);
        }
        pages[^1][position] = amplitude;
        ref byte max = ref summaries[^1][position / Group];
        max = Math.Max(max, amplitude);
        peak = Math.Max(peak, amplitude);
        count = checked(count + 1);
    }

    // Preserve the reader state and an unconsumed token across file reads.
    // Avoid a JSON string or a DOM proportional to a multi-day recording.
    private static WaveformView Read(string path)
    {
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete,
            1, FileOptions.SequentialScan);
        var view = new WaveformView();
        byte[] buffer = ArrayPool<byte>.Shared.Rent(Page);
        try
        {
            JsonReaderState state = default;
            int offset = 0, pending = -1;
            bool found = false, inData = false;
            while (true)
            {
                int read = file.Read(buffer, offset, Page - offset);
                int size = offset + read;
                var source = buffer.AsSpan(0, size);
                if (file.Position == size && source.StartsWith(EncodingBom)) source = source[3..];
                var reader = new Utf8JsonReader(source, read == 0, state);
                while (reader.Read())
                {
                    if (!found)
                    {
                        if (reader.TokenType == JsonTokenType.PropertyName && reader.CurrentDepth == 1 && reader.ValueTextEquals("data"u8))
                            found = true;
                        continue;
                    }
                    if (!inData)
                    {
                        if (reader.TokenType != JsonTokenType.StartArray) throw new InvalidDataException("Expected waveform array.");
                        inData = true;
                        continue;
                    }
                    if (reader.TokenType == JsonTokenType.EndArray && pending == -1) return view;
                    if (reader.TokenType != JsonTokenType.Number || !reader.TryGetInt32(out int value))
                        throw new InvalidDataException("Invalid waveform pair.");
                    int absolute = Math.Abs(Math.Clamp(value, -128, 127));
                    if (pending == -1) pending = absolute;
                    else
                    {
                        view.Append((byte)Math.Max(pending, absolute));
                        pending = -1;
                    }
                }
                if (read == 0 || reader.BytesConsumed == 0 && size == Page)
                    throw new InvalidDataException("Incomplete waveform data.");
                state = reader.CurrentState;
                var remaining = source[(int)reader.BytesConsumed..];
                remaining.CopyTo(buffer);
                offset = remaining.Length;
            }
        }
        finally { ArrayPool<byte>.Shared.Return(buffer); }
    }

    private static ReadOnlySpan<byte> EncodingBom => [0xef, 0xbb, 0xbf];
}
