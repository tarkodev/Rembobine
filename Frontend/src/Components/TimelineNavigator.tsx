import { useRef, type PointerEvent } from 'react';

type Part = 'start' | 'pan' | 'end';
const grip = 20;
const reserved = 2 * grip + 12;

export default function TimelineNavigator({
  start,
  zoom,
  maxZoom,
  playhead,
  onChange,
}: {
  start: number;
  zoom: number;
  maxZoom: number;
  playhead: number;
  onChange: (start: number, zoom: number) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    id: number;
    x: number;
    pixels: number;
    start: number;
    zoom: number;
    part: Part;
  } | null>(null);
  const left = Math.max(0, Math.min(start, 1 - 1 / zoom));
  const right = left + 1 / zoom;

  function move(part: Part, origin: number, scale: number, delta: number) {
    const width = 1 / scale;
    const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
    let nextStart: number;
    let nextWidth = width;
    if (part === 'pan') {
      nextStart = clamp(origin + delta, 0, 1 - width);
    } else {
      const outward = part === 'start' ? -delta : delta;
      const end = origin + width;
      const minWidth = 1 / maxZoom;
      if (outward > 0) {
        // Expand around the visible range even when the playhead is offscreen.
        nextStart = Math.max(0, origin - outward);
        nextWidth = Math.min(1, end + outward) - nextStart;
      } else if (playhead < origin || playhead > end) {
        nextWidth = clamp(width + outward, minWidth, 1);
        nextStart = part === 'start' ? end - nextWidth : origin;
      } else {
        // Both handles converge continuously on the most detailed view of the playhead.
        const targetStart = clamp(playhead - minWidth / 2, 0, 1 - minWidth);
        const travel = part === 'start' ? targetStart - origin : end - (targetStart + minWidth);
        const progress = clamp(-outward / Math.max(travel, minWidth), 0, 1);
        nextStart = origin + (targetStart - origin) * progress;
        nextWidth = width + (minWidth - width) * progress;
      }
      nextStart = clamp(nextStart, 0, 1 - nextWidth);
    }
    const nextZoom = nextWidth === width ? scale : 1 / nextWidth;
    onChange(nextStart, nextZoom);
    return { start: nextStart, zoom: nextZoom };
  }

  function begin(e: PointerEvent<HTMLButtonElement>, part: Part) {
    const pixels = (track.current?.clientWidth ?? 0) - reserved;
    if (e.button !== 0 || drag.current || pixels <= 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = {
      id: e.pointerId,
      x: e.clientX,
      pixels,
      start: left,
      zoom,
      part,
    };
  }

  return (
    <div
      ref={track}
      className="relative h-[25px] w-full shrink-0 touch-none select-none bg-base-200"
    >
      <div className="absolute inset-x-0 top-1/2 h-[11px] -translate-y-1/2 bg-base-300" />
      <div
        className="absolute inset-y-0 flex items-center before:pointer-events-none before:absolute before:inset-x-[10px] before:top-1/2 before:h-[11px] before:-translate-y-1/2 before:bg-[#075687]"
        style={{
          left: `calc(${left * 100}% - ${left * reserved}px)`,
          right: `calc(${(1 - right) * 100}% - ${(1 - right) * reserved}px)`,
        }}
      >
        {(['start', 'pan', 'end'] as const).map((part) => {
          const label = {
            start: 'Adjust visible timeline start',
            pan: 'Move timeline view',
            end: 'Adjust visible timeline end',
          }[part];
          return (
            <button
              key={part}
              type="button"
              title={label}
              aria-label={label}
              className={
                part === 'pan'
                  ? 'relative h-full flex-1 cursor-grab active:cursor-grabbing'
                  : 'group relative grid h-full w-5 cursor-ew-resize place-items-center'
              }
              onPointerDown={(e) => begin(e, part)}
              onLostPointerCapture={() => {
                drag.current = null;
              }}
              onPointerMove={(e) => {
                const d = drag.current;
                if (d?.id !== e.pointerId || d.part !== part || e.clientX === d.x) return;
                const next = move(part, d.start, d.zoom, (e.clientX - d.x) / d.pixels);
                Object.assign(d, next, { x: e.clientX });
              }}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.preventDefault();
                e.stopPropagation();
                move(part, left, zoom, (e.key === 'ArrowLeft' ? -1 : 1) / (zoom * 10));
              }}
            >
              {part !== 'pan' && (
                <span className="size-[10px] rounded-full border-2 border-[#8a8a8a] bg-[#313131] group-hover:border-[#b0b0b0]" />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
