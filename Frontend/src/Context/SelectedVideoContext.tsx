import {
  createContext,
  useContext,
  useState,
  ReactNode,
  useCallback,
  useEffect,
  useRef,
  type RefObject,
} from 'react';
import type { Content, Screenshot } from '../Models/types';

export type LinkedMedia =
  | {
      type: 'video';
      video: Content;
      previewUrl?: string;
      startPaused?: boolean;
      playlist?: string[];
    }
  | { type: 'screenshot'; screenshot: Screenshot; playlist?: string[] };

export interface PlaybackPosition {
  time: number;
  paused: boolean;
}

interface VideoSelection {
  video: Content | null;
  playlist: string[];
  screenshot?: Screenshot;
  resume?: PlaybackPosition & { previewUrl?: string };
  previous?: VideoSelection;
}

interface SelectedVideoContextProps {
  videoRef: RefObject<HTMLVideoElement | null>;
  selectedVideo: Content | null;
  linkedScreenshot: Screenshot | null;
  selectLinkedScreenshot: (screenshot: Screenshot) => void;
  // Library keys in navigation order for the current video or screenshot.
  playlist: string[];
  resumePlayback?: VideoSelection['resume'];
  setSelectedVideo: (video: Content | null, playlist?: string[]) => void;
  previousVideoId?: string;
  openLinkedMedia: (media: LinkedMedia, playback?: PlaybackPosition, startTime?: number) => void;
  goBack: () => void;
}

const SelectedVideoContext = createContext<SelectedVideoContextProps | undefined>(undefined);

export const SelectedVideoProvider = ({ children }: { children: ReactNode }) => {
  const [selection, setSelection] = useState<VideoSelection>({ video: null, playlist: [] });
  const videoRef = useRef<HTMLVideoElement>(null);

  // A live snapshot is absent from the regular library State message. Keep
  // its confirmed edits even when it is on the Back stack.
  useEffect(() => {
    const receive = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      if (
        method !== 'BookmarkEditResult' ||
        !content.saved ||
        !content.contentId?.startsWith('live-')
      )
        return;
      function update(current: VideoSelection): VideoSelection {
        if (current.video?.id === content.contentId && current.video) {
          const bookmarks = current.video.bookmarks.filter((b) => b.id !== content.id);
          if (!content.delete) bookmarks.push(content.bookmark);
          return { ...current, video: { ...current.video, bookmarks } };
        }
        if (!current.previous) return current;
        const previous = update(current.previous);
        return previous === current.previous ? current : { ...current, previous };
      }
      setSelection(update);
    };
    window.addEventListener('websocket-message', receive);
    return () => window.removeEventListener('websocket-message', receive);
  }, []);

  const setSelectedVideo = useCallback((video: Content | null, list?: string[]) => {
    const paused = videoRef.current?.paused;
    setSelection((previous) => ({
      video,
      playlist: video ? (list ?? previous.playlist) : [],
      resume: (paused ?? previous.resume?.paused) ? { time: 0, paused: true } : undefined,
    }));
  }, []);

  const openLinkedMedia = useCallback(
    (media: LinkedMedia, playback?: PlaybackPosition, startTime?: number) => {
      setSelection((current) => ({
        video: media.type === 'video' ? media.video : null,
        screenshot: media.type === 'screenshot' ? media.screenshot : undefined,
        playlist: media.playlist ?? [],
        resume:
          media.type === 'video'
            ? {
                time: startTime ?? 0,
                paused: media.startPaused ?? playback?.paused ?? startTime !== undefined,
                previewUrl: media.previewUrl,
              }
            : playback,
        previous: playback ? { ...current, resume: playback } : current,
      }));
    },
    [],
  );

  const goBack = useCallback(() => {
    const paused = videoRef.current?.paused;
    setSelection((current) => {
      const previous: VideoSelection = current.previous ?? { video: null, playlist: [] };
      if (!(paused ?? current.resume?.paused)) return previous;
      return {
        ...previous,
        resume: { time: 0, ...previous.resume, paused: true },
      };
    });
  }, []);

  const selectLinkedScreenshot = useCallback((screenshot: Screenshot) => {
    setSelection((current) => (current.screenshot ? { ...current, screenshot } : current));
  }, []);

  return (
    <SelectedVideoContext.Provider
      value={{
        videoRef,
        selectedVideo: selection.video,
        linkedScreenshot: selection.screenshot ?? null,
        selectLinkedScreenshot,
        playlist: selection.playlist,
        resumePlayback: selection.resume,
        previousVideoId: selection.previous?.video?.id,
        setSelectedVideo,
        openLinkedMedia,
        goBack,
      }}
    >
      {children}
    </SelectedVideoContext.Provider>
  );
};

export const useSelectedVideo = () => {
  const context = useContext(SelectedVideoContext);
  if (!context) {
    throw new Error('useSelectedVideo must be used within a SelectedVideoProvider');
  }
  return context;
};
