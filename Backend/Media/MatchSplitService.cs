using Serilog;
using Segra.Backend.App;
using System.Globalization;
using System.Runtime.CompilerServices;
using Segra.Backend.Core;
using Segra.Backend.Core.Models;
using Segra.Backend.Games;
using Segra.Backend.Shared;
using Segra.Backend.Recorder;
using Segra.Backend.Windows.Storage;
using static Segra.Backend.Shared.GeneralUtils;

namespace Segra.Backend.Media
{
    // Turns a finished session recording into one session per match
    internal static class MatchSplitService
    {
        private static readonly TimeSpan PaddingBefore = TimeSpan.FromSeconds(10);
        private static readonly TimeSpan PaddingAfter = TimeSpan.FromSeconds(15);
        // Copying a single match isn't worth it for a few minutes of menus
        private static readonly TimeSpan MinTrimForSingleMatch = TimeSpan.FromMinutes(3);
        // In-progress cuts use private, individually owned files. No directory-wide cleanup.

        private sealed record Part(GameMatch Match, TimeSpan Start, TimeSpan End)
        {
            public string? FilePath { get; set; }
            public PendingVideo? Video { get; set; }
            public PendingVideo? Camera { get; set; }
            public WebcamLayer? Webcam { get; set; }
            // Where the cut file really starts, since a stream copy starts at the keyframe before Start
            public TimeSpan Origin { get; set; }

            public bool Contains(TimeSpan time) => time >= Start && time <= End;

            public Bookmark? MapBookmark(Bookmark bookmark)
            {
                if (bookmark.Type is not (BookmarkType.ClipSaved or BookmarkType.ReplaySaved) || bookmark.ClipStart is not TimeSpan clipStart)
                    return Contains(bookmark.Time) ? bookmark.AtTime(Max(TimeSpan.Zero, bookmark.Time - Origin)) : null;

                var start = Max(clipStart, Origin);
                var end = Min(bookmark.Time, End);
                if (end <= start) return null;
                var mapped = bookmark.AtTime(end - Origin);
                mapped.ClipStart = start - Origin;
                mapped.ClipOffset += (start - clipStart).TotalSeconds;
                return mapped;
            }
        }

        public sealed record SplitSession(string Id, List<Bookmark> Bookmarks);

        /// <summary>
        /// Saves each match as its own session and deletes the recording. Returns the new sessions, or null when
        /// the recording should be saved whole instead. keepOnlyBookmarked drops matches without a manual bookmark.
        /// </summary>
        public static async Task<List<SplitSession>?> SplitAsync(Recording session, string filePath, WebcamLayer? webcam, int? igdbId, bool keepOnlyBookmarked)
        {
            if (session.GetFiles().Count > 1)
                return await SaveSplitFilesAsync(session, igdbId, keepOnlyBookmarked, includeCurrent: true);

            return await SplitFileAsync(session, filePath, TimeSpan.Zero, session.GetMatches(), session.GetBookmarks(), webcam, igdbId, keepOnlyBookmarked);
        }

        // How far the files of a split recording have been saved
        private sealed class SplitProgress
        {
            public readonly SemaphoreSlim Lock = new(1, 1);
            public int SavedFiles;
            // Fall back to the measured duration only if a split had no timestamp.
            public TimeSpan NextStart;
        }

        private static readonly ConditionalWeakTable<Recording, SplitProgress> _progress = new();

        /// <summary>
        /// Saves the file the recording just finished writing after a split, while it keeps recording.
        /// </summary>
        public static void SaveFinishedFile(Recording session, bool keepOnlyBookmarked)
        {
            var work = BackgroundWork.Begin();
            _ = Task.Run(async () =>
            {
                using (work)
                {
                    try
                    {
                        int? igdbId = !string.IsNullOrEmpty(session.ExePath) ? GameUtils.GetIgdbIdFromExePath(session.ExePath) : null;
                        var saved = await SaveSplitFilesAsync(session, igdbId, keepOnlyBookmarked, includeCurrent: false);
                        if (saved.Count == 0)
                            return;
                        await SettingsService.LoadContentFromFolderIntoState(false);
                        CreateHighlights(saved);
                    }
                    catch (Exception ex)
                    {
                        Log.Error(ex, "Failed to save the finished recording file");
                    }
                }
            });
        }

