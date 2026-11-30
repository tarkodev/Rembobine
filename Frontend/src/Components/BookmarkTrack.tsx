import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Skull, type LucideIcon } from 'lucide-react';
import { BookmarkType, type Bookmark } from '../Models/types';
import type { BookmarkRange } from '../Utils/BookmarkUtils';
import { formatTime, formatTimecode, timeStringToSeconds } from '../Utils/NumberUtils';
import TimelineJumpButton from './TimelineJumpButton';

interface BookmarkTrackProps {
  bookmarks: Bookmark[];
  ranges: ReadonlyMap<number, BookmarkRange>;
  selectedBookmarkId?: number;
  duration: number;
  icons: Record<BookmarkType, LucideIcon>;
  label: (type: BookmarkType) => string;
  screenshotPreviewUrl: (bookmark: Bookmark) => string;
  onSelect: (bookmark: Bookmark, trigger: HTMLElement) => void;
  onJump?: (time: number) => void;
  onDelete?: (id: number) => void;
  fullscreen?: boolean;
  rulerWidth?: number;
  viewportWidth?: number;
  timecodeLeft?: number;
  timecodeWidth?: number;
}

interface Marker {
  bookmark: Bookmark;
  time: number;
  range?: BookmarkRange;
}

function markerTimeLabel({ bookmark, time }: Marker) {
  return bookmark.type === BookmarkType.ScreenshotSaved ? formatTime(time) : formatTimecode(time);
}

const MARKER_WIDTH = 22;
const MARKER_PITCH = MARKER_WIDTH + 4;
const PREVIEW_WIDTH = 160;
const stemHeight = (row: number, fullscreen: boolean) => (fullscreen ? 9 : 12) + row * MARKER_PITCH;

function BookmarkJump({
  markers,
  positions,
  width,
  duration,
  viewportLeft,
  viewportWidth,
  fullscreen,
  label,
  onJump,
}: {
  markers: Marker[];
  positions: { center: number; row: number }[];
  width: number;
  duration: number;
  viewportLeft: number;
  viewportWidth: number;
  fullscreen: boolean;
  label: BookmarkTrackProps['label'];
  onJump: (time: number) => void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<Marker | null>(null);

  useEffect(() => {
    const origin = layer.current!;
    const surface = origin.closest<HTMLElement>('[data-bookmark-surface]')!;
    const clear = () => setActive(null);
    const move = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || event.pointerType === 'touch') return clear();
      if (origin.contains(target)) return;
      if (event.buttons || target.closest('[data-segment-grip]')) return clear();
      const icon = target.closest<HTMLElement>('[data-bookmark-control]');
      if (!icon && target.closest('button')) return clear();
      const bounds = origin.getBoundingClientRect();
      const x = event.clientX - bounds.left;
      const above = bounds.bottom - event.clientY;
      if (x < viewportLeft || x > viewportLeft + viewportWidth) return clear();
      if (!icon && (above > bounds.height || (fullscreen && above < -10))) return clear();
      let closest: Marker | null = null;
      let distance = 10;
      for (let i = 0; i < positions.length; i++) {
        const marker = markers[i];
        const tip = (marker.time / duration) * width;
        if (tip < viewportLeft || tip > viewportLeft + viewportWidth) continue;
        if (icon) {
          if (marker.bookmark.id === Number(icon.dataset.bookmarkControl)) {
            closest = marker;
            break;
          }
          continue;
        }
        const { center, row } = positions[i];
        const height = stemHeight(row, fullscreen);
        if (above > height) continue;
        // Follow a displaced icon's diagonal stem, then its timestamp down the timeline.
        const stemX = tip + (center - tip) * (Math.max(0, above) / height);
        const delta = Math.abs(stemX - x);
        if (delta < distance) {
          distance = delta;
          closest = marker;
        }
      }
      setActive(closest);
    };
    clear();
    surface.addEventListener('pointermove', move);
    surface.addEventListener('pointerover', move);
    surface.addEventListener('pointerleave', clear);
    surface.addEventListener('pointercancel', clear);
    surface.addEventListener('scroll', clear);
    window.addEventListener('blur', clear);
    return () => {
      surface.removeEventListener('pointermove', move);
      surface.removeEventListener('pointerover', move);
      surface.removeEventListener('pointerleave', clear);
      surface.removeEventListener('pointercancel', clear);
      surface.removeEventListener('scroll', clear);
      window.removeEventListener('blur', clear);
    };
  }, [markers, positions, width, duration, viewportLeft, viewportWidth, fullscreen]);

  const x = active ? (active.time / duration) * width : 0;
  return (
    <div ref={layer} className="pointer-events-none absolute inset-0 z-20">
      {active && (
        <TimelineJumpButton
          label={`Go to ${label(active.bookmark.type)} at ${active.bookmark.time}`}
          viewportX={x - viewportLeft}
          viewportWidth={viewportWidth}
          className={`pointer-events-auto bottom-0 ${fullscreen ? 'h-[9px]' : 'h-3'}`}
          style={{ left: x }}
          onJump={() => onJump(active.time)}
        />
      )}
    </div>
  );
}

