import { useId } from 'react';
import type { CanvasMode, GameSetting, Settings, VideoFraming } from '../../Models/types';

const framingDescriptions: Record<VideoFraming, string> = {
  Fit: 'Keep the full image and its proportions. Black bars may appear.',
  Fill: 'Zoom in to fill the video. Edges and parts of the HUD may be cropped.',
  Stretch: 'Stretch the full image to the edges. Shapes may look wider or taller.',
};

// The same 4:3 view in all three previews. The sun makes distortion visible.
const previewScaling = { Fit: 'xMidYMid meet', Fill: 'xMidYMid slice', Stretch: 'none' };

function FramingPreview({ mode }: { mode: VideoFraming }) {
  return (
    <svg
      aria-hidden="true"
      className="w-16 max-w-full aspect-video rounded bg-neutral-950 overflow-hidden"
      viewBox="0 0 64 48"
      preserveAspectRatio={previewScaling[mode]}
    >
      <path fill="#7181ce" d="M0 0h64v48H0z" />
      <circle cx="45" cy="14" r="9" fill="#ffe5a8" />
      <path fill="#d2e0ff" d="M0 33 20 9 42 35 55 21 64 32V48H0z" />
      <path fill="#53619e" d="M0 33 14 16 17 21 21 17 28 19 42 35 55 24 64 34V48H0z" />
      <path fill="#223467" d="M0 27 18 39 36 29 44 31 64 20V48H0z" />
    </svg>
  );
}

interface ChoicesProps<T extends string> {
  title: string;
  options: readonly T[];
  description: string;
  globalValue: T;
  override?: T | null;
  onChange: (choice: T) => void;
  onReset?: () => void;
  preview?: (choice: T) => React.ReactNode;
}

function Choices<T extends string>({
  title,
  options,
  description,
  globalValue,
  override,
  onChange,
  onReset,
  preview,
}: ChoicesProps<T>) {
  const id = useId();
  const selected = onReset ? override : globalValue;
  return (
    <fieldset className="min-w-0" aria-label={title} aria-describedby={id}>
      <div className="flex items-center justify-between flex-wrap gap-1">
        <span className="font-semibold">{title}</span>
        {onReset && (
          <label className="flex items-center gap-1.5 text-xs cursor-pointer">
            <input
              type="radio"
              name={id}
              className="radio radio-primary radio-xs"
              checked={override == null}
              onChange={onReset}
            />
            Use global ({globalValue})
          </label>
        )}
      </div>
      <div className="grid grid-flow-col auto-cols-fr gap-2 mt-2">
        {options.map((option) => (
          <label key={option} className="relative min-w-0">
            <input
              type="radio"
              name={id}
              value={option}
              checked={selected === option}
              onChange={() => onChange(option)}
              className="peer absolute inset-0 w-full h-full opacity-0 cursor-pointer"
            />
            <span className="flex flex-col items-center gap-1.5 py-2 px-1 text-sm font-semibold rounded-lg border border-base-400 bg-base-300 transition-colors peer-hover:bg-base-100 peer-checked:border-primary peer-checked:bg-primary/10 peer-focus-visible:outline-2 peer-focus-visible:outline-primary">
              {preview?.(option)}
              {option}
            </span>
          </label>
        ))}
      </div>
      <p className="text-xs opacity-75 mt-2" id={id}>
        {description}
      </p>
    </fieldset>
  );
}

interface CaptureFramingProps {
  settings: Pick<Settings, 'canvasMode' | 'videoFraming'>;
  game?: GameSetting;
  onCanvasChange: (value: CanvasMode) => void;
  onFramingChange: (value: VideoFraming) => void;
  onResetCanvas?: () => void;
  onResetFraming?: () => void;
}

export default function CaptureFramingFields({
  settings,
  game,
  onCanvasChange,
  onFramingChange,
  onResetCanvas,
  onResetFraming,
}: CaptureFramingProps) {
  const canvas = game?.canvasModeOverride ?? settings.canvasMode;
  const framing = game?.videoFramingOverride ?? settings.videoFraming;
  return (
    <div className="bg-base-200 rounded-lg border border-base-400 p-4 space-y-4">
      <Choices<CanvasMode>
        title="Video size"
        options={['Dynamic', 'Native']}
        description={
          canvas === 'Dynamic'
            ? 'Start as soon as the game is ready. The video stays at the selected 16:9 resolution as the window changes.'
            : 'Wait for the initial window size. Keep its aspect ratio and use the selected resolution as a height limit.'
        }
        globalValue={settings.canvasMode}
        override={game?.canvasModeOverride}
        onChange={onCanvasChange}
        onReset={onResetCanvas}
      />
      <Choices<VideoFraming>
        title="Framing"
        options={['Fit', 'Fill', 'Stretch']}
        description={framingDescriptions[framing]}
        globalValue={settings.videoFraming}
        override={game?.videoFramingOverride}
        onChange={onFramingChange}
        onReset={onResetFraming}
        preview={(mode) => <FramingPreview mode={mode} />}
      />
    </div>
  );
}
