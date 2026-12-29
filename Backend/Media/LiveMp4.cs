using System.Buffers.Binary;
using System.Text;

namespace Segra.Backend.Media
{
    // A normal MP4 index for a Hybrid MP4 that is still being written. It is served as a virtual
    // file: ftyp + rebuilt moov + mdat header, followed by the recording's own bytes, so nothing is copied.
    internal sealed class LiveMp4
    {
        public required string SourcePath { get; init; }
        public required byte[] Header { get; init; }
        public long DataStart { get; init; }
        public long DataLength { get; init; }
        public TimeSpan Duration { get; init; }
        internal EmbeddedMetadataService.ExportSource? Export { get; init; }
        public long Length => Header.Length + DataLength;

        private static readonly object _lock = new();
        private static LiveMp4? _current;

        public static LiveMp4? Current
        {
            get { lock (_lock) return _current; }
            set { lock (_lock) _current = value; }
        }

        public static LiveMp4? Find(string path)
        {
            var current = Current;
            return current != null && SamePath(current.SourcePath, path) ? current : null;
        }

        public static bool SamePath(string a, string b) =>
            string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), StringComparison.OrdinalIgnoreCase);

        // Copies [position, position + count) of the virtual file into the buffer
        public int Read(FileStream source, long position, byte[] buffer, int count)
        {
            int written = 0;
            if (position < Header.Length)
            {
                int n = (int)Math.Min(count, Header.Length - position);
                Array.Copy(Header, position, buffer, 0, n);
                written = n;
                position += n;
            }
            if (written < count && position < Length)
            {
                source.Position = DataStart + (position - Header.Length);
                int n = (int)Math.Min(count - written, Length - position);
                source.ReadExactly(buffer, written, n);
                written += n;
            }
            return written;
        }

        private sealed class Box
        {
            public string Type = "";
            public byte[]? Data;
            public Action<BeWriter>? WriteTable;
            public byte Version;
            public int TableSize;
            public List<Box>? Children;

            public Box? Child(string type) => Children?.FirstOrDefault(c => c.Type == type);
        }

        // Audio and video tracks can each contain millions of samples. Small
        // fixed pages avoid both spare list capacity and repeated large copies.
        private sealed class SampleSizes
        {
            private const int Page = 16384;
            private readonly List<uint[]> pages = [];
            public int Count { get; private set; }
            public uint FixedSize { get; private set; }

            public void Add(uint size)
            {
                if (Count == 0) FixedSize = size;
                if (FixedSize != size) FixedSize = 0;
                if (Count % Page == 0) pages.Add(new uint[Page]);
                pages[^1][Count++ % Page] = size;
            }

            public void WriteTo(BeWriter writer)
            {
                int remaining = Count;
                foreach (var page in pages)
                {
                    int used = Math.Min(remaining, Page);
                    for (int i = 0; i < used; i++) writer.U32(page[i]);
                    remaining -= used;
                }
            }
        }

        private static void AppendRun(List<(uint Count, uint Value)> runs, uint value)
        {
            if (runs.Count == 0 || runs[^1].Value != value) runs.Add((1, value));
            else runs[^1] = (runs[^1].Count + 1, value);
        }

        private sealed class Track
        {
            public uint Id;
            public uint Timescale;
            public bool IsVideo;
            public bool IsAudio;
            public uint TrexDuration, TrexSize, TrexFlags;
            public readonly SampleSizes Sizes = new();
            public readonly List<(uint Count, uint Value)> Durations = [];
            public readonly List<(uint Count, uint Value)> Cts = [];
            public readonly List<uint> SyncSamples = [];
            public readonly List<(long Offset, uint Count)> Chunks = [];
            public ulong TotalDuration;
            public ulong FragmentStart;
            public readonly List<uint> Current = [];

            // Delay only the current fragment. Its successor supplies the
            // missing durations sometimes omitted by fragmented MP4 writers.
            public void FinishFragment(ulong? next)
            {
                if (Current.Count == 0) return;
                uint estimated = next.HasValue && next.Value > FragmentStart
                    ? checked((uint)((next.Value - FragmentStart) / (ulong)Current.Count))
                    : Durations.Count > 0 ? Durations[^1].Value : 1;
                TotalDuration = FragmentStart;
                foreach (var duration in Current)
                {
                    uint delta = duration == 0 ? Math.Max(1u, estimated) : duration;
                    AppendRun(Durations, delta);
                    TotalDuration += delta;
                }
                Current.Clear();
            }
        }

        private static readonly HashSet<string> _containers = new() { "moov", "trak", "mdia", "minf", "stbl", "edts", "mvex", "moof", "traf" };

        // Recovery can feed complete fragments straight to a non-seeking demuxer.
        // Never include a partial final sample. No per-frame index is built here.
        internal static long LastCompleteFragment(FileStream fs)
        {
            long length = fs.Length, end = 0, pos = 0;
            byte[] header = new byte[16];
            bool haveMovie = false;
            while (TryReadBoxHeader(fs, pos, length, header, out long size, out string type, out _))
            {
                pos += size;
                if (type == "moov") haveMovie = true;
                if (type != "moof" || !haveMovie) continue;
                if (!TryReadBoxHeader(fs, pos, length, header, out long dataSize, out string dataType, out _)
                    || dataType != "mdat" || BinaryPrimitives.ReadUInt32BigEndian(header) == 0) break;
                pos += dataSize;
                end = pos;
            }
            return end;
        }

        public static LiveMp4? TryBuild(string path)
        {
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            long fileLength = fs.Length;
            long pos = 0;
            byte[] header = new byte[16];
            Box? moov = null;
            Dictionary<uint, Track>? tracks = null;
            long dataStart = -1, dataEnd = -1;

            while (TryReadBoxHeader(fs, pos, fileLength, header, out long size, out string type, out _))
            {
                if (type == "moov")
                {
                    byte[] bytes = ReadAt(fs, pos, size);
                    moov = ParseBoxes(bytes, 0, bytes.Length)[0];
                    tracks = ReadTracks(moov);
                }
                else if (type == "moof" && tracks != null)
                {
                    // Only fragments whose mdat is fully on disk
                    long mdatPos = pos + size;
                    if (!TryReadBoxHeader(fs, mdatPos, fileLength, header, out long mdatSize, out string mdatType, out _) || mdatType != "mdat")
                        break;

                    byte[] moofBytes = ReadAt(fs, pos, size);
                    ParseMoof(ParseBoxes(moofBytes, 0, moofBytes.Length)[0], pos, tracks);
                    if (dataStart < 0) dataStart = pos;
                    dataEnd = mdatPos + mdatSize;
                    pos = dataEnd;
                    continue;
                }
                pos += size;
            }

            if (moov == null || tracks == null || dataStart < 0)
                return null;

            foreach (var track in tracks.Values)
                track.FinishFragment(null);

            uint movieTimescale = ReadMovieTimescale(moov);
            byte[] ftyp = BuildFtyp();
            long dataLength = dataEnd - dataStart;

            var index = BuildMoov(moov, tracks, movieTimescale);
            int headerLength = checked(ftyp.Length + SerializedSize(index) + 16);
            byte[] result = GC.AllocateUninitializedArray<byte>(headerLength);
            ftyp.CopyTo(result, 0);
            WriteBox(index, result.AsMemory(ftyp.Length, headerLength - ftyp.Length - 16), headerLength - dataStart);

            byte[] mdatHeader = new byte[16];
            BinaryPrimitives.WriteUInt32BigEndian(mdatHeader, 1);
            Encoding.ASCII.GetBytes("mdat").CopyTo(mdatHeader, 4);
            BinaryPrimitives.WriteUInt64BigEndian(mdatHeader.AsSpan(8), (ulong)(16 + dataLength));

            mdatHeader.CopyTo(result, headerLength - 16);
            var video = tracks.Values.FirstOrDefault(t => t.IsVideo) ?? tracks.Values.First();
            var duration = TimeSpan.FromSeconds(video.TotalDuration / (double)Math.Max(1u, video.Timescale));
            return new LiveMp4
            {
                SourcePath = path,
                Header = result,
                DataStart = dataStart,
                DataLength = dataLength,
                Duration = duration,
                Export = video.IsVideo
                    ? EmbeddedMetadataService.ExportSource.FromFragments(fs, dataStart, dataLength, duration, tracks.Values.Count(t => t.IsAudio))
                    : null,
            };
        }

        private static bool TryReadBoxHeader(FileStream fs, long pos, long fileLength, byte[] buf, out long size, out string type, out int headerLength)
        {
            size = 0;
            type = "";
            headerLength = 8;
            if (pos + 8 > fileLength) return false;
            fs.Position = pos;
            fs.ReadExactly(buf, 0, 8);
            size = BinaryPrimitives.ReadUInt32BigEndian(buf);
            type = Encoding.ASCII.GetString(buf, 4, 4);
            if (size == 1)
            {
                if (pos + 16 > fileLength) return false;
                fs.ReadExactly(buf, 8, 8);
                size = (long)BinaryPrimitives.ReadUInt64BigEndian(buf.AsSpan(8));
                headerLength = 16;
            }
            // size 0 means "to end of file", which is a box still being written
            return size >= headerLength && size <= fileLength - pos;
        }

        private static byte[] ReadAt(FileStream fs, long pos, long size)
        {
            if (size > 128 * 1024 * 1024) throw new InvalidDataException("MP4 index box too large.");
            byte[] bytes = new byte[size];
            fs.Position = pos;
            fs.ReadExactly(bytes);
            return bytes;
        }

        private static List<Box> ParseBoxes(byte[] buf, int start, int end)
        {
            var boxes = new List<Box>();
            int pos = start;
            while (pos + 8 <= end)
            {
                long size = BinaryPrimitives.ReadUInt32BigEndian(buf.AsSpan(pos));
                string type = Encoding.ASCII.GetString(buf, pos + 4, 4);
                int headerLength = 8;
                if (size == 1)
                {
                    size = (long)BinaryPrimitives.ReadUInt64BigEndian(buf.AsSpan(pos + 8));
                    headerLength = 16;
                }
                else if (size == 0)
                {
                    size = end - pos;
                }
                if (size < headerLength || size > end - pos) break;

                var box = new Box { Type = type };
                if (_containers.Contains(type))
                    box.Children = ParseBoxes(buf, pos + headerLength, (int)(pos + size));
                else
                    box.Data = buf.AsSpan(pos + headerLength, (int)size - headerLength).ToArray();
                boxes.Add(box);
                pos += (int)size;
            }
            return boxes;
        }

        private static byte[] Serialize(Box box)
        {
            byte[] bytes = new byte[SerializedSize(box)];
            WriteBox(box, bytes);
            return bytes;
        }

        private static int SerializedSize(Box box) =>
            checked(8 + (box.Children?.Sum(SerializedSize) ?? box.Data?.Length ?? box.TableSize));

        private static int WriteBox(Box box, Memory<byte> target, long shift = 0)
        {
            int size = 8;
            if (box.Children != null)
            {
                foreach (var child in box.Children)
                    size += WriteBox(child, target[size..], shift);
            }
            else if (box.Data != null)
            {
                box.Data.CopyTo(target[size..]);
                size += box.Data.Length;
            }
            else if (box.WriteTable != null)
            {
                var writer = new BeWriter(target.Slice(size, box.TableSize), shift);
                writer.U32((uint)box.Version << 24);
                box.WriteTable(writer);
                if (writer.Position != box.TableSize) throw new InvalidDataException("Incorrect MP4 table size.");
                size += box.TableSize;
            }
            BinaryPrimitives.WriteUInt32BigEndian(target.Span, (uint)size);
            Encoding.ASCII.GetBytes(box.Type, target.Span.Slice(4, 4));
            return size;
        }

        private static uint U32(byte[] d, int o) => BinaryPrimitives.ReadUInt32BigEndian(d.AsSpan(o));
        private static ulong U64(byte[] d, int o) => BinaryPrimitives.ReadUInt64BigEndian(d.AsSpan(o));

        private static uint ReadMovieTimescale(Box moov)
        {
            byte[] mvhd = moov.Child("mvhd")!.Data!;
            return mvhd[0] == 1 ? U32(mvhd, 20) : U32(mvhd, 12);
        }

        private static Dictionary<uint, Track> ReadTracks(Box moov)
        {
            var tracks = new Dictionary<uint, Track>();
            foreach (var trak in moov.Children!.Where(c => c.Type == "trak"))
            {
                byte[] tkhd = trak.Child("tkhd")!.Data!;
                var mdia = trak.Child("mdia")!;
                byte[] mdhd = mdia.Child("mdhd")!.Data!;
                string handler = Encoding.ASCII.GetString(mdia.Child("hdlr")!.Data!, 8, 4);
                var track = new Track
                {
                    Id = tkhd[0] == 1 ? U32(tkhd, 20) : U32(tkhd, 12),
                    Timescale = mdhd[0] == 1 ? U32(mdhd, 20) : U32(mdhd, 12),
                    IsVideo = handler == "vide",
                    IsAudio = handler == "soun",
                };
                tracks[track.Id] = track;
            }

            foreach (var trex in moov.Child("mvex")?.Children?.Where(c => c.Type == "trex") ?? [])
            {
                byte[] d = trex.Data!;
                if (tracks.TryGetValue(U32(d, 4), out var track))
                {
                    track.TrexDuration = U32(d, 12);
                    track.TrexSize = U32(d, 16);
                    track.TrexFlags = U32(d, 20);
                }
            }
            return tracks;
        }

        private static void ParseMoof(Box moof, long moofStart, Dictionary<uint, Track> tracks)
        {
            foreach (var traf in moof.Children!.Where(c => c.Type == "traf"))
            {
                byte[] tfhd = traf.Child("tfhd")!.Data!;
                uint tfhdFlags = U32(tfhd, 0) & 0xFFFFFF;
                if (!tracks.TryGetValue(U32(tfhd, 4), out var track)) continue;

                int o = 8;
                long baseOffset = moofStart;
                if ((tfhdFlags & 0x1) != 0) { baseOffset = (long)U64(tfhd, o); o += 8; }
                if ((tfhdFlags & 0x2) != 0) o += 4;
                uint defaultDuration = track.TrexDuration, defaultSize = track.TrexSize, defaultFlags = track.TrexFlags;
                if ((tfhdFlags & 0x8) != 0) { defaultDuration = U32(tfhd, o); o += 4; }
                if ((tfhdFlags & 0x10) != 0) { defaultSize = U32(tfhd, o); o += 4; }
                if ((tfhdFlags & 0x20) != 0) { defaultFlags = U32(tfhd, o); }

                byte[]? tfdt = traf.Child("tfdt")?.Data;
                ulong decodeTime = tfdt == null ? track.TotalDuration : tfdt[0] == 1 ? U64(tfdt, 4) : U32(tfdt, 4);

                track.FinishFragment(tfdt == null ? null : decodeTime);
                track.FragmentStart = tfdt == null ? track.TotalDuration : decodeTime;
                long nextOffset = baseOffset;

                foreach (var trun in traf.Children!.Where(c => c.Type == "trun"))
                {
                    byte[] d = trun.Data!;
                    uint flags = U32(d, 0) & 0xFFFFFF;
                    uint count = U32(d, 4);
                    if (count > 5_000_000 || count > int.MaxValue - track.Sizes.Count)
                        throw new InvalidDataException("Invalid MP4 sample count.");
                    o = 8;
                    long offset = nextOffset;
                    if ((flags & 0x1) != 0) { offset = baseOffset + (int)U32(d, o); o += 4; }
                    uint? firstFlags = null;
                    if ((flags & 0x4) != 0) { firstFlags = U32(d, o); o += 4; }

                    long runBytes = 0;
                    for (int i = 0; i < count; i++)
                    {
                        uint duration = defaultDuration, size = defaultSize, sampleFlags = defaultFlags;
                        uint cts = 0;
                        if ((flags & 0x100) != 0) { duration = U32(d, o); o += 4; }
                        if ((flags & 0x200) != 0) { size = U32(d, o); o += 4; }
                        if ((flags & 0x400) != 0) { sampleFlags = U32(d, o); o += 4; }
                        else if (i == 0 && firstFlags.HasValue) sampleFlags = firstFlags.Value;
                        if ((flags & 0x800) != 0) { cts = U32(d, o); o += 4; }

                        track.Sizes.Add(size);
                        track.Current.Add(duration);
                        AppendRun(track.Cts, cts);
                        if (track.IsVideo && (sampleFlags & 0x10000) == 0) track.SyncSamples.Add((uint)track.Sizes.Count);
                        runBytes += size;
                    }
                    if (count > 0) track.Chunks.Add((offset, count));
                    nextOffset = offset + runBytes;
                }
            }
        }

        private static byte[] BuildFtyp()
        {
            var payload = new List<byte>();
            payload.AddRange(Encoding.ASCII.GetBytes("isom"));
            payload.AddRange(new byte[] { 0, 0, 2, 0 });
            payload.AddRange(Encoding.ASCII.GetBytes("isomiso2mp41"));
            return Serialize(new Box { Type = "ftyp", Data = payload.ToArray() });
        }

        private static Box BuildMoov(Box original, Dictionary<uint, Track> tracks, uint movieTimescale)
        {
            ulong movieDuration = 0;
            var children = new List<Box>();
            foreach (var box in original.Children!)
            {
                if (box.Type == "mvex") continue;
                if (box.Type != "trak")
                {
                    children.Add(box);
                    continue;
                }

                byte[] tkhd = box.Child("tkhd")!.Data!;
                var track = tracks[tkhd[0] == 1 ? U32(tkhd, 20) : U32(tkhd, 12)];
                ulong trackMovieDuration = track.TotalDuration * movieTimescale / Math.Max(1u, track.Timescale);
                if (track.IsVideo || movieDuration == 0) movieDuration = Math.Max(movieDuration, trackMovieDuration);
                children.Add(BuildTrak(box, track, movieTimescale, trackMovieDuration));
            }

            var mvhd = children.First(c => c.Type == "mvhd");
            children[children.IndexOf(mvhd)] = new Box { Type = "mvhd", Data = PatchDuration(mvhd.Data!, 16, movieDuration) };
            return new Box { Type = "moov", Children = children };
        }

        // ISO BMFF v1 widens creation time, modification time and duration.
        // 0xffffffff is reserved for an unknown duration, so widen at equality too.
        internal static byte[] PatchDuration(byte[] data, int durationOffset, ulong duration)
        {
            if (data[0] == 0 && duration >= uint.MaxValue)
            {
                byte[] wider = new byte[checked(data.Length + 12)];
                data.AsSpan(0, 4).CopyTo(wider);
                wider[0] = 1;
                BinaryPrimitives.WriteUInt64BigEndian(wider.AsSpan(4), U32(data, 4));
                BinaryPrimitives.WriteUInt64BigEndian(wider.AsSpan(12), U32(data, 8));
                data.AsSpan(12, durationOffset - 12).CopyTo(wider.AsSpan(20));
                BinaryPrimitives.WriteUInt64BigEndian(wider.AsSpan(durationOffset + 8), duration);
                data.AsSpan(durationOffset + 4).CopyTo(wider.AsSpan(durationOffset + 16));
                return wider;
            }
            byte[] copy = (byte[])data.Clone();
            if (copy[0] == 1) BinaryPrimitives.WriteUInt64BigEndian(copy.AsSpan(durationOffset + 8), duration);
            else BinaryPrimitives.WriteUInt32BigEndian(copy.AsSpan(durationOffset), checked((uint)duration));
            return copy;
        }

        private static Box BuildTrak(Box trak, Track track, uint movieTimescale, ulong trackMovieDuration)
        {
            var children = new List<Box>();
            foreach (var box in trak.Children!)
            {
                switch (box.Type)
                {
                    case "tkhd":
                        // v0: flags, ctime, mtime, track_ID, reserved, duration; v1 has 64-bit times
                        children.Add(new Box { Type = "tkhd", Data = PatchDuration(box.Data!, 20, trackMovieDuration) });
                        break;
                    case "edts":
                        children.Add(BuildEdts(box, track, movieTimescale, trackMovieDuration));
                        break;
                    case "mdia":
                        children.Add(BuildMdia(box, track));
                        break;
                    default:
                        children.Add(box);
                        break;
                }
            }
            return new Box { Type = "trak", Children = children };
        }

        private static Box BuildEdts(Box edts, Track track, uint movieTimescale, ulong trackMovieDuration)
        {
            byte[]? elst = edts.Child("elst")?.Data;
            long mediaTime = 0;
            if (elst != null && U32(elst, 4) > 0)
                mediaTime = elst[0] == 1 ? (long)U64(elst, 16) : (int)U32(elst, 12);

            ulong segment = trackMovieDuration;
            if (track.IsAudio && mediaTime > 0)
                segment -= Math.Min(segment, (ulong)mediaTime * movieTimescale / Math.Max(1u, track.Timescale));

            bool wide = segment >= uint.MaxValue || mediaTime is < int.MinValue or > int.MaxValue;
            byte[] data = new byte[wide ? 28 : 20];
            BinaryPrimitives.WriteUInt32BigEndian(data.AsSpan(4), 1);
            if (wide)
            {
                data[0] = 1;
                BinaryPrimitives.WriteUInt64BigEndian(data.AsSpan(8), segment);
                BinaryPrimitives.WriteInt64BigEndian(data.AsSpan(16), mediaTime);
            }
            else
            {
                BinaryPrimitives.WriteUInt32BigEndian(data.AsSpan(8), (uint)segment);
                BinaryPrimitives.WriteInt32BigEndian(data.AsSpan(12), (int)mediaTime);
            }
            BinaryPrimitives.WriteUInt32BigEndian(data.AsSpan(data.Length - 4), 1 << 16);
            return new Box { Type = "edts", Children = [new Box { Type = "elst", Data = data }] };
        }

        private static Box BuildMdia(Box mdia, Track track)
        {
            var children = new List<Box>();
            foreach (var box in mdia.Children!)
            {
                if (box.Type == "mdhd")
                {
                    children.Add(new Box { Type = "mdhd", Data = PatchDuration(box.Data!, 16, track.TotalDuration) });
                }
                else if (box.Type == "minf")
                {
                    var minfChildren = box.Children!
                        .Select(c => c.Type == "stbl" ? BuildStbl(c, track) : c)
                        .ToList();
                    children.Add(new Box { Type = "minf", Children = minfChildren });
                }
                else
                {
                    children.Add(box);
                }
            }
            return new Box { Type = "mdia", Children = children };
        }

        // Boxes write sample tables directly into the final header. No probe moov,
        // table MemoryStreams, or second serialization for the co64 offsets.
        private static Box BuildStbl(Box stbl, Track track)
        {
            var children = new List<Box> { stbl.Child("stsd")! };
            static Box Runs(string type, byte version, List<(uint Count, uint Value)> runs) =>
                Table(type, version, checked(4 + runs.Count * 8), w =>
                {
                    w.U32((uint)runs.Count);
                    foreach (var (count, value) in runs) { w.U32(count); w.U32(value); }
                });
            children.Add(Runs("stts", 0, track.Durations));
            if (track.Cts.Count > 1 || track.Cts.Count > 0 && track.Cts[0].Value != 0)
                children.Add(Runs("ctts", 1, track.Cts));

            if (track.IsVideo && track.SyncSamples.Count < track.Sizes.Count)
                children.Add(Table("stss", 0, checked(4 + track.SyncSamples.Count * 4), w =>
                {
                    w.U32((uint)track.SyncSamples.Count);
                    foreach (uint sample in track.SyncSamples) w.U32(sample);
                }));

            // One chunk per trun. Only emit a row when the samples per chunk change.
            int changes = 0;
            for (int i = 0; i < track.Chunks.Count; i++)
                if (i == 0 || track.Chunks[i - 1].Count != track.Chunks[i].Count) changes++;
            children.Add(Table("stsc", 0, checked(4 + changes * 12), w =>
            {
                w.U32((uint)changes);
                for (int i = 0; i < track.Chunks.Count; i++)
                {
                    uint samples = track.Chunks[i].Count;
                    if (i > 0 && samples == track.Chunks[i - 1].Count) continue;
                    w.U32((uint)i + 1); w.U32(samples); w.U32(1);
                }
            }));

            uint fixedSize = track.Sizes.FixedSize;
            children.Add(Table("stsz", 0, checked(8 + (fixedSize != 0 ? 0 : track.Sizes.Count * 4)), w =>
            {
                w.U32(fixedSize);
                w.U32((uint)track.Sizes.Count);
                if (fixedSize == 0) track.Sizes.WriteTo(w);
            }));
            children.Add(Table("co64", 0, checked(4 + track.Chunks.Count * 8), w =>
            {
                w.U32((uint)track.Chunks.Count);
                foreach (var (offset, _) in track.Chunks) w.U64(checked((ulong)(offset + w.OffsetShift)));
            }));
            return new Box { Type = "stbl", Children = children };
        }

        private sealed class BeWriter(Memory<byte> buffer, long shift)
        {
            public long OffsetShift => shift;
            public int Position { get; private set; }
            public void U32(uint value)
            {
                BinaryPrimitives.WriteUInt32BigEndian(buffer.Span[Position..], value);
                Position += 4;
            }
            public void U64(ulong value)
            {
                BinaryPrimitives.WriteUInt64BigEndian(buffer.Span[Position..], value);
                Position += 8;
            }
        }

        private static Box Table(string type, byte version, int bytes, Action<BeWriter> write) =>
            new() { Type = type, TableSize = checked(4 + bytes), Version = version, WriteTable = write };
    }
}
