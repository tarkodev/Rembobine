import { useMemo, type RefObject } from 'react';
import { Film, Scissors } from 'lucide-react';
import { useAppState } from '../Context/AppStateContext';
import { useSelectedVideo } from '../Context/SelectedVideoContext';
import { useSegments } from '../Context/SegmentsContext';
import { useSettings } from '../Context/SettingsContext';
import { useRecordingSnapshot } from '../Hooks/useRecordingSnapshot';
import { BookmarkType, type Content } from '../Models/types';
import {
  findSourceExcerpts,
  getBookmarkPlaybackStart,
  type SourceExcerpt,
} from '../Utils/BookmarkUtils';
import Button from './Button';

interface SourceMediaActionsProps {
  bookmarkType: BookmarkType.ReplaySaved | BookmarkType.ScreenshotSaved | BookmarkType.ClipSaved;
  mediaId?: string;
  previewUrl?: string;
  videoRef?: RefObject<HTMLVideoElement | null>;
  clipTime?: number;
  duration?: number;
}

export default function SourceMediaActions({
  bookmarkType,
  mediaId,
  previewUrl,
  videoRef,
  clipTime,
  duration = Infinity,
}: SourceMediaActionsProps) {
  const { content, recording } = useAppState();
  const settings = useSettings();
  const { opening, openSnapshot, failure } = useRecordingSnapshot();
  const { previousVideoId, openLinkedMedia } = useSelectedVideo();
  const { segments, addSegment, setActiveSegmentId } = useSegments();
  const isClip = bookmarkType === BookmarkType.ClipSaved;
  const links = useMemo(() => {
    const matches = findSourceExcerpts(mediaId, bookmarkType, content, recording);
    // Prefer the original recording, then a replay, then the nearest available derived video.
    const rank = (link: SourceExcerpt) =>
      !link.source || link.source.type === 'Session' ? 0 : link.source.type === 'Buffer' ? 1 : 2;
    return matches.sort(
      (a, b) =>
        rank(a) - rank(b) ||
        (b.offset ?? 0) - (a.offset ?? 0) ||
        Number(b.source?.id === previousVideoId) - Number(a.source?.id === previousVideoId),
    );
  }, [content, recording, bookmarkType, mediaId, previousVideoId]);

  function excerptAt(time: number | undefined, fullSessionOnly: boolean) {
    return links.find((link) => {
      if (fullSessionOnly && link.source && link.source.type !== 'Session') return false;
      if (time === undefined || (!isClip && link.offset == null)) return true;
      if (link.offset == null || link.end <= link.start) return false;
      const end = link.offset + link.end - link.start;
      return (
        time >= link.offset &&
        (time <= end || (time <= duration && Math.abs(duration - end) < 0.05))
      );
    });
  }

  function openSource(adjust: boolean) {
    const player = videoRef?.current;
    const time = clipTime === undefined ? undefined : (player?.currentTime ?? clipTime);
    const link = excerptAt(time, !adjust);
    if (!link) return;
    const position = player ? { time: player.currentTime, paused: player.paused } : undefined;
    const navigate = (source: Content) => {
      let target = link.start;
      if (adjust && mediaId && link.offset != null) {
        const existing = segments.find(
          (s) =>
            s.contentId === source.id &&
            s.adjustedFrom?.mediaId === mediaId &&
            s.adjustedFrom.offset === link.offset,
        );
        if (existing) {
          setActiveSegmentId(existing.id);
          target = existing.startTime;
        } else {
          addSegment({
            id: Date.now(),
            contentId: source.id,
            sourceDuration: source.duration,
            recordingStartedAt: source.recordingStartedAt,
            type: source.type,
            startTime: link.start,
            endTime: link.end,
            adjustedFrom: { mediaId, offset: link.offset },
            fileName: source.fileName,
            filePath: source.filePath,
            game: source.game,
            title: source.title,
            igdbId: source.igdbId,
            isLoading: false,
          });
        }
      } else if (bookmarkType === BookmarkType.ReplaySaved && link.offset == null) {
        target = getBookmarkPlaybackStart(link.start, bookmarkType, source, settings);
      } else if (time !== undefined && link.offset != null) {
        target += Math.min(time - link.offset, link.end - link.start);
      }
      openLinkedMedia(
        { type: 'video', video: source, previewUrl, startPaused: adjust ? true : undefined },
        position,
        target,
      );
    };
    if (link.source) navigate(link.source);
    else if (recording?.filePath) {
      openSnapshot(
        recording.filePath,
        navigate,
        link.end + (recording.activeFile?.startSeconds ?? 0),
        recording.activeFile?.filePath ?? recording.filePath,
      );
    }
  }

  const canOpenSession = !!excerptAt(clipTime, true);
  const canAdjust = isClip && !!excerptAt(clipTime, false);
  return (
    <>
      <Button
        variant="menu"
        title={canOpenSession ? undefined : 'No linked Full Session'}
        disabled={!canOpenSession || opening}
        onClick={() => openSource(false)}
      >
        <Film size={20} />
        {opening ? 'Opening…' : failure ? 'Retry Full Session' : 'Open Full Session'}
      </Button>
      {failure && (
        <div role="alert" className="max-w-60 px-3 text-xs text-warning">
          {failure}
        </div>
      )}
      {isClip && (
        <Button
          variant="menu"
          title={
            canAdjust
              ? 'Adjust this excerpt in its source and save a new clip'
              : 'The source for this excerpt is unavailable'
          }
          disabled={!canAdjust || opening}
          onClick={() => openSource(true)}
        >
          <Scissors size={20} />
          Adjust cut
        </Button>
      )}
    </>
  );
}
