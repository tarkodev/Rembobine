import { useRef, type PointerEvent } from 'react';

type Part = 'start' | 'pan' | 'end';
const grip = 12;
const reserved = 2 * grip + 12;

export default function TimelineNavigator({
  start,
  zoom,
  maxZoom,
  onChange,
}: {
  start: number;
  zoom: number;
  maxZoom: number;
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
    if (part === 'pan') {
      onChange(clamp(origin + delta, 0, 1 - width), scale);
    } else if (part === 'start') {
      const end = origin + width;
      const next = clamp(origin + delta, 0, end - 1 / maxZoom);
      onChange(next, 1 / (end - next));
    } else {
      const end = clamp(origin + width + delta, origin + 1 / maxZoom, 1);
      onChange(origin, 1 / (end - origin));
    }
  }

  function begin(e: PointerEvent<HTMLButtonElement>, part: Part) {
    const pixels = (track.current?.clientWidth ?? 0) - reserved;
    if (e.button !== 0 || drag.current || pixels <= 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, x: e.clientX, pixels, start: left, zoom, part };
  }

  return (
    <div ref={track} className="relative my-1 h-5 w-full shrink-0 select-none touch-none">
      <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-base-300" />
      <div
        className="absolute inset-y-0 flex items-center"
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
                  ? 'group flex h-full flex-1 cursor-grab items-center active:cursor-grabbing'
                  : 'group grid h-full w-3 cursor-ew-resize place-items-center'
              }
              onPointerDown={(e) => begin(e, part)}
              onLostPointerCapture={() => {
                drag.current = null;
              }}
              onPointerMove={(e) => {
                const d = drag.current;
                if (d?.id === e.pointerId && d.part === part)
                  move(part, d.start, d.zoom, (e.clientX - d.x) / d.pixels);
              }}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.preventDefault();
                e.stopPropagation();
                move(part, left, zoom, (e.key === 'ArrowLeft' ? -1 : 1) / (zoom * 10));
              }}
            >
              <span
                className={
                  part === 'pan'
                    ? 'h-1.5 w-full rounded bg-gray-400 group-hover:bg-accent'
                    : 'size-3 rounded-full border-2 border-gray-400 bg-base-200 group-hover:border-accent'
                }
              />
            </button>
          );
        })}
      </div>
    </div>
  );
}
