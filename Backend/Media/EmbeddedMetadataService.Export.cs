using System.Buffers.Binary;

namespace Segra.Backend.Media;

internal static partial class EmbeddedMetadataService
{
    internal sealed record ExportSource(string Identity, double MovieSeconds, double VideoSeconds, int AudioTracks)
    {
        private sealed record Fragments(long Start, long Length, VideoFile.FileKey? Key);
        private Fragments? Live { get; init; }

        // A Hybrid MP4 is still growing. Bind the export to the exact complete
        // fragments the player indexed, without trusting the unfinished moov.
        internal static ExportSource FromFragments(FileStream file, long start, long length, TimeSpan duration, int audio) =>
            new(VideoFile.SampleRange(file, start, length), duration.TotalSeconds, duration.TotalSeconds, audio)
            {
                Live = new(start, length, VideoFile.ReadKey(file))
            };

        internal void Verify(string path)
        {
            if (Live is { } view)
            {
                using var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                if (VideoFile.ReadKey(file) == view.Key && VideoFile.SampleRange(file, view.Start, view.Length) == Identity)
                    return;
            }
            else if (ReadExportSource(path, Identity) == this) return;
            throw new IOException("The source changed during export. Review the segment times and try again.");
        }

        internal void CheckSelection(double start, double end, double? selectedDuration = null)
        {
            // The movie can outlast the video by an audio packet. Allow normal
            // rounding at the end, never a selection starting past the last frame.
            if (!double.IsFinite(start) || !double.IsFinite(end) || start < 0 || end <= start ||
                start >= VideoSeconds || end > VideoSeconds + 0.05 ||
                selectedDuration is double known && (!double.IsFinite(known) || Math.Abs(known - MovieSeconds) > 0.05))
                throw new InvalidDataException("The video length changed or the selection is outside the video. Review the segment times before exporting.");
        }
    }

    // Sample the media and read just the presentation clocks and track types.
    // Avoid loading a multi-day recording's sample tables to check a short cut.
    internal static ExportSource ReadExportSource(string path, string? expectedIdentity)
    {
        using var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        var top = ScanTopLevel(file);
        string? identity = MediaIdentity(file, top);
        if (identity == null || (!string.IsNullOrEmpty(expectedIdentity) && identity != expectedIdentity))
            throw new InvalidDataException("The source video changed. Refresh the library and review the selection.");
        List<TopBox> Children(TopBox box) =>
            ReadDirectory(file, box.PayloadStart, box.Offset + box.Size, 256) ?? throw new InvalidDataException("Invalid MP4 index.");
        void Read(TopBox box, Span<byte> data)
        {
            if (box.PayloadLength < data.Length) throw new InvalidDataException("Invalid MP4 track header.");
            file.Position = box.PayloadStart;
            file.ReadExactly(data);
        }

        var movie = Children(top!.First(b => b.Type == "moov"));
        var mvhd = movie.FirstOrDefault(b => b.Type == "mvhd");
        double duration = MovieSeconds(file, mvhd);
        Span<byte> header = stackalloc byte[36];
        Read(mvhd, header[..24]);
        uint scale = BinaryPrimitives.ReadUInt32BigEndian(header[(header[0] == 1 ? 20 : 12)..]);
        int audio = 0;
        double? video = null;
        foreach (var track in movie.Where(b => b.Type == "trak"))
        {
            var boxes = Children(track);
            var media = boxes.FirstOrDefault(b => b.Type == "mdia");
            if (media.Size == 0) continue;
            Read(Children(media).FirstOrDefault(b => b.Type == "hdlr"), header[..12]);
            if (header[8..12].SequenceEqual("soun"u8)) audio++;
            if (video != null || !header[8..12].SequenceEqual("vide"u8)) continue;
            Read(boxes.FirstOrDefault(b => b.Type == "tkhd"), header);
            bool v1 = header[0] == 1;
            ulong ticks = v1 ? BinaryPrimitives.ReadUInt64BigEndian(header[28..]) : BinaryPrimitives.ReadUInt32BigEndian(header[20..]);
            video = ticks == 0 || ticks == (v1 ? ulong.MaxValue : uint.MaxValue) ? duration : Math.Min(duration, (double)ticks / scale);
        }
        if (duration <= 0 || video is not > 0) throw new InvalidDataException("Cannot verify the video duration. Check the source before exporting.");
        return new(identity, duration, video.Value, audio);
    }
}
