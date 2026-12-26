import { useMemo, useEffect, useState } from 'react';
import { useAppState } from '../../Context/AppStateContext';
import type { GameQualityOverride, GameRecordingModeOverride } from '../../Models/types';
import { clampInt, timeStringToSeconds } from '../../Utils/NumberUtils';

type Limits = Pick<GameRecordingModeOverride, 'replayBufferDuration' | 'replayBufferMaxSize'>;
type Rate = Pick<GameQualityOverride, 'rateControl' | 'bitrate' | 'maxBitrate'>;

interface ReplayBufferFieldsProps {
  value: Limits;
  quality: Rate | GameQualityOverride;
  game?: string;
  onChange?: (patch: Partial<Limits>) => void;
}

export default function ReplayBufferFields({
  value,
  quality,
  game,
  onChange,
}: ReplayBufferFieldsProps) {
  const { content, presetMaxBitrates } = useAppState();
  const [length, setLength] = useState(String(value.replayBufferDuration));
  const [size, setSize] = useState(String(value.replayBufferMaxSize));
  useEffect(() => setLength(String(value.replayBufferDuration)), [value.replayBufferDuration]);
  useEffect(() => setSize(String(value.replayBufferMaxSize)), [value.replayBufferMaxSize]);

  // File averages include every audio track. Ignore imports, re-encodes and very short samples.
  const sample = useMemo(() => {
    const rates = content
      .filter(
        (c) =>
          (game === undefined || c.game === game) &&
          (c.type === 'Session' || c.type === 'Buffer') &&
          !c.compressed &&
          !c.isImported &&
          c.fileSizeKb > 0 &&
          c.duration,
      )
      .map((c) => ({ seconds: timeStringToSeconds(c.duration), size: c.fileSizeKb / 1024 }))
      .filter((c) => Number.isFinite(c.seconds) && c.seconds >= 5)
      .map((c) => c.size / c.seconds)
      .sort((a, b) => a - b);
    const middle = Math.floor(rates.length / 2);
    const median =
      rates.length === 0
        ? 0
        : rates.length % 2
          ? rates[middle]
          : (rates[middle - 1] + rates[middle]) / 2;
    return { count: rates.length, median, highest: rates[rates.length - 1] ?? 0 };
  }, [content, game]);

  // A named game preset is resolved by the recorder. Its stored custom fields can be stale.
  const rate =
    'preset' in quality && quality.preset !== 'custom'
      ? (presetMaxBitrates?.[quality.preset] ?? 0)
      : quality.rateControl === 'CBR'
        ? quality.bitrate
        : quality.rateControl === 'VBR'
          ? quality.maxBitrate
          : 0;
  const seconds = clampInt(length, 5, 600, value.replayBufferDuration);
  const capacity = clampInt(size, 100, 5000, value.replayBufferMaxSize);
  const targetSize = Math.ceil((rate * 1_000_000 * seconds) / (8 * 1024 ** 2));
  const largest = Math.ceil(sample.highest * seconds);
  const mayBeShort = Math.max(largest, targetSize) > capacity;
  const fields = [
    {
      key: 'replayBufferDuration',
      label: 'Buffer Duration',
      min: 5,
      max: 600,
      unit: 'sec',
      text: length,
      setter: setLength,
      result: seconds,
    },
    {
      key: 'replayBufferMaxSize',
      label: 'Buffer Maximum Size',
      min: 100,
      max: 5000,
      unit: 'MiB',
      text: size,
      setter: setSize,
      result: capacity,
    },
  ] as const;
  return (
    <>
      {onChange &&
        fields.map(({ key, label, min, max, unit, text, setter, result }) => {
          const id = game === undefined ? key : 'game-' + key;
          return (
            <div className="form-control w-full" key={key}>
              <label htmlFor={id} className="label text-base-content px-0 !block">
                <span className="label-text">{label}</span>
              </label>
              <div className="relative w-full">
                <input
                  id={id}
                  type="number"
                  name={id}
                  min={min}
                  max={max}
                  value={text}
                  onChange={(e) => setter(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                  }}
                  onWheel={(e) => e.currentTarget.blur()}
                  onBlur={() => {
                    if (text === String(value[key])) return;
                    setter(String(result));
                    if (result !== value[key]) onChange({ [key]: result });
                  }}
                  className={`input input-bordered ${game === undefined ? 'bg-base-200' : 'bg-base-300'} w-full pr-12 outline-none focus:border-base-400`}
                />
                <span className="absolute inset-y-0 right-3 flex items-center text-sm opacity-60 pointer-events-none">
                  {unit}
                </span>
              </div>
            </div>
          );
        })}
      <div
        className="col-span-2 text-xs leading-relaxed text-gray-400"
        role="status"
        aria-label={game === undefined ? 'Replay estimate' : 'Game replay estimate'}
      >
        {!onChange && (
          <p>
            Global buffer settings apply here ({seconds} s, {capacity.toLocaleString()} MiB).
          </p>
        )}
        {sample.count > 0 && (
          <p>
            For {seconds} s, the median bitrate of {sample.count} original{' '}
            {sample.count === 1 ? 'recording' : 'recordings'}
            {game === undefined ? '' : ' of this game'} gives about{' '}
            {Math.ceil(sample.median * seconds).toLocaleString()} MiB. The highest file average
            gives {largest.toLocaleString()} MiB.
          </p>
        )}
        {targetSize > 0 && (
          <p>
            At {rate} Mbps the video alone needs about {targetSize.toLocaleString()} MiB.
          </p>
        )}
        {mayBeShort && (
          <p className="text-warning">
            The {capacity.toLocaleString()} MiB limit may shorten your replay.
          </p>
        )}
        <p>
          Fast action can use more. This limit covers buffered media. The encoder and app use
          additional memory.
        </p>
      </div>
    </>
  );
}