        public static void CreateHighlights(IEnumerable<SplitSession> sessions)
        {
            if (!Settings.Instance.EnableAi || !Settings.Instance.AutoGenerateHighlights)
                return;
            foreach (var saved in sessions.Where(s => s.Bookmarks.Any(b => b.Type.IncludeInHighlight())))
                _ = AiService.CreateHighlight(saved.Id);
        }

        /// <summary>
        /// Deletes the files of a discarded recording that weren't saved while it was recording.
        /// </summary>
        public static async Task DiscardUnsavedFilesAsync(Recording session)
        {
            var progress = _progress.GetOrCreateValue(session);
            await progress.Lock.WaitAsync();
            try
            {
                var files = session.GetFiles();
                for (int i = progress.SavedFiles; i < files.Count; i++)
                    DeleteOriginal(files[i].Path, i == 0 && session.Webcam is { Failed: false } camera ? camera.FilePath : null);
                progress.SavedFiles = files.Count;
            }
            finally
            {
                progress.Lock.Release();
            }
        }

        // For a recording that is split at match ends: each file becomes a session, and only a file that still holds
        // several matches or long menus before its match is cut further. The file being written is left for later
        // unless includeCurrent is set.
        private static async Task<List<SplitSession>> SaveSplitFilesAsync(Recording session, int? igdbId, bool keepOnlyBookmarked, bool includeCurrent)
        {
            var progress = _progress.GetOrCreateValue(session);
            await progress.Lock.WaitAsync();
            try
            {
                var files = session.GetFiles();
                int count = includeCurrent ? files.Count : files.Count - 1;
                var saved = new List<SplitSession>();
                for (; progress.SavedFiles < count; progress.SavedFiles++)
                {
                    int i = progress.SavedFiles;
                    // Where the next file starts by the clock, for when this one can't be measured
                    TimeSpan? nextStart = i + 1 < files.Count ? files[i + 1].Start : null;
                    // Keep the same origin used by the live player and its links.
                    TimeSpan start = files[i].Start > TimeSpan.Zero ? files[i].Start : progress.NextStart;
                    progress.NextStart = await SaveSplitFileAsync(session, files[i].Path, start, nextStart, igdbId, keepOnlyBookmarked, saved);
                }
                return saved;
            }
            finally
            {
                progress.Lock.Release();
            }
        }

        // Saves one file of a split recording into saved and returns where the next file starts
        private static async Task<TimeSpan> SaveSplitFileAsync(Recording session, string file, TimeSpan fileStart, TimeSpan? nextStart, int? igdbId, bool keepOnlyBookmarked, List<SplitSession> saved)
        {
            Log.Information($"Saving {file}");
            bool splitIntoMatches = session.SplitIntoMatches;
            if (!File.Exists(file))
            {
                Log.Warning($"Split file {file} is missing");
                return nextStart ?? fileStart;
            }
            await EnsureFileReady(file);
            await session.PendingLinksAsync();
            List<GameMatch> allMatches = session.GetMatches();
            List<Bookmark> allBookmarks = session.GetBookmarks();
            TimeSpan duration = await FFmpegService.GetVideoDuration(file);
            if (duration <= TimeSpan.Zero)
            {
                Log.Warning($"Could not read the length of {file}, saving it without matches");
                var unplacedBookmarks = allBookmarks.Select(b => b.ForFile(fileStart, nextStart)).OfType<Bookmark>().ToList();
                if (await SaveWholeAsync(session, file, fileStart, nextStart ?? fileStart, unplacedBookmarks, [], igdbId) is SplitSession unplaced)
                    saved.Add(unplaced);
                return nextStart ?? fileStart;
            }

            TimeSpan offset = fileStart;
            TimeSpan fileEnd = fileStart + duration;
            List<GameMatch> matches = allMatches
                .Where(m => m.EndTime > offset && m.StartTime < fileEnd)
                .Select(m =>
                {
                    var shifted = m.Shifted(-offset);
                    shifted.StartTime = Max(TimeSpan.Zero, shifted.StartTime);
                    shifted.EndTime = Min(duration, shifted.EndTime);
                    return shifted;
                })
                .ToList();
            // A point belongs to the file which was current when it was
            // created. Ranges can straddle the split and belong to both.
            List<Bookmark> bookmarks = allBookmarks
                .Select(b => b.ForFile(offset, nextStart ?? fileEnd))
                .OfType<Bookmark>()
                .ToList();
            foreach (var b in bookmarks)
            {
                if (b.Time > duration) b.Time = duration;
                if (b.ClipStart > duration) b.ClipStart = duration;
            }
            bool hasManualBookmark = bookmarks.Any(b => b.Type == BookmarkType.Manual);

            // Menus between matches, or a file without the manual bookmark it needs to be kept
            if ((splitIntoMatches && matches.Count == 0 && !hasManualBookmark) || (keepOnlyBookmarked && !hasManualBookmark))
            {
                Log.Information($"Deleting {file}: {(matches.Count == 0 ? "no match in it" : "no manual bookmark")}");
                DeleteOriginal(file, null);
                return fileEnd;
            }

            if (splitIntoMatches && matches.Count > 0
                && await SplitFileAsync(session, file, offset, matches, bookmarks, null, igdbId, keepOnlyBookmarked) is { } parts)
            {
                saved.AddRange(parts);
                return fileEnd;
            }

            if (await SaveWholeAsync(session, file, offset, fileEnd, bookmarks, matches, igdbId) is SplitSession whole)
                saved.Add(whole);
            return fileEnd;
        }

