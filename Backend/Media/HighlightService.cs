using Serilog;
using Segra.Backend.App;
using Segra.Backend.Core;
using Segra.Backend.Shared;
using System.Globalization;
using Segra.Backend.Core.Models;
using Segra.Backend.Games;
using Segra.Backend.Windows.Storage;

namespace Segra.Backend.Media
{
    /// <summary>
    /// Service for creating highlight videos from bookmarks using fast stream copy.
    /// </summary>
    public static class HighlightService
    {
        /// <summary>
        /// Creates a highlight video from all highlight-worthy bookmarks (Kill, Goal, etc.).
        /// Uses stream copy for fast extraction without re-encoding.
        /// </summary>
        public static async Task CreateHighlightFromBookmarks(string contentId, Action<int, string>? progressCallback = null)
        {
            try
            {
                Log.Information($"Starting highlight creation for: {contentId}");

                Content? content = AppState.Instance.Content.FirstOrDefault(x => x.Id == contentId);
                if (content == null)
                {
                    Log.Warning($"No content found matching id: {contentId}");
                    return;
                }

                using var input = VideoAccess.TryExport("FFmpeg · exporting highlights", content.FilePath);
                if (input == null)
                {
                    progressCallback?.Invoke(-1, "The video is being changed");
                    return;
                }
                List<Bookmark> highlightBookmarks = content.GetBookmarks()
                    .Where(b => b.Type.IncludeInHighlight())
                    .OrderBy(b => b.Time)
                    .ToList();

                if (highlightBookmarks.Count == 0)
                {
                    Log.Information($"No highlight bookmarks found for: {content.FileName}");
                    progressCallback?.Invoke(-1, "No highlight moments found in this session");
                    return;
                }

                Log.Information($"Found {highlightBookmarks.Count} bookmarks to include in highlight");
                progressCallback?.Invoke(5, $"Found {highlightBookmarks.Count} moments");

                var (paddingBefore, paddingAfter) = GameSettingsService.ResolveHighlightPadding(content.GameExePath);
                var segments = highlightBookmarks.Select(b => new TimeSegment
                {
                    StartTime = Math.Max(0, b.Time.TotalSeconds - paddingBefore),
                    EndTime = content.Duration > TimeSpan.Zero
                        ? Math.Min(content.Duration.TotalSeconds, b.Time.TotalSeconds + paddingAfter)
                        : b.Time.TotalSeconds + paddingAfter
                }).Where(s => s.EndTime > s.StartTime).ToList();

                var mergedSegments = MergeOverlappingSegments(segments);
                Log.Information($"Merged {segments.Count} segments into {mergedSegments.Count} clips");

                string videoFolder = Settings.Instance.ContentFolder;
                // Input files are organized by game
                string inputGameFolder = StorageService.SanitizeGameNameForFolder(content.Game ?? "Unknown");
                string inputFolderName = FolderNames.GetVideoFolderName(content.Type);
                string inputFilePath = File.Exists(content.FilePath) ? content.FilePath : PathUtils.Combine(videoFolder, inputFolderName, inputGameFolder, $"{content.FileName}.mp4");

                if (!File.Exists(inputFilePath))
                {
                    Log.Error($"Input video file not found: {inputFilePath}");
                    progressCallback?.Invoke(-1, "Source video not found");
                    return;
                }

                string outputFolder = StorageService.GetOutputFolder(PathUtils.Combine(videoFolder, FolderNames.Highlights), content.Game);
                Directory.CreateDirectory(outputFolder);

                string outputFileName = $"{DateTime.Now:yyyy-MM-dd_HH-mm-ss}.mp4";
                string requested = PathUtils.Combine(outputFolder, outputFileName);
                using var staged = new PendingVideo(requested);

                progressCallback?.Invoke(10, "Extracting clips...");

                // Extract and concatenate segments using stream copy - preserve source audio track names
                var sourceBookmarks = content.GetBookmarks();
                var excerpts = new List<SourceExcerpt>();
                var events = new List<Bookmark>();
                bool success = await ExtractAndConcatenateSegments(
                    inputFilePath,
                    staged.TemporaryPath,
                    mergedSegments,
                    (progress, message) => progressCallback?.Invoke(10 + (int)(progress * 80), message),
                    content.AudioTrackNames,
                    (origin, duration, offset, _) =>
                    {
                        double start = Math.Max(0, origin);
                        double end = origin + duration;
                        if (content.Duration > TimeSpan.Zero) end = Math.Min(end, content.Duration.TotalSeconds);
                        if (end <= start) return;
                        double outputOffset = offset + start - origin;
                        excerpts.Add(new(content.Id, start, end, outputOffset));
                        events.AddRange(ClipBookmarks.InRange(sourceBookmarks, TimeSpan.FromSeconds(start),
                            TimeSpan.FromSeconds(end), TimeSpan.FromSeconds(outputOffset)));
                    },
                    workingDirectory: videoFolder
                );

                if (!success || !File.Exists(staged.TemporaryPath))
                {
                    Log.Error("Failed to create highlight video");
                    progressCallback?.Invoke(-1, "Failed to create highlight");
                    return;
                }

                // Ensure the output is fully flushed (matters for network drives) before reading it back.
                await GeneralUtils.EnsureFileReady(staged.TemporaryPath);
                await PendingVideo.Validate(staged.TemporaryPath, audioTracks: await PendingVideo.AudioTracks(inputFilePath), decode: false);
                string outputFilePath = staged.PublishUnique(requested);

                progressCallback?.Invoke(92, "Creating metadata...");

                // Create metadata, thumbnail, and waveform.
                // Highlights use stream-copy extract+concat, so they preserve the source's audio tracks.
                string? highlightId = await ContentService.CreateMetadataFile(outputFilePath, Content.ContentType.Highlight, content.Game!, events.OrderBy(b => b.Time).ToList(), content.Title, igdbId: content.IgdbId, audioTrackNames: content.AudioTrackNames, audioTrackTypes: content.AudioTrackTypes, gameExePath: content.GameExePath, sourceExcerpts: excerpts);
                await PendingVideo.ReadPublished(outputFilePath, Content.ContentType.Highlight, highlightId);

                progressCallback?.Invoke(95, "Creating thumbnail...");
                await ContentService.CreateThumbnail(outputFilePath, Content.ContentType.Highlight, highlightId);

                progressCallback?.Invoke(98, "Creating waveform...");
                ContentService.QueueWaveform(outputFilePath, Content.ContentType.Highlight, highlightId);

                // Load silently then await the state send before "Done" removes the loading card, so the
                // highlight is on screen first (avoids a skeleton-removed-before-content flicker).
                await SettingsService.LoadContentFromFolderIntoState(sendToFrontend: false);
                await MessageService.SendStateToFrontend("Highlight created");

                progressCallback?.Invoke(100, "Done");
                input.MarkPublished();
                Log.Information($"Highlight created successfully: {outputFilePath}");
            }
            catch (Exception ex)
            {
                Log.Error(ex, $"Error creating highlight for {contentId}");
                progressCallback?.Invoke(-1, $"Error: {ex.Message}");
            }
        }

