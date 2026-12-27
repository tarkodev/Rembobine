import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
} from 'react';
import { consumeEscape } from '../Utils/KeyboardUtils';
import type { Segment } from '../Models/types';

type Action = 'start' | 'end' | 'move';
type Bounds = Pick<Segment, 'startTime' | 'endTime'>;
type Gesture = {
  segment: Segment;
  action: Action;
  pointerId: number;
  target: HTMLDivElement;
  x: number;
  zoom: number;
  left: number;
  scale: number;
  keepZoom: boolean;
  focused?: boolean;
  playback?: { time: number; playing: boolean };
  draft?: Bounds;
};

// A click, including a few pixels of hand movement, must never edit a cut.
const dragThreshold = 6;

function boundsAfterDrag(
  { segment, action, scale, x }: Gesture,
  clientX: number,
  duration: number,
): Bounds {
  const { startTime, endTime } = segment;
  const length = endTime - startTime;
  const minimum = Math.min(0.1, length);
  const delta = (clientX - x) / scale;
  if (action === 'start') {
    return { startTime: Math.max(0, Math.min(startTime + delta, endTime - minimum)), endTime };
  }
  if (action === 'end') {
    return {
      startTime,
      endTime: Math.min(duration, Math.max(endTime + delta, startTime + minimum)),
    };
  }
  const shift = Math.min(duration - endTime, Math.max(-startTime, delta));
  return { startTime: startTime + shift, endTime: endTime + shift };
}

export function useSegmentDrag({
  player,
  scroller,
  duration,
  zoom,
  maxZoom,
  onWindow,
  onSelect,
  onCommit,
  onTime,
}: {
  player: RefObject<HTMLVideoElement | null>;
  scroller: RefObject<HTMLDivElement | null>;
  duration: number;
  zoom: number;
  maxZoom: number;
  onWindow: (start: number, zoom: number) => void;
  onSelect: (id: number) => void;
  onCommit: (segment: Segment, draft: Bounds) => void;
  onTime: (time: number) => void;
}) {
  const gesture = useRef<Gesture | null>(null);
  const suppressClick = useRef(false);
  const [preview, setPreview] = useState<(Bounds & { id: number }) | null>(null);

  function finish(commit: boolean) {
    const drag = gesture.current;
    if (!drag) return;
    gesture.current = null;
    if (drag.target.hasPointerCapture(drag.pointerId))
      drag.target.releasePointerCapture(drag.pointerId);
    if (!drag.draft) return;
    setPreview(null);
    const { segment, draft, playback } = drag;
    const changed =
      commit && (segment.startTime !== draft.startTime || segment.endTime !== draft.endTime);
    if (changed) onCommit(segment, draft);
    if (!changed && drag.focused) onWindow(drag.left, drag.zoom);
    const video = player.current;
    if (playback && video) {
      const t = changed && drag.action === 'start' ? draft.startTime : playback.time;
      video.currentTime = t;
      onTime(t);
      if (playback.playing) void video.play();
    }
  }

  const cancel = useEffectEvent(() => finish(false));
  useEffect(() => {
    const blur = () => cancel();
    const escape = (e: KeyboardEvent) => {
      if (gesture.current && consumeEscape(e)) cancel();
    };
    window.addEventListener('blur', blur);
    document.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('blur', blur);
      document.removeEventListener('keydown', escape);
    };
  }, []);

  function begin(e: PointerEvent<HTMLDivElement>, segment: Segment) {
    const track = scroller.current;
    if (
      !track?.clientWidth ||
      !Number.isFinite(duration) ||
      duration <= 0 ||
      gesture.current ||
      e.button !== 0 ||
      !e.isPrimary ||
      !(e.target instanceof Element) ||
      e.target.closest('button')
    )
      return;
    const grip = e.target.closest<HTMLElement>('[data-segment-grip]')?.dataset.segmentGrip;
    const action = grip === 'start' || grip === 'end' ? grip : 'move';
    // A wide grip can be minutes away from the actual edge on an overview.
    // Only the explicit jump button seeks there. Body clicks still seek as usual.
    suppressClick.current = action !== 'move';
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = {
      pointerId: e.pointerId,
      target: e.currentTarget,
      action,
      segment,
      x: e.clientX,
      left: track.scrollLeft / (track.clientWidth * zoom),
      zoom,
      scale: (track.clientWidth * zoom) / duration,
      keepZoom: e.shiftKey,
    };
    onSelect(segment.id);
  }

  function move(e: PointerEvent<HTMLDivElement>) {
    const drag = gesture.current;
    const track = scroller.current;
    if (!drag || drag.pointerId !== e.pointerId || !track) return;
    if (!(e.buttons & 1)) return finish(false);
    if (!drag.draft) {
      if (Math.abs(e.clientX - drag.x) <= dragThreshold) return;
      suppressClick.current = true;
      const { segment, action } = drag;
      const length = segment.endTime - segment.startTime;
      // Focus a tiny cut only after a deliberate drag. Keep the grabbed point
      // stationary on screen and use the same scale for the entire gesture.
      if (!drag.keepZoom && length > 0 && length * drag.scale < 48) {
        const wanted = Math.min(160, track.clientWidth / 3) / length;
        const focused = Math.min(maxZoom, (drag.zoom * wanted) / drag.scale);
        if (focused > drag.zoom) {
          const pointer =
            drag.left +
            (drag.x - track.getBoundingClientRect().left) / (track.clientWidth * drag.zoom);
          const anchor =
            action === 'move'
              ? pointer
              : (action === 'start' ? segment.startTime : segment.endTime) / duration;
          drag.focused = true;
          onWindow(anchor - ((anchor - drag.left) * drag.zoom) / focused, focused);
          drag.scale = (track.clientWidth * focused) / duration;
        }
      }
      const video = player.current;
      if (action !== 'move' && video) {
        drag.playback = { time: video.currentTime, playing: !video.paused };
        if (!video.paused) video.pause();
      }
    }
    const bounds = boundsAfterDrag(drag, e.clientX, duration);
    drag.draft = bounds;
    setPreview({ id: drag.segment.id, ...bounds });
    if (drag.playback && player.current) {
      player.current.currentTime = drag.action === 'start' ? bounds.startTime : bounds.endTime;
    }
  }

  function stop(e: PointerEvent<HTMLDivElement>) {
    if (gesture.current?.pointerId === e.pointerId) finish(e.type === 'pointerup');
  }

  return {
    gesture,
    preview,
    begin,
    handlers: {
      onPointerMove: move,
      onPointerUp: stop,
      onPointerCancel: stop,
      onLostPointerCapture: stop,
      onClick: (e: React.MouseEvent) => {
        if (suppressClick.current) e.stopPropagation();
      },
    },
  };
}