        private static async Task<SplitSession?> SaveWholeAsync(Recording session, string file, TimeSpan offset, TimeSpan end, List<Bookmark> bookmarks, List<GameMatch> matches, int? igdbId)
        {
            string? id = await ContentService.CreateMetadataFile(file, Content.ContentType.Session, session.Game, bookmarks,
                createdAt: session.StartTime + end, igdbId: igdbId, audioTrackNames: session.AudioTrackNames, audioTrackTypes: session.AudioTrackTypes,
                gameExePath: session.ExePath, matches: matches.Count > 0 ? matches : null,
                recordingStartedAt: session.StartTime.ToUniversalTime() + offset, finalizedRecording: true);
            try
            {
                var published = await PendingVideo.ReadPublished(file, Content.ContentType.Session, id);
                await ContentService.CreateThumbnail(file, Content.ContentType.Session, published.Id);
                ContentService.QueueWaveform(file, Content.ContentType.Session, published.Id);
                return new SplitSession(published.Id, bookmarks);
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Could not confirm split session details for {Path}", file);
                InterruptedRecording.KeepSession(session, file, offset, end > offset ? end : null, null, "Could not verify split file details.");
                return null;
            }
        }

        // Matches and bookmarks are relative to the file, which starts at fileStart in the recording
        private static async Task<List<SplitSession>?> SplitFileAsync(Recording session, string filePath, TimeSpan fileStart, List<GameMatch> matches, List<Bookmark> bookmarks, WebcamLayer? webcam, int? igdbId, bool keepOnlyBookmarked)
        {
            if (matches.Count == 0)
                return null;

            TimeSpan duration = await FFmpegService.GetVideoDuration(filePath);
            if (duration <= TimeSpan.Zero)
            {
                Log.Warning($"Could not read the length of {filePath}, keeping the session whole");
                return null;
            }

            var parts = matches
                .OrderBy(m => m.StartTime)
                .Select(m => new Part(m, Max(TimeSpan.Zero, m.StartTime - PaddingBefore), Min(duration, m.EndTime + PaddingAfter)))
                .Where(p => p.End > p.Start)
                .ToList();
            if (parts.Count == 0)
                return null;

            var manualBookmarks = bookmarks.Where(b => b.Type == BookmarkType.Manual).ToList();
            if (manualBookmarks.Any(b => !parts.Any(p => p.Contains(b.Time))))
            {
                Log.Information("Keeping the session whole: a manual bookmark is outside every match");
                return null;
            }

            if (keepOnlyBookmarked)
            {
                parts = parts.Where(p => manualBookmarks.Any(b => p.Contains(b.Time))).ToList();
                if (parts.Count == 0)
                    return null;
            }

            // Use an independently verified output even for one match. Trimming the only
            // copy in place would make a failed metadata write or damaged tail irreversible.
            var sourceStamp = VideoFile.Inspect(filePath);
            if (sourceStamp == null || LibraryVideoIndex.ReadIdentity(filePath) == null ||
                EmbeddedMetadataService.IsUnfinishedFragmented(filePath)) return null;
            var cameraStamp = webcam == null ? null : VideoFile.Inspect(webcam.FilePath);
            if (webcam != null && cameraStamp == null) return null;

            TimeSpan kept = TimeSpan.FromSeconds(parts.Sum(p => (p.End - p.Start).TotalSeconds));
            if (matches.Count == 1 && duration - kept < MinTrimForSingleMatch)
            {
                Log.Information($"Keeping the session whole: splitting would only trim {(int)(duration - kept).TotalSeconds} s");
                return null;
            }

            double keptFraction = kept.TotalSeconds / duration.TotalSeconds;
            long sourceBytes = new FileInfo(filePath).Length + (webcam != null && File.Exists(webcam.FilePath) ? new FileInfo(webcam.FilePath).Length : 0);
            long neededBytes = (long)(sourceBytes * keptFraction) + 100L * 1024 * 1024;
            if (StorageService.GetContentDriveFreeBytes() is long freeBytes && freeBytes < neededBytes)
            {
                Log.Warning($"Not enough free space to split the session into matches ({neededBytes / 1e9:F1} GB needed), keeping it whole");
                return null;
            }

            Log.Information($"Splitting {filePath} into {parts.Count} match session(s)");
            string folder = Path.GetDirectoryName(filePath)!;
            try
            {
                int audioTracks = await PendingVideo.AudioTracks(filePath);
                foreach (var part in parts)
                {
                    DateTime matchStart = session.StartTime + fileStart + part.Match.StartTime;
                    part.FilePath = GetUniqueFilePath(PathUtils.Combine(folder, $"{matchStart:yyyy-MM-dd_HH-mm-ss}.mp4"));
                    part.Video = new PendingVideo(part.FilePath);
                    string partial = part.Video.TemporaryPath;
                    TimeSpan length = part.End - part.Start;
                    await CutAsync(filePath, partial, part.Start, length, session.AudioTrackNames);
                    await EnsureFileReady(partial);

                    TimeSpan cutDuration = await PendingVideo.Validate(partial, length, audioTracks, extra: 2.25);
                    TimeSpan preroll = Min(TimeSpan.FromSeconds(2), Max(TimeSpan.Zero, cutDuration - length));
                    part.Origin = part.Start - preroll;

                    if (webcam != null)
                        part.Webcam = await CutWebcamAsync(webcam, part, cutDuration);
                }

                if (VideoFile.Inspect(filePath) != sourceStamp || (webcam != null && VideoFile.Inspect(webcam.FilePath) != cameraStamp))
                    throw new IOException("Recording changed during split.");
                foreach (var part in parts)
                {
                    part.Video!.Publish(part.FilePath!);
                    if (part.Webcam != null) part.Camera!.Publish(part.Webcam.FilePath);
                }
            }
            catch (Exception ex)
            {
                Log.Warning(ex, "Unable to verify the split. Keeping the original session");
                await MessageService.ShowModal("Full session kept", "One or more match videos could not be verified. Your original recording was kept.", "warning");
                return null;
            }
            finally
            {
                // Do not remove any existing destination on a collision or an external .partial file.
                foreach (var part in parts)
                {
                    part.Video?.Dispose();
                    part.Camera?.Dispose();
                }
            }

            var verified = new List<(string Path, VideoFile.Stamp Stamp)>();
            var created = new List<SplitSession>();
            foreach (var part in parts)
            {
                var partBookmarks = bookmarks
                    .Select(part.MapBookmark)
                    .OfType<Bookmark>()
                    .ToList();
                GameMatch partMatch = part.Match.Shifted(-part.Origin);

                string? id = await ContentService.CreateMetadataFile(part.FilePath!, Content.ContentType.Session, session.Game, partBookmarks,
                    createdAt: session.StartTime + fileStart + part.End, igdbId: igdbId, audioTrackNames: session.AudioTrackNames, audioTrackTypes: session.AudioTrackTypes,
                    gameExePath: session.ExePath, webcam: part.Webcam, matches: [partMatch],
                    recordingStartedAt: session.StartTime.ToUniversalTime() + fileStart + part.Origin);
                try
                {
                    await PendingVideo.ReadPublished(part.FilePath!, Content.ContentType.Session, id);
                    string metadata = FolderNames.GetMetadataFilePath(Content.ContentType.Session, id!);
                    foreach (var output in new[] { part.FilePath, metadata, part.Webcam?.FilePath }.OfType<string>())
                        verified.Add((output, VideoFile.Inspect(output) ?? throw new IOException("Missing split file.")));
                }
                catch (Exception ex)
                {
                    Log.Warning(ex, "Could not verify a saved match. Keeping the original recording and webcam");
                    continue;
                }

                await ContentService.CreateThumbnail(part.FilePath!, Content.ContentType.Session, id);
                ContentService.QueueWaveform(part.FilePath!, Content.ContentType.Session, id);
                created.Add(new SplitSession(id!, partBookmarks));
            }

            if (created.Count < parts.Count)
            {
                Log.Warning("Some match sessions could not be saved, keeping the whole session too");
                return null;
            }

            if (webcam != null && VideoFile.Inspect(webcam.FilePath) != cameraStamp) return null;
            RetireOriginal(filePath, webcam?.FilePath, sourceStamp, verified);
            Log.Information($"Split the session into {created.Count} match session(s)");
            return created;
        }