// Fit the icons near their timestamps with a fixed gap. Adjacent runs slide together
// continuously as zoom changes. Additional rows are needed only when one row is full.
function layoutMarkers(
  markers: Marker[],
  width: number,
  duration: number,
  timecodeLeft: number,
  timecodeWidth: number,
) {
  // Pack the bottom row without the timecode interval, then insert that interval back.
  const halfIcon = MARKER_WIDTH / 2;
  const gapStart = Math.max(0, timecodeLeft - halfIcon);
  const gap = timecodeWidth > 0 ? timecodeLeft + timecodeWidth - gapStart : 0;
  const capacity = Math.max(
    1,
    Math.floor(
      (width - timecodeWidth - (timecodeWidth ? halfIcon : 0) + MARKER_PITCH - MARKER_WIDTH) /
        MARKER_PITCH,
    ),
  );
  const rows = Math.max(1, Math.ceil(markers.length / capacity));
  const positions = new Array<{ center: number; row: number; ordinal?: string }>(markers.length);
  for (let row = 0; row < rows; row++) {
    const count = Math.ceil((markers.length - row) / rows);
    const reserved = row === 0 ? gap : 0;
    const maxLeft = Math.max(0, width - reserved - MARKER_WIDTH - (count - 1) * MARKER_PITCH);
    const runs: { first: number; count: number; sum: number }[] = [];
    for (let i = 0; i < count; i++) {
      const x = (markers[i * rows + row].time / duration) * width;
      const iconLeft = x - halfIcon;
      const packedLeft = iconLeft - Math.max(0, Math.min(reserved, iconLeft - gapStart));
      const run = { first: i, count: 1, sum: packedLeft - i * MARKER_PITCH };
      let previous;
      while (
        (previous = runs[runs.length - 1]) &&
        previous.sum / previous.count > run.sum / run.count
      ) {
        runs.pop();
        run.first = previous.first;
        run.count += previous.count;
        run.sum += previous.sum;
      }
      runs.push(run);
    }
    for (const run of runs) {
      const left = Math.min(maxLeft, Math.max(0, run.sum / run.count));
      for (let j = 0; j < run.count; j++) {
        const i = run.first + j;
        const index = i * rows + row;
        const iconLeft = left + i * MARKER_PITCH;
        // Release the offset gradually as the timestamp leaves the viewport. A hard
        // switch here makes the stem jump by the entire width of the clock.
        const offset = Math.min(reserved, Math.max(0, reserved + iconLeft - gapStart));
        positions[index] = {
          center: iconLeft + halfIcon + offset,
          row,
          ordinal:
            rows > 1
              ? `${index + 1} of ${markers.length}`
              : run.count > 1
                ? `${j + 1} of ${run.count}`
                : undefined,
        };
      }
    }
  }
  return { positions, rows };
}

