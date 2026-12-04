import { useState } from 'react';
import { type Content, type Segment } from '../Models/types';
import { formatTime } from '../Utils/NumberUtils';
import Button from './Button';

export interface CutRange {
  id: number;
  start: number;
  end: number;
}

function remainingRanges(selected: CutRange[], duration: number): CutRange[] {
  const ranges: CutRange[] = [];
  let cursor = 0;
  for (const range of [...selected].sort((a, b) => a.start - b.start)) {
    if (cursor < range.start)
      ranges.push({ id: -ranges.length - 1, start: cursor, end: range.start });
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < duration) ranges.push({ id: -ranges.length - 1, start: cursor, end: duration });
  return ranges;
}

export default function SessionCutDialog({
  video,
  segments,
  duration,
  separate,
  onCancel,
  onCut,
}: {
  video: Content;
  segments: Segment[];
  duration: number;
  separate: boolean;
  onCancel: () => void;
  onCut: (ranges: CutRange[]) => void;
}) {
  const [remove, setRemove] = useState(false);
  const selected = segments.map((s) => ({
    id: s.id,
    start: s.startTime,
    end: Math.min(duration, s.endTime),
  }));
  const kept = remove ? remainingRanges(selected, duration) : selected;
  const total = kept.reduce((sum, r) => sum + r.end - r.start, 0);
  const count = separate ? kept.length : 1;
  return (
    <>
      <h2 className="text-xl font-semibold">Lossless Cut</h2>
      <p className="mt-2 text-sm text-gray-300">
        Replace {video.title || video.fileName} with the passages you keep.
      </p>
      <fieldset className="flex flex-col gap-2 my-4">
        {[false, true].map((value) => (
          <label key={String(value)} className="flex items-center gap-2 cursor-pointer">
            <input
              type="radio"
              name="cutSelection"
              className="radio radio-sm radio-accent"
              checked={remove === value}
              onChange={() => setRemove(value)}
            />
            {value ? 'Remove selected segments' : 'Keep selected segments'}
          </label>
        ))}
      </fieldset>
      <div className="max-h-44 overflow-y-auto rounded-lg bg-base-200 p-3 text-sm tabular-nums">
        {kept.length
          ? kept.map((r) => (
              <div key={r.id}>
                {formatTime(r.start)} – {formatTime(r.end)}
              </div>
            ))
          : 'No footage would remain.'}
      </div>
      {kept.length > 0 && (
        <p className="mt-3 font-medium">
          {count} Full Session{count === 1 ? '' : 's'} · about {formatTime(total)} total
        </p>
      )}
      <p className="mt-2 text-sm text-gray-400">
        Each passage can start at the preceding keyframe. All original audio tracks are copied at
        their recorded volume.
      </p>
      <div className="modal-action">
        <Button variant="primary" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant="danger"
          disabled={!kept.length || kept.some((r) => r.end <= r.start)}
          onClick={() => onCut(kept)}
        >
          Replace session
        </Button>
      </div>
    </>
  );
}