        /// <summary>
        /// Ends the recording file once the padding after a match is recorded, so saving the match needs no copying.
        /// </summary>
        public static void SplitAfterMatch(Func<bool> matchRunning)
        {
            var recording = AppState.Instance.Recording;
            if (recording == null)
                return;

            _ = Task.Run(async () =>
            {
                await Task.Delay(PaddingAfter);
                // A resumed or new match would be cut in two
                if (matchRunning())
                    return;
                if (ReferenceEquals(AppState.Instance.Recording, recording) && OBSService.SplitRecordingFile())
                    Log.Information("Splitting the recording after the match");
            });
        }

        private sealed record Original(string Path, VideoFile.Stamp Stamp, string? Camera, VideoFile.Stamp? CameraStamp,
            IReadOnlyList<(string Path, VideoFile.Stamp Stamp)> Outputs);

        // Key by source, not by player. On a restart unsatisfied requests safely leave
        // their originals on disk for recovery instead of replaying a stale delete.
        private static readonly Dictionary<string, Original> Pending = new(VideoAccess.Paths);

        internal static bool IsPendingDeletion(string path)
        {
            lock (Pending) return Pending.ContainsKey(VideoAccess.Key(path));
        }

        public static void DeleteOriginal(string filePath, string? webcamPath) =>
            RetireOriginal(filePath, webcamPath, VideoFile.Inspect(filePath), []);