        /// <summary>
        /// Extracts multiple segments from a video and concatenates them using stream copy.
        /// This is a fast operation as it doesn't re-encode the video.
        /// </summary>
        /// <param name="inputFilePath">Path to the source video file</param>
        /// <param name="outputFilePath">Path for the output video file</param>
        /// <param name="segments">List of time segments to extract</param>
        /// <param name="progressCallback">Optional callback for progress updates (0.0 to 1.0)</param>
        /// <returns>True if successful, false otherwise</returns>
        public static async Task<bool> ExtractAndConcatenateSegments(
            string inputFilePath,
            string outputFilePath,
            List<TimeSegment> segments,
            Action<double, string>? progressCallback = null,
            List<string>? audioTrackNames = null,
            Action<double, double, double, double>? onExtractedRange = null,
            string? workingDirectory = null,
            bool throwOnError = false,
            CancellationToken cancellationToken = default)
        {
            if (!FFmpegService.FFmpegExists())
            {
                Log.Error($"FFmpeg executable not found");
                return false;
            }

            if (segments.Count == 0)
            {
                Log.Warning("No segments provided for extraction");
                return false;
            }

            List<string> tempFiles = new();
            var concatLines = new List<string>();
            double outputOffset = 0;
            string? concatFilePath = null;
            bool outputExisted = File.Exists(outputFilePath);
            bool succeeded = false;

            try
            {
                double totalDuration = segments.Sum(s => s.EndTime - s.StartTime);
                double processedDuration = 0;
                // Joining copies the retained footage a second time.
                double totalWork = totalDuration * (segments.Count > 1 ? 2 : 1);
                Task Copy(List<string> args, double offset, double length, string stage) =>
                    progressCallback == null ? FFmpegService.RunSimple(args, cancellationToken: cancellationToken)
                        : FFmpegService.RunWithTimeProgress(args, seconds =>
                            progressCallback((offset + Math.Clamp(seconds, 0, length)) / totalWork, stage), cancellationToken);

                // Extract each segment to a temp file using stream copy
                for (int i = 0; i < segments.Count; i++)
                {
                    var segment = segments[i];
                    string tempFile = PathUtils.Combine(workingDirectory ?? Path.GetTempPath(), $".rembobine-highlight-{Guid.NewGuid():N}.partial");
                    tempFiles.Add(tempFile);
                    double segmentDuration = segment.EndTime - segment.StartTime;

                    cancellationToken.ThrowIfCancellationRequested();
                    string stage = $"Extracting clip {i + 1} of {segments.Count}";
                    progressCallback?.Invoke(processedDuration / totalWork, stage);

                    var arguments = new List<string>
                    {
                        "-y",
                        "-ss", segment.StartTime.ToString(CultureInfo.InvariantCulture),
                        "-t", segmentDuration.ToString(CultureInfo.InvariantCulture),
                        "-i", inputFilePath,
                        "-map", "0",
                        // Leave out the embedded chapter track, it breaks the concat
                        "-map", "-0:d",
                        "-map_chapters", "-1",
                        "-c", "copy",
                        "-avoid_negative_ts", "make_zero",
                    };
                    // Preserve OBS track names (trak/udta/name) which ffmpeg's stream copy drops by default.
                    if (audioTrackNames != null)
                    {
                        for (int t = 0; t < audioTrackNames.Count; t++)
                        {
                            var name = audioTrackNames[t];
                            if (!string.IsNullOrWhiteSpace(name))
                            {
                                arguments.Add($"-metadata:s:a:{t}");
                                arguments.Add($"title={name}");
                            }
                        }
                    }
                    arguments.AddRange(["-f", "mp4", tempFile]);

                    await Copy(arguments, processedDuration, segmentDuration, stage);

                    if (!File.Exists(tempFile))
                    {
                        Log.Error($"Failed to extract segment {i + 1}");
                        return false;
                    }

                    concatLines.Add(FFmpegService.BuildConcatListLine(tempFile));
                    if (onExtractedRange != null)
                    {
                        // A stream copy starts at the preceding keyframe. Locate the same packet in
                        // the input and output to account for preroll and the MP4 timestamp shift.
                        double sourcePts = await FirstVideoPacketTime(inputFilePath, segment.StartTime);
                        double outputPts = await FirstVideoPacketTime(tempFile, 0);
                        double length = (await FFmpegService.GetVideoDuration(tempFile)).TotalSeconds;
                        if (length <= 0) throw new InvalidDataException("Could not read highlight segment duration");
                        onExtractedRange(sourcePts - outputPts, length, outputOffset, sourcePts);
                        concatLines.Add(FormattableString.Invariant($"duration {length:F7}"));
                        outputOffset += length;
                    }
                    processedDuration += segmentDuration;
                }

                if (tempFiles.Count == 0)
                {
                    Log.Error("No segments were successfully extracted");
                    return false;
                }

                // If only one segment, just move it to output
                if (tempFiles.Count == 1)
                {
                    File.Move(tempFiles[0], outputFilePath, overwrite: true);
                    tempFiles.Clear();
                    progressCallback?.Invoke(1, "Done");
                    succeeded = true;
                    return true;
                }

                concatFilePath = PathUtils.Combine(workingDirectory ?? Path.GetTempPath(), $"highlight_concat_{Guid.NewGuid()}.txt");
                await File.WriteAllLinesAsync(concatFilePath, concatLines);

                var concatArguments = new List<string>
                {
                    "-y",
                    "-f", "concat",
                    "-safe", "0",
                    "-i", concatFilePath,
                    "-map", "0",
                    "-c", "copy",
                    "-movflags", "+faststart",
                };
                if (audioTrackNames != null)
                {
                    for (int t = 0; t < audioTrackNames.Count; t++)
                    {
                        var name = audioTrackNames[t];
                        if (!string.IsNullOrWhiteSpace(name))
                        {
                            concatArguments.Add($"-metadata:s:a:{t}");
                            concatArguments.Add($"title={name}");
                        }
                    }
                }
                concatArguments.AddRange(["-f", "mp4", outputFilePath]);
                await Copy(concatArguments, totalDuration, totalDuration, "Combining clips...");

                progressCallback?.Invoke(1.0, "Done");
                succeeded = File.Exists(outputFilePath);
                return succeeded;
            }
            catch (FFmpegException ffEx) when (!throwOnError)
            {
                Log.Error(ffEx, "Error extracting and concatenating segments");
                _ = MessageService.ShowModal(
                    "Highlight creation failed",
                    FFmpegErrors.DescribeForUser(ffEx),
                    "error");
                return false;
            }
            catch (Exception ex) when (!throwOnError)
            {
                Log.Error(ex, "Error extracting and concatenating segments");
                return false;
            }
            finally
            {
                foreach (var tempFile in tempFiles)
                {
                    try { File.Delete(tempFile); }
                    catch { /* ignore cleanup errors */ }
                }

                if (!string.IsNullOrEmpty(concatFilePath))
                {
                    try { File.Delete(concatFilePath); }
                    catch { /* ignore cleanup errors */ }
                }

                if (!succeeded && !outputExisted)
                {
                    try { File.Delete(outputFilePath); }
                    catch { /* ignore cleanup errors */ }
                }
            }
        }

