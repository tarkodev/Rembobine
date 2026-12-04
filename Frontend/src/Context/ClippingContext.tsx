import { createContext, useContext, useState, useEffect, useRef, type ReactNode } from 'react';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import { useSegments } from './SegmentsContext';
import { useSettings } from './SettingsContext';
import { ContentType, Segment } from '../Models/types';

export interface ClippingProgress {
  id: number;
  progress: number;
  segments: Segment[];
  separate?: boolean;
  outputs?: { segmentId: number; contentId: string }[];
  titles?: Record<number, string>;
  error?: string;
  operation?: 'losslessCut';
  outputType?: ContentType; // Set when the result isn't a clip, e.g. merged sessions
}

export interface PendingClip {
  key: string;
  segment: Segment;
  progress: number;
  title: string;
  contentId?: string;
  rename: (title: string) => void;
  cancel: () => void;
}

export const pendingClipKey = (jobId: number, segmentId: number) =>
  `creating-${jobId}-${segmentId}`;

export interface ClippingContextType {
  clippingProgress: Record<number, ClippingProgress>;
  completedClipKeys: Record<string, string>;
  renamePendingClip: (jobId: number, segmentId: number, title: string) => void;
  removeClipping: (id: number) => void;
  cancelClip: (id: number) => void;
}

export const ClippingContext = createContext<ClippingContextType | undefined>(undefined);

export function ClippingProvider({ children }: { children: ReactNode }) {
  const [clippingProgress, setClippingProgress] = useState<Record<number, ClippingProgress>>({});
  const suppressedIds = useRef<Set<number>>(new Set());
  const [completedClipKeys, setCompletedClipKeys] = useState<Record<string, string>>({});
  const renamePendingClip = (jobId: number, segmentId: number, title: string) => {
    sendMessageToBackend('RenameCreatingClip', { jobId, segmentId, title });
    setClippingProgress((prev) => {
      const job = prev[jobId];
      if (!job) return prev;
      return { ...prev, [jobId]: { ...job, titles: { ...job.titles, [segmentId]: title } } };
    });
  };

  const { removeSegment } = useSegments();
  const settings = useSettings();

  useEffect(() => {
    const handleWebSocketMessage = (event: CustomEvent<{ method: string; content: any }>) => {
      const { method, content } = event.detail;

      if (method === 'ClipProgress') {
        const progress = content as ClippingProgress;

        // Suppress messages for cancelled clips
        if (suppressedIds.current.has(progress.id) && !progress.outputs?.length) {
          return;
        }

        setClippingProgress((prev) => ({
          ...prev,
          [progress.id]: {
            ...prev[progress.id],
            ...progress,
            outputs: progress.outputs ?? prev[progress.id]?.outputs,
            progress:
              progress.progress < 0
                ? -1
                : Math.max(prev[progress.id]?.progress ?? 0, progress.progress),
          },
        }));

        if (progress.progress === 100) {
          suppressedIds.current.add(progress.id);
          const keys: Record<string, string> = {};
          for (const { segmentId, contentId } of progress.outputs ?? []) {
            const key = pendingClipKey(progress.id, segmentId);
            keys[contentId] = key;
          }
          if (Object.keys(keys).length) setCompletedClipKeys((prev) => ({ ...prev, ...keys }));
          // A cancelled lossless cut also reports 100, but has no published outputs.
          if (
            (progress.outputType !== 'Session' ||
              (progress.operation === 'losslessCut' && progress.outputs?.length)) &&
            settings.clipClearSegmentsAfterCreatingClip &&
            progress.segments &&
            progress.segments.length > 0
          ) {
            progress.segments.forEach((segment) => {
              removeSegment(segment.id);
            });
          }

          setClippingProgress((prev) => {
            const { [progress.id]: _, ...rest } = prev;
            return rest;
          });
        } else if (progress.progress === -1) {
          // Error occurred - keep in progress list briefly to show error, then remove
          console.error('Clip creation failed:', progress.error);
          setTimeout(() => {
            setClippingProgress((prev) => {
              const { [progress.id]: _, ...rest } = prev;
              return rest;
            });
          }, 5000); // Remove after 5 seconds so user can see the error
        }
      }
    };

    window.addEventListener('websocket-message', handleWebSocketMessage as EventListener);
    return () => {
      window.removeEventListener('websocket-message', handleWebSocketMessage as EventListener);
    };
  }, [settings.clipClearSegmentsAfterCreatingClip, removeSegment]);

  const removeClipping = (id: number) => {
    setClippingProgress((prev) => {
      const { [id]: _, ...rest } = prev;
      return rest;
    });
  };

  const cancelClip = (id: number) => {
    sendMessageToBackend('CancelClip', { id });
    // The recorder decides whether a lossless cut can still be cancelled.
    if (clippingProgress[id]?.operation === 'losslessCut') return;
    suppressedIds.current.add(id);
    setClippingProgress((prev) => {
      const { [id]: _, ...rest } = prev;
      return rest;
    });
  };

  return (
    <ClippingContext.Provider
      value={{ clippingProgress, completedClipKeys, renamePendingClip, removeClipping, cancelClip }}
    >
      {children}
    </ClippingContext.Provider>
  );
}

export function useClipping() {
  const context = useContext(ClippingContext);
  if (!context) {
    throw new Error('useClipping must be used within a ClippingProvider');
  }
  return context;
}

export function usePendingExports(type: 'Session' | 'Clip') {
  const { clippingProgress, completedClipKeys, renamePendingClip, cancelClip } = useClipping();
  const pendingClips: PendingClip[] = Object.values(clippingProgress)
    .filter(
      (job) =>
        job.progress >= 0 &&
        (type === 'Session' ? job.operation === 'losslessCut' : job.outputType !== 'Session'),
    )
    .flatMap((job) => {
      const outputs = job.separate ? job.segments : job.segments.slice(0, 1);
      return outputs.map((segment) => ({
        key: pendingClipKey(job.id, segment.id),
        segment,
        title: job.titles?.[segment.id] ?? (type === 'Session' ? (segment.title ?? '') : ''),
        progress: job.progress,
        rename: (title: string) => renamePendingClip(job.id, segment.id, title),
        cancel: () => cancelClip(job.id),
        contentId: job.outputs?.find((output) => output.segmentId === segment.id)?.contentId,
      }));
    });

  return { pendingClips, completedClipKeys };
}