        private static void RetireOriginal(string filePath, string? webcamPath, VideoFile.Stamp? stamp,
            IReadOnlyList<(string Path, VideoFile.Stamp Stamp)> outputs)
        {
            if (stamp == null || !VideoFile.IsManaged(filePath, Content.ContentType.Session) ||
                EmbeddedMetadataService.IsUnfinishedFragmented(filePath)) return;
            var key = VideoAccess.Key(filePath);
            var camera = string.IsNullOrEmpty(webcamPath) ? null : VideoFile.Inspect(webcamPath);
            lock (Pending)
            {
                if (!Pending.TryAdd(key, new Original(key, stamp, webcamPath, camera, outputs))) return;
            }
            DeletePendingOriginal();
        }

        public static void DeletePendingOriginal()
        {
            Original[] waiting;
            lock (Pending) waiting = Pending.Values.ToArray();
            foreach (var item in waiting)
                if (VideoAccess.TryBeginChange(item.Path, "Finishing a match split")) _ = CompleteRemoval(item);
        }

        private static async Task CompleteRemoval(Original item)
        {
            try
            {
                lock (Pending)
                    if (!Pending.TryGetValue(item.Path, out var current) || !ReferenceEquals(current, item)) return;
                if (!await VideoAccess.DrainCaches(item.Path) || MessageService.IsViewing(item.Path)) return;
                if (!VideoFile.IsManaged(item.Path, Content.ContentType.Session)
                    || item.Outputs.Any(file => VideoFile.Inspect(file.Path) != file.Stamp)
                    || !VideoFile.RemoveUnindexed(item.Path, item.Stamp))
                {
                    Log.Warning("The split or its original changed. Keeping {Path}", item.Path);
                    return;
                }
                if (item.Camera != null && item.CameraStamp != null && VideoFile.IsInFolder(item.Camera, FolderNames.Webcam))
                    VideoFile.RemoveUnindexed(item.Camera, item.CameraStamp);
            }
            catch (Exception ex) { Log.Warning(ex, "Unable to remove the recording at {Path}", item.Path); }
            finally
            {
                lock (Pending)
                    if (Pending.TryGetValue(item.Path, out var current) && ReferenceEquals(current, item)) Pending.Remove(item.Path);
                VideoAccess.EndChange(item.Path);
            }
        }

