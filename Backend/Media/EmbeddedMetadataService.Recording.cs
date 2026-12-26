using System.Buffers.Binary;
using Serilog;

namespace Segra.Backend.Media;

internal static partial class EmbeddedMetadataService
{
    // Some finalized OBS audio tracks have a v1 mdhd containing only the
    // low 32 bits of the sample clock. Reconcile only an exact wrap, once,
    // while publishing a new recording. Never scan or edit the old library.
    private static void CheckRecordingClocks(List<Box> moov, double movieSeconds)
    {
        if (movieSeconds < 3600) return;
        foreach (var trak in moov.Where(b => b.Type == "trak"))
        {
            var media = trak.Children?.FirstOrDefault(b => b.Type == "mdia")?.Children;
            if (media == null) continue;
            var handler = media.FirstOrDefault(b => b.Type == "hdlr")?.Payload;
            if (handler is not { Length: >= 12 } || !handler.AsSpan(8, 4).SequenceEqual("soun"u8)) continue;
            var header = media.FirstOrDefault(b => b.Type == "mdhd");
            var tables = media.FirstOrDefault(b => b.Type == "minf")?.Children?.FirstOrDefault(b => b.Type == "stbl")?.Children;
            var timing = tables?.FirstOrDefault(b => b.Type == "stts")?.Payload;
            var sizes = tables?.FirstOrDefault(b => b.Type == "stsz")?.Payload;
            if (header?.Payload == null || timing == null || sizes is not { Length: >= 12 }) continue;
            uint samples = BinaryPrimitives.ReadUInt32BigEndian(sizes.AsSpan(8));
            var corrected = ReconcileAudioDuration(header.Payload, timing, samples, movieSeconds);
            if (corrected == null) continue;
            header.Payload = corrected;
            Log.Information("Restored the 64-bit OBS audio duration from the time-to-sample table");
        }
    }

    internal static byte[]? ReconcileAudioDuration(byte[] mdhd, byte[] stts, uint samples, double movieSeconds)
    {
        static uint Read(byte[] data, int index) => BinaryPrimitives.ReadUInt32BigEndian(data.AsSpan(index));
        if (mdhd.Length < 24 || mdhd[0] > 1 || mdhd[0] == 1 && mdhd.Length < 36 ||
            stts.Length < 16 || stts[0] != 0 || 8L + 8L * Read(stts, 4) != stts.Length) return null;
        bool wide = mdhd[0] == 1;
        uint rate = Read(mdhd, wide ? 20 : 12);
        ulong declared = wide ? BinaryPrimitives.ReadUInt64BigEndian(mdhd.AsSpan(24)) : Read(mdhd, 16);
        if (rate == 0 || declared > uint.MaxValue || !double.IsFinite(movieSeconds)) return null;
        ulong count = 0, total = 0;
        for (int i = 8; i < stts.Length; i += 8)
        {
            uint run = Read(stts, i), delta = Read(stts, i + 4);
            count += run;
            if (count > samples || delta == 0 || run == 0) return null;
            total += (ulong)run * delta;
        }
        if (count != samples || total <= uint.MaxValue || (uint)total != declared ||
            Math.Abs(total / (double)rate - movieSeconds) > 1) return null;
        return LiveMp4.PatchDuration(mdhd, 16, total);
    }
}
