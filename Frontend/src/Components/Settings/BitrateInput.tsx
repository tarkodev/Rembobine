import { useState, useEffect, useId } from 'react';
import type { GameQualityOverride } from '../../Models/types';
import { clampInt } from '../../Utils/NumberUtils';

const MIN_BITRATE_MBPS = 1;
const MAX_BITRATE_MBPS = 100;

type Rate = Pick<GameQualityOverride, 'rateControl' | 'bitrate' | 'minBitrate' | 'maxBitrate'>;

interface BitrateInputProps {
  label: string;
  value: number;
  onChange: (mbps: number) => void;
  className?: string;
}

// Whole Mbps, since recording bitrates are stored as integers
function BitrateInput({ label, value, onChange, className = 'bg-base-200' }: BitrateInputProps) {
  const id = useId();
  const [localValue, setLocalValue] = useState<string>(String(value));

  useEffect(() => {
    setLocalValue(String(value));
  }, [value]);

  const commit = () => {
    // Leave an untouched value alone, even one outside the range
    if (localValue === String(value)) return;

    const mbps = clampInt(localValue, MIN_BITRATE_MBPS, MAX_BITRATE_MBPS, value);
    setLocalValue(String(mbps));
    if (mbps !== value) onChange(mbps);
  };

  return (
    <div className="form-control">
      <label className="label" htmlFor={id}>
        <span className="label-text text-base-content">{label}</span>
      </label>
      <div className="relative w-full">
        <input
          id={id}
          type="number"
          value={localValue}
          onChange={(e) => setLocalValue(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
          // A focused number field changes with the mouse wheel, which the dropdown it replaced never did
          onWheel={(e) => e.currentTarget.blur()}
          min={MIN_BITRATE_MBPS}
          max={MAX_BITRATE_MBPS}
          step={1}
          className={`input input-bordered ${className} w-full pr-14 outline-none focus:border-base-400`}
        />
        <span className="absolute inset-y-0 right-3 flex items-center text-sm opacity-60 pointer-events-none">
          Mbps
        </span>
      </div>
    </div>
  );
}

export default function BitrateFields({
  value,
  onChange,
  className,
}: {
  value: Rate;
  onChange: (patch: Partial<Rate>) => void;
  className?: string;
}) {
  if (value.rateControl === 'CBR') {
    return (
      <BitrateInput
        label="Bitrate"
        value={value.bitrate}
        onChange={(bitrate) => onChange({ bitrate })}
        className={className}
      />
    );
  }
  if (value.rateControl !== 'VBR') return null;
  // minBitrate is the historical settings key for the target passed to OBS.
  return (
    <>
      <BitrateInput
        label="Target Bitrate"
        value={value.minBitrate}
        onChange={(target) =>
          onChange({ minBitrate: target, maxBitrate: Math.max(target, value.maxBitrate) })
        }
        className={className}
      />
      <BitrateInput
        label="Maximum Bitrate"
        value={value.maxBitrate}
        onChange={(max) =>
          onChange({ maxBitrate: max, minBitrate: Math.min(max, value.minBitrate) })
        }
        className={className}
      />
      <p className="col-span-2 text-xs opacity-70">
        At the target, video uses about {(value.minBitrate * 0.45).toFixed(1)} GB per hour, plus
        audio. Quiet scenes can use less. The maximum limits peaks.
      </p>
    </>
  );
}