        private static async Task<double> FirstVideoPacketTime(string filePath, double seek)
        {
            var args = new List<string> { "-loglevel", "error", "-copyts", "-start_at_zero" };
            if (seek > 0) args.AddRange(["-ss", seek.ToString(CultureInfo.InvariantCulture)]);
            args.AddRange(["-i", filePath, "-map", "0:v:0", "-frames:v", "1", "-c", "copy",
                "-avoid_negative_ts", "disabled", "-f", "framecrc", "pipe:1"]);
            string output = System.Text.Encoding.ASCII.GetString(await FFmpegService.RunAndCaptureOutput(args));
            var lines = output.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
            var timeBase = lines.First(l => l.StartsWith("#tb 0: ", StringComparison.Ordinal))[7..].Split('/');
            var packet = lines.First(l => l[0] != '#').Split(',');
            return double.Parse(packet[2], CultureInfo.InvariantCulture) *
                double.Parse(timeBase[0], CultureInfo.InvariantCulture) / double.Parse(timeBase[1], CultureInfo.InvariantCulture);
        }

        /// <summary>
        /// Merges overlapping time segments into continuous segments.
        /// </summary>
        private static List<TimeSegment> MergeOverlappingSegments(List<TimeSegment> segments)
        {
            if (segments.Count == 0) return [];

            var sorted = segments.OrderBy(s => s.StartTime).ToList();
            var merged = new List<TimeSegment>();

            var current = new TimeSegment
            {
                StartTime = sorted[0].StartTime,
                EndTime = sorted[0].EndTime
            };

            for (int i = 1; i < sorted.Count; i++)
            {
                var next = sorted[i];

                // Check if segments overlap or are adjacent
                if (current.EndTime >= next.StartTime)
                {
                    // Extend current segment
                    current.EndTime = Math.Max(current.EndTime, next.EndTime);
                }
                else
                {
                    // No overlap, save current and start new
                    merged.Add(current);
                    current = new TimeSegment
                    {
                        StartTime = next.StartTime,
                        EndTime = next.EndTime
                    };
                }
            }

            merged.Add(current);
            return merged;
        }
    }

    /// <summary>
    /// Represents a time segment in a video.
    /// </summary>
    public class TimeSegment
    {
        public double StartTime { get; set; }
        public double EndTime { get; set; }
    }
}