        // Cuts the same span from the webcam file. Both cuts end at the same moment, so the difference
        // in length is where the webcam starts in the match video (as in OBSService.FinishWebcamLayer).
        private static async Task<WebcamLayer?> CutWebcamAsync(WebcamLayer webcam, Part part, TimeSpan cutDuration)
        {
            TimeSpan offset = TimeSpan.FromSeconds(webcam.Offset);
            if (part.End <= offset)
                return null;

            TimeSpan start = Max(TimeSpan.Zero, part.Start - offset);
            TimeSpan length = part.End - offset - start;
            string webcamPath = GetUniqueFilePath(PathUtils.Combine(Path.GetDirectoryName(webcam.FilePath)!, Path.GetFileName(part.FilePath!)));
            var layer = new WebcamLayer { FilePath = webcamPath, X = webcam.X, Y = webcam.Y, Size = webcam.Size, Hidden = webcam.Hidden };

            part.Camera = new PendingVideo(webcamPath);
            string partial = part.Camera.TemporaryPath;
            await CutAsync(webcam.FilePath, partial, start, length, null);
            await EnsureFileReady(partial);
            TimeSpan webcamDuration = await PendingVideo.Validate(partial, length, extra: 2.25);
            layer.Offset = Math.Round((cutDuration - webcamDuration).TotalSeconds, 3);
            return layer;
        }

        private static async Task CutAsync(string input, string output, TimeSpan start, TimeSpan length, List<string>? audioTrackNames)
        {
            var args = new List<string>
            {
                "-y", "-nostdin", "-xerror",
                "-ss", start.TotalSeconds.ToString("0.###", CultureInfo.InvariantCulture),
                "-i", input,
                "-t", length.TotalSeconds.ToString("0.###", CultureInfo.InvariantCulture),
                "-map", "0", "-map", "-0:d", "-c", "copy", "-map_chapters", "-1",
            };
            for (int i = 0; i < (audioTrackNames?.Count ?? 0); i++)
                args.AddRange([$"-metadata:s:a:{i}", $"title={audioTrackNames![i]}"]);
            args.AddRange(["-avoid_negative_ts", "make_zero", "-f", "mp4", output]);

            await FFmpegService.RunSimple(args);
            if (!File.Exists(output))
                throw new Exception($"ffmpeg did not create {output}");
        }

        private static string GetUniqueFilePath(string filePath)
        {
            string directory = Path.GetDirectoryName(filePath) ?? string.Empty;
            string name = Path.GetFileNameWithoutExtension(filePath);
            string extension = Path.GetExtension(filePath);
            string candidate = filePath;
            for (int i = 1; File.Exists(candidate); i++)
                candidate = PathUtils.Combine(directory, $"{name}_{i}{extension}");
            return candidate;
        }

        private static TimeSpan Max(TimeSpan a, TimeSpan b) => a > b ? a : b;
        private static TimeSpan Min(TimeSpan a, TimeSpan b) => a < b ? a : b;
    }
}
