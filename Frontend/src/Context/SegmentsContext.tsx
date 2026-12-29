import { createContext, useContext, useState, useEffect, useEffectEvent, ReactNode } from 'react';
import { Content, Segment } from '../Models/types';
import { timeStringToSeconds } from '../Utils/NumberUtils';

import { useSettings } from './SettingsContext';

interface SavedRange {
  id: number;
  contentId: string;
  fileName: string;
  filePath: string;
  origin: number;
  offset: number;
  length: number;
  start: number;
  end: number;
}
interface CutResult {
  sourceId: string;
  ranges: SavedRange[];
}

function rebaseSegments(drafts: Segment[], result: CutResult, clear: boolean): Segment[] {
  let nextId = Math.max(Date.now(), ...drafts.map((s) => s.id)) + 1;
  const mapRange = (
    s: Segment,
    r: SavedRange,
    start: number,
    end: number,
    id: number,
  ): Segment => ({
    ...s,
    id,
    contentId: r.contentId,
    sourceDuration: undefined,
    needsReview: false,
    fileName: r.fileName,
    filePath: r.filePath,
    adjustedFrom: undefined,
    startTime: r.offset + Math.max(0, start - r.origin),
    endTime: r.offset + Math.min(r.length, end - r.origin),
  });
  return drafts.flatMap((s) => {
    if (s.contentId !== result.sourceId) return [s];
    const exported = result.ranges.find((r) => r.id === s.id);
    if (exported) return clear ? [] : [mapRange(s, exported, exported.start, exported.end, s.id)];
    const matches = result.ranges.filter(
      (r) => s.endTime > r.origin && s.startTime < r.origin + r.length,
    );
    return matches.map((r, i) => mapRange(s, r, s.startTime, s.endTime, i === 0 ? s.id : nextId++));
  });
}

interface SegmentsContextType {
  segments: Segment[];
  activeSegmentId: number | null;
  setActiveSegmentId: (id: number | null) => void;
  addSegment: (seg: Segment) => void;
  updateSegment: (seg: Segment) => void;
  setSegmentThumbnail: (id: number, thumbnailDataUrl?: string) => void;
  updateSegmentsArray: (seg: Segment[]) => void;
  removeSegment: (id: number) => void;
  clearSegmentsForVideo: (fileName: string) => void;
  clearAllSegments: () => void;
}

const SegmentsContext = createContext<SegmentsContextType | undefined>(undefined);

export const SegmentsProvider = ({ children }: { children: ReactNode }) => {
  const [segments, setSegments] = useState<Segment[]>([]);
  const [activeSegmentId, setActiveSegmentId] = useState<number | null>(null);

  const settings = useSettings();
  const onLibraryMessage = useEffectEvent((event: CustomEvent) => {
    const { method, content } = event.detail;
    if (method === 'VideoFileRewritten' && content.retimed) {
      // Drafts can come from several videos, including one no longer open.
      // Preserve the original boundaries for review, but never export them silently.
      setSegments((drafts) =>
        drafts.map((draft) =>
          draft.contentId === content.id
            ? { ...draft, needsReview: true, isLoading: false, thumbnailDataUrl: undefined }
            : draft,
        ),
      );
    } else if (method === 'SessionCutOriginalDeleted') {
      const result = content as CutResult;
      const clear = settings.clipClearSegmentsAfterCreatingClip;
      setSegments((drafts) => rebaseSegments(drafts, result, clear));
      const active = segments.find((draft) => draft.id === activeSegmentId);
      if (active?.contentId === result.sourceId && !rebaseSegments([active], result, clear).length)
        setActiveSegmentId((id) => (id === active.id ? null : id));
    } else if (
      (method === 'State' && Array.isArray(content.content)) ||
      (method === 'RecordingSnapshotReady' && content.session)
    ) {
      const library: Content[] = method === 'State' ? content.content : [content.session];
      setSegments((drafts) => {
        let changed = false;
        const updated = drafts.map((draft) => {
          const video =
            draft.contentId.startsWith('live-') && draft.recordingStartedAt
              ? library.find(
                  (item) =>
                    item.type === 'Session' &&
                    item.recordingStartedAt === draft.recordingStartedAt &&
                    item.filePath.replace(/\\/g, '/') === draft.filePath.replace(/\\/g, '/'),
                )
              : library.find((item) => item.id === draft.contentId);
          if (!video) return draft;
          const retimed =
            !draft.contentId.startsWith('live-') &&
            !!draft.sourceDuration &&
            Math.abs(
              timeStringToSeconds(video.duration) - timeStringToSeconds(draft.sourceDuration),
            ) > 0.001;
          if (
            video.id === draft.contentId &&
            video.filePath === draft.filePath &&
            video.title === draft.title &&
            video.duration === draft.sourceDuration
          )
            return draft;
          changed = true;
          return {
            ...draft,
            sourceDuration: video.duration,
            needsReview: draft.needsReview || retimed,
            ...(retimed ? { thumbnailDataUrl: undefined, isLoading: false } : {}),
            contentId: video.id,
            title: video.title,
            fileName: video.fileName,
            filePath: video.filePath,
          };
        });
        return changed ? updated : drafts;
      });
    }
  });
  useEffect(() => {
    const listener = (event: Event) => onLibraryMessage(event as CustomEvent);
    window.addEventListener('websocket-message', listener);
    return () => window.removeEventListener('websocket-message', listener);
  }, []);

  const addSegment = (seg: Segment) => {
    setSegments((prev) => [...prev, seg]);
    setActiveSegmentId(seg.id);
  };

  const updateSegment = (updatedSeg: Segment) => {
    setSegments((prev) => prev.map((seg) => (seg.id === updatedSeg.id ? updatedSeg : seg)));
  };

  const setSegmentThumbnail = (id: number, thumbnailDataUrl?: string) => {
    setSegments((prev) =>
      prev.map((seg) =>
        seg.id === id && !seg.needsReview
          ? { ...seg, thumbnailDataUrl: thumbnailDataUrl ?? seg.thumbnailDataUrl, isLoading: false }
          : seg,
      ),
    );
  };

  const updateSegmentsArray = (newSegments: Segment[]) => {
    setSegments(newSegments);
  };

  const removeSegment = (id: number) => {
    setSegments((prev) => prev.filter((seg) => seg.id !== id));
    setActiveSegmentId((active) => (active === id ? null : active));
  };

  const clearSegmentsForVideo = (fileName: string) => {
    setSegments((prev) => prev.filter((seg) => seg.fileName !== fileName));
  };

  const clearAllSegments = () => {
    setSegments(() => []);
    setActiveSegmentId(null);
  };

  return (
    <SegmentsContext.Provider
      value={{
        segments,
        activeSegmentId,
        setActiveSegmentId,
        addSegment,
        updateSegment,
        setSegmentThumbnail,
        removeSegment,
        clearSegmentsForVideo,
        updateSegmentsArray,
        clearAllSegments,
      }}
    >
      {children}
    </SegmentsContext.Provider>
  );
};

export const useSegments = (): SegmentsContextType => {
  const context = useContext(SegmentsContext);
  if (!context) {
    throw new Error('useSegments must be used within a SegmentsProvider');
  }
  return context;
};
