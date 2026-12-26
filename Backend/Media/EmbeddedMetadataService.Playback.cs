using System.Buffers.Binary;
using System.Runtime.CompilerServices;
using Segra.Backend.Core.Models;

namespace Segra.Backend.Media;

internal static partial class EmbeddedMetadataService
{
    // Older OBS recordings can have a valid 64-bit audio header with just the low
    // word of the duration. Never touch the stored file, even on an explicit seek.
    // Only the player requests this view. Exports and raw downloads stay byte-exact.
    internal readonly record struct ClockBytes(long Offset, byte[] Bytes)
    {
        public void Apply(long position, Span<byte> data)
        {
            long start = Math.Max(Offset, position);
            long end = Math.Min(Offset + Bytes.Length, position + data.Length);
            if (start < end)
                Bytes.AsSpan((int)(start - Offset), (int)(end - start)).CopyTo(data[(int)(start - position)..]);
        }
    }

    private sealed class PlaybackClocks
    {
        public (string Name, long Length, DateTime Written) Stamp;
        public ClockBytes[] Changes = [];
    }

    private static readonly ConditionalWeakTable<Content, PlaybackClocks> PlaybackCache = new();

    internal static ClockBytes[] GetPlaybackClocks(FileStream stream, Content? item)
    {
        if (item == null || item.Type != Content.ContentType.Session || item.IsImported ||
            item.Duration.TotalHours < 6 || !LiveMp4.SamePath(item.FilePath, stream.Name)) return [];

        var cache = PlaybackCache.GetOrCreateValue(item);
        try
        {
            lock (cache)
            {
                var stamp = (stream.Name, stream.Length, Written: File.GetLastWriteTimeUtc(stream.SafeFileHandle));
                if (stamp == cache.Stamp) return cache.Changes;
                var changes = LocateAudioClocks(stream);
                if (stamp.Length != stream.Length || stamp.Written != File.GetLastWriteTimeUtc(stream.SafeFileHandle)) return [];
                cache.Stamp = stamp;
                cache.Changes = changes;
                return changes;
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException)
        {
            // Incomplete, changing or unsupported index. Keep the ordinary byte stream.
            return [];
        }
    }

    // Only read box headers and the short AAC timing table. The other tables
    // in the same index can be hundreds of megabytes for a long session.
    private static ClockBytes[] LocateAudioClocks(FileStream fs)
    {
        static TopBox One(List<TopBox> entries, string type)
        {
            var box = entries.FirstOrDefault(e => e.Type == type);
            if (box.Size == 0 || entries.Count(e => e.Type == type) != 1) throw new InvalidDataException();
            return box;
        }

        List<TopBox> Children(TopBox parent) =>
            ReadDirectory(fs, parent.PayloadStart, parent.Offset + parent.Size, 128) ?? throw new InvalidDataException();

        byte[] Read(TopBox box, int size)
        {
            if (box.PayloadLength < size) throw new InvalidDataException();
            var bytes = new byte[size];
            fs.Position = box.PayloadStart;
            fs.ReadExactly(bytes);
            return bytes;
        }

        var top = ReadDirectory(fs, 0, fs.Length, 256);
        if (top == null || top.Any(b => b.Type == "moof") || !top.Any(b => b.Type == "mdat")) return [];
        var movie = Children(One(top, "moov"));
        var mvhd = Read(One(movie, "mvhd"), 32);
        if (mvhd[0] > 1) return [];
        int offset = mvhd[0] == 1 ? 20 : 12;
        uint rate = BinaryPrimitives.ReadUInt32BigEndian(mvhd.AsSpan(offset));
        double duration = mvhd[0] == 1 ? BinaryPrimitives.ReadUInt64BigEndian(mvhd.AsSpan(24))
            : BinaryPrimitives.ReadUInt32BigEndian(mvhd.AsSpan(16));
        if (rate == 0 || duration / rate < 6 * 3600) return [];

        var clocks = new List<ClockBytes>();
        foreach (var track in movie.Where(b => b.Type == "trak"))
        {
            var media = Children(One(Children(track), "mdia"));
            if (!Read(One(media, "hdlr"), 12).AsSpan(8).SequenceEqual("soun"u8)) continue;
            var header = One(media, "mdhd");
            // A v0 header cannot be widened without changing offsets.
            if (header.PayloadLength != 36 || Read(header, 1)[0] != 1) continue;
            var tables = Children(One(Children(One(media, "minf")), "stbl"));
            var timing = One(tables, "stts");
            if (timing.PayloadLength > 65536) continue;
            uint samples = BinaryPrimitives.ReadUInt32BigEndian(Read(One(tables, "stsz"), 12).AsSpan(8));
            var fixedHeader = ReconcileAudioDuration(Read(header, 36), Read(timing, (int)timing.PayloadLength), samples, duration / rate);
            // The low word already matches by construction.
            if (fixedHeader != null) clocks.Add(new(header.PayloadStart + 24, fixedHeader[24..28]));
        }
        return clocks.ToArray();
    }
}
