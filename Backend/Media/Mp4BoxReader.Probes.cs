using System.Buffers.Binary;
using System.Text;
using static Segra.Backend.Media.EmbeddedMetadataService;

namespace Segra.Backend.Media;

internal static partial class Mp4BoxReader
{
    // A long recording can have hundreds of megabytes of sample sizes, offsets
    // and timing data. Reuse the normal parsers on a small in-memory projection of
    // the movie header. The projection is never written to the recording.
    private static byte[] ReadProbe(FileStream stream, long start, long end, Dictionary<int, TopBox>? tables)
    {
        using var buffer = new MemoryStream(4096);
        int remaining = 4096;
        CopyFields("moov", start, end);
        return buffer.ToArray();

        void CopyFields(string parent, long from, long to)
        {
            var boxes = ReadDirectory(stream, from, to, Math.Min(remaining, 512));
            if (boxes == null)
            {
                if (parent == "udta") return; // Optional annotations can contain non-box data.
                throw new InvalidDataException("Malformed movie directory");
            }
            remaining -= boxes.Count;
            foreach (var box in boxes)
            {
                bool container = (parent, box.Type) is ("moov", "trak") or
                    ("trak", "mdia" or "udta" or "edts") or ("mdia", "minf") or ("minf", "stbl");
                bool header = (parent, box.Type) is ("moov", "mvhd") or ("trak", "tkhd") or
                    ("mdia", "mdhd" or "hdlr") or ("udta", "name") or ("stbl", "stsd") or ("edts", "elst");
                bool table = tables != null && parent == "stbl" && box.Type is "stts" or "ctts" or "stss";
                if (!container && !header && !table) continue;

                int offset = (int)buffer.Length;
                long length = container || table ? 0 : box.PayloadLength;
                if (length > 1024 * 1024 - offset - 8)
                    throw new InvalidDataException("Oversized movie metadata");
                buffer.SetLength(offset + 8 + length);
                if (container) CopyFields(box.Type, box.PayloadStart, box.Offset + box.Size);
                else if (table) tables!.Add(offset + 8, box);
                else
                {
                    stream.Position = box.PayloadStart;
                    stream.ReadExactly(buffer.GetBuffer().AsSpan(offset + 8, (int)length));
                }
                Span<byte> bytes = buffer.GetBuffer().AsSpan(offset, 8);
                BinaryPrimitives.WriteInt32BigEndian(bytes, (int)buffer.Length - offset);
                Encoding.ASCII.GetBytes(box.Type, bytes[4..]);
            }
        }
    }

    // Only Quick Cut needs timing tables. Each cursor walks forward and holds
    // at most one block even on a full day of frames with varying offsets.
    private sealed class SampleTable
    {
        private readonly byte[] _data;
        private readonly FileStream? _file;
        private readonly long _start;
        private readonly long _length;
        private long _block = -1;
        public int Count { get; }

        public SampleTable(byte[] movie, BoxSpan span, FileStream file, Dictionary<int, TopBox> tables, int stride)
        {
            if (tables.TryGetValue(span.PayloadStart, out var box))
            {
                _file = file;
                _start = box.PayloadStart;
                _length = box.PayloadLength;
                _data = new byte[Math.Min(_length, 65536)];
            }
            else
            {
                _data = movie;
                _start = span.PayloadStart;
                _length = span.PayloadLength;
            }

            Count = checked((int)Word(4));
            if (Count > (_length - 8) / stride)
                throw new InvalidDataException("Truncated MP4 sample table");
        }

        public uint Word(long offset) => BinaryPrimitives.ReadUInt32BigEndian(Bytes(offset, 4));

        public ReadOnlySpan<byte> Pairs(int index)
        {
            long offset = 8 + 8L * index;
            if (_file != null && (_block < 0 || offset < _block || offset + 8 > _block + _data.Length))
                LoadBlock(offset);
            int start = _file == null ? checked((int)(_start + offset)) : (int)(offset - _block);
            int length = (int)Math.Min(_data.Length - start, 8L * (Count - index));
            return _data.AsSpan(start, length);
        }

        private ReadOnlySpan<byte> Bytes(long offset, int width)
        {
            if (offset < 0 || offset > _length - width) throw new InvalidDataException("Invalid MP4 sample");
            if (_file == null) return _data.AsSpan(checked((int)(_start + offset)), width);
            if (_block < 0 || offset < _block || offset + width > _block + _data.Length)
                LoadBlock(offset);
            return _data.AsSpan((int)(offset - _block), width);
        }

        private void LoadBlock(long offset)
        {
            _block = offset & ~65535L;
            _file!.Position = _start + _block;
            _file.ReadExactly(_data.AsSpan(0, (int)Math.Min(_length - _block, _data.Length)));
        }
    }
}
