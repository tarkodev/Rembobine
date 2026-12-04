import { createContext, useContext, useState, useEffect, useEffectEvent, ReactNode } from 'react';
import { Segment } from '../Models/types';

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
  selectionIds: number[];
  ranges: SavedRange[];
}

function rebaseSegments(drafts: Segment[], result: CutResult, clear: boolean): Segment[] {
  let nextId = Math.max(Date.now(), ...drafts.map((s) => s.id)) + 1;
  const selected = new Set(result.selectionIds);
  const template = drafts.find((s) => s.contentId === result.sourceId && selected.has(s.id));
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
    fileName: r.fileName,
    filePath: r.filePath,
    adjustedFrom: undefined,
    startTime: r.offset + Math.max(0, start - r.origin),
    endTime: r.offset + Math.min(r.length, end - r.origin),
  });
  const rebased = drafts.flatMap((s) => {
    if (s.contentId !== result.sourceId) return [s];
    if (selected.has(s.id)) {
      const r = result.ranges.find((r) => r.id === s.id);
      return !clear && r ? [mapRange(s, r, r.start, r.end, s.id)] : [];
    }
    const matches = result.ranges.filter(
      (r) => s.endTime > r.origin && s.startTime < r.origin + r.length,
    );
    return matches.map((r, i) => mapRange(s, r, s.startTime, s.endTime, i === 0 ? s.id : nextId++));
  });
  // In Remove mode the selected footage no longer exists. Keep drafts for the exported passages.
  if (!clear && template) {
    for (const r of result.ranges.filter((r) => r.id < 0))
      rebased.push({
        ...mapRange(template, r, r.start, r.end, nextId++),
        thumbnailDataUrl: undefined,
      });
  }
  return rebased;
}

interface SegmentsContextType {
  cuttingSessions: ReadonlySet<string>;
  cutReplacements: ReadonlyMap<string, string>;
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
  const [cuttingSessions, setCuttingSessions] = useState(new Set<string>());
  const [cutReplacements, setCutReplacements] = useState(new Map<string, string>());
  const onCutMessage = useEffectEvent((event: CustomEvent) => {
    const { method, content } = event.detail;
    if (method === 'SessionCutBusy') {
      setCuttingSessions((prev) => {
        const next = new Set(prev);
        if (content.busy) next.add(content.sourceId);
        else next.delete(content.sourceId);
        return next;
      });
    } else if (method === 'SessionCutFinished') {
      const result = content as CutResult;
      setCutReplacements((prev) => new Map(prev).set(result.sourceId, result.ranges[0].contentId));
      setSegments((prev) =>
        rebaseSegments(prev, result, settings.clipClearSegmentsAfterCreatingClip),
      );
      if (
        result.selectionIds.includes(activeSegmentId ?? 0) &&
        (settings.clipClearSegmentsAfterCreatingClip ||
          !result.ranges.some((r) => r.id === activeSegmentId))
      )
        setActiveSegmentId(null);
    }
  });
  useEffect(() => {
    const listener = (event: Event) => onCutMessage(event as CustomEvent);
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
        seg.id === id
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
        cuttingSessions,
        cutReplacements,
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
