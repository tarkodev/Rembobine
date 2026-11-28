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
    focus: number;
  } | null>(null);
  const left = Math.max(0, Math.min(start, 1 - 1 / zoom));
  const right = left + 1 / zoom;

  // Keep the same focus throughout a drag, including when expanding brings the playhead into view.
  const focus = playhead >= left && playhead <= right ? playhead : (left + right) / 2;

  function move(part: Part, origin: number, scale: number, delta: number, anchor: number) {
    const width = 1 / scale;
    const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
    if (part === 'pan') {
      onChange(clamp(origin + delta, 0, 1 - width), scale);
      return;
    }

    const end = origin + width;
    const minWidth = 1 / maxZoom;
    const targetStart = clamp(anchor - minWidth / 2, 0, 1 - minWidth);
    const available = width - minWidth;
    const leftShare = available > 1e-8 ? clamp((targetStart - origin) / available, 0, 1) : 0.5;
    const grabbedShare = part === 'start' ? leftShare : 1 - leftShare;
    const outward = part === 'start' ? -delta : delta;
    // At a pinned edge, use the opposite handle's travel to control the zoom.
    const travelShare = grabbedShare > 0 ? grabbedShare : 1;
    if (outward < 0) {
      const progress = available > 0 ? Math.min(1, -outward / (available * travelShare)) : 1;
      const start = origin + (targetStart - origin) * progress;
      onChange(start, progress === 1 ? maxZoom : 1 / (width - available * progress));
      return;
    }
    const widthChange = outward / travelShare;
    let start = Math.max(0, origin - widthChange * leftShare);
    let stop = Math.min(1, end + widthChange * (1 - leftShare));
    // Beyond the grabbed end's limit, continued outward movement can still reveal the full replay.
    if (part === 'start') stop = Math.min(1, stop + Math.max(0, outward - origin));
    else start = Math.max(0, start - Math.max(0, outward - (1 - end)));
    onChange(start, 1 / Math.max(minWidth, stop - start));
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
      focus,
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
                if (d?.id !== e.pointerId || d.part !== part) return;
                move(part, d.start, d.zoom, (e.clientX - d.x) / d.pixels, d.focus);
              }}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.preventDefault();
                e.stopPropagation();
                move(part, left, zoom, (e.key === 'ArrowLeft' ? -1 : 1) / (zoom * 10), focus);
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