export default memo(function BookmarkTrack({
  bookmarks,
  ranges,
  selectedBookmarkId,
  duration,
  icons,
  label,
  screenshotPreviewUrl,
  onSelect,
  onJump,
  onDelete,
  fullscreen = false,
  rulerWidth,
  viewportWidth,
  timecodeLeft = 0,
  timecodeWidth = 0,
}: BookmarkTrackProps) {
  const track = useRef<HTMLDivElement>(null);
  const previewId = useId();
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const width = rulerWidth ?? measuredWidth;
  const [hovered, setHovered] = useState<{ id: number; width: number; anchor?: DOMRect } | null>(
    null,
  );
  const anchor = hovered?.anchor;
  useEffect(() => {
    if (!anchor) return;
    const dismiss = () => setHovered(null);
    window.addEventListener('resize', dismiss);
    document.addEventListener('scroll', dismiss, true);
    return () => {
      window.removeEventListener('resize', dismiss);
      document.removeEventListener('scroll', dismiss, true);
    };
  }, [anchor]);
  const measureTrack = rulerWidth === undefined;
  useLayoutEffect(() => {
    if (!measureTrack) return;
    const element = track.current!;
    const measure = () => setMeasuredWidth(element.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [measureTrack]);

  const markers = useMemo(
    () =>
      bookmarks
        .flatMap((bookmark): Marker[] => {
          const sourceTime = timeStringToSeconds(bookmark.time);
          if (!Number.isFinite(sourceTime) || sourceTime < 0) return [];
          // A final frame can round slightly past the duration reported by the decoder.
          const time = Math.min(sourceTime, duration);
          return [{ bookmark, time, range: ranges.get(bookmark.id) }];
        })
        .sort((a, b) => a.time - b.time),
    [bookmarks, ranges, duration],
  );
  const activeBandId = hovered && ranges.has(hovered.id) ? hovered.id : selectedBookmarkId;
  const activeMarker = markers.find((marker) => marker.bookmark.id === activeBandId);
  const { positions, rows } = useMemo(
    () =>
      width > 0 && duration > 0
        ? layoutMarkers(markers, width, duration, timecodeLeft, timecodeWidth)
        : { positions: [], rows: 1 },
    [markers, width, duration, timecodeLeft, timecodeWidth],
  );

  const markerDescription = (marker: Marker) => {
    const { bookmark, range } = marker;
    const name = `${label(bookmark.type)}${bookmark.subtype ? ` · ${bookmark.subtype}` : ''}`;
    if (!range) return `${name} · ${markerTimeLabel(marker)}`;
    const description =
      bookmark.type === BookmarkType.Kill || bookmark.type === BookmarkType.Goal
        ? `${name} · ${markerTimeLabel(marker)}`
        : name;
    return `${description} · ${formatTimecode(range.start)} – ${formatTimecode(range.end)} (${formatTimecode(range.end - range.start)})`;
  };

  return (
    <div
      ref={track}
      className={`z-20 pointer-events-none ${fullscreen ? 'absolute inset-x-[6px] bottom-[calc(50%+2px)]' : 'relative w-full'}`}
      style={{
        height: (fullscreen ? 31 : markers.length ? 52 : 42) + (rows - 1) * MARKER_PITCH,
        // Keep diagonal stems clear of the transparent clock on the lowest row.
        clipPath: timecodeWidth
          ? `polygon(0 0, 100% 0, 100% 100%, 0 100%, 0 calc(100% - 12px), ${timecodeLeft + timecodeWidth}px calc(100% - 12px), ${timecodeLeft + timecodeWidth}px calc(100% - 34px), 0 calc(100% - 34px))`
          : undefined,
      }}
    >
      {activeMarker?.range && activeMarker.range.end > activeMarker.range.start && (
        <span
          data-bookmark-range={activeMarker.bookmark.id}
          aria-hidden="true"
          className="absolute bottom-0 z-10 h-[5px] bg-[#efaf2b]"
          style={{
            left: `${(activeMarker.range.start / duration) * 100}%`,
            width: `${((activeMarker.range.end - activeMarker.range.start) / duration) * 100}%`,
          }}
        />
      )}
      {positions.map(({ center, row, ordinal }, index) => {
        const marker = markers[index];
        const { bookmark, time } = marker;
        const timestampX = (time / duration) * width;
        if (timestampX < timecodeLeft) return null;
        const stemDelta = timestampX - center;
        // Include the whole stroke in the SVG's paint bounds as it changes direction.
        const stemLeft = Math.min(0, stemDelta) - 1;
        const hasPreview = bookmark.type === BookmarkType.ScreenshotSaved;
        const preview =
          hasPreview && hovered?.id === bookmark.id && hovered.width === width ? anchor : undefined;
        const highlight = (trigger: HTMLButtonElement) =>
          setHovered({
            id: bookmark.id,
            width,
            anchor: hasPreview ? trigger.getBoundingClientRect() : undefined,
          });
        const Icon = icons[bookmark.type] ?? Skull;
        const stem = stemHeight(row, fullscreen);
        return (
          <button
            key={bookmark.id}
            type="button"
            data-bookmark-control={bookmark.id}
            aria-label={`${label(bookmark.type)} at ${bookmark.time}${ordinal ? `, ${ordinal}` : ''}`}
            title={hasPreview ? undefined : markerDescription(marker)}
            aria-describedby={preview ? previewId : undefined}
            className="absolute z-10 flex -translate-x-1/2 cursor-pointer items-center justify-center rounded-full bg-[#efaf2b] text-[#25272e] pointer-events-auto"
            style={{ left: center, bottom: stem, width: MARKER_WIDTH, height: MARKER_WIDTH }}
            onPointerEnter={(e) => {
              if (e.pointerType !== 'touch') highlight(e.currentTarget);
            }}
            onPointerLeave={() => setHovered(null)}
            onFocus={(e) => highlight(e.currentTarget)}
            onBlur={() => setHovered(null)}
            onClick={(e) => {
              e.stopPropagation();
              setHovered(null);
              onSelect(bookmark, e.currentTarget);
            }}
            onContextMenu={(e) => {
              if (!onDelete) return;
              e.preventDefault();
              setHovered(null);
              onDelete(bookmark.id);
            }}
          >
            <Icon size={16} strokeWidth={2.5} />
            <svg
              aria-hidden="true"
              width={Math.abs(stemDelta) + 2}
              height={stem}
              className="absolute top-full pointer-events-none overflow-hidden"
              style={{ left: MARKER_WIDTH / 2 + stemLeft }}
            >
              <line
                x1={-stemLeft}
                y1="0"
                x2={stemDelta - stemLeft}
                y2="100%"
                stroke="#efaf2b"
                strokeWidth="1.5"
              />
            </svg>
            {preview &&
              createPortal(
                <div
                  id={previewId}
                  role="tooltip"
                  className="pointer-events-none fixed z-[85] overflow-hidden rounded-md bg-base-300 text-center text-xs text-white shadow-lg ring-1 ring-white/15"
                  style={{
                    width: PREVIEW_WIDTH,
                    left: Math.max(
                      4,
                      Math.min(
                        window.innerWidth - PREVIEW_WIDTH - 4,
                        preview.left + preview.width / 2 - PREVIEW_WIDTH / 2,
                      ),
                    ),
                    ...(preview.top > 125
                      ? { bottom: window.innerHeight - preview.top + 5 }
                      : { top: preview.bottom + 5 }),
                  }}
                >
                  <img
                    src={screenshotPreviewUrl(bookmark)}
                    alt=""
                    className="h-[90px] w-full bg-black object-contain"
                    onError={(e) => {
                      e.currentTarget.hidden = true;
                    }}
                  />
                  <span className="block py-1 tabular-nums">{markerTimeLabel(marker)}</span>
                </div>,
                document.body,
              )}
          </button>
        );
      })}
      {onJump && positions.length > 0 && (
        <BookmarkJump
          markers={markers}
          positions={positions}
          width={width}
          duration={duration}
          viewportLeft={timecodeLeft}
          viewportWidth={viewportWidth ?? width}
          fullscreen={fullscreen}
          label={label}
          onJump={onJump}
        />
      )}
    </div>
  );
});
