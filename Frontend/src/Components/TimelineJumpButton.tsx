import type { CSSProperties } from 'react';

export default function TimelineJumpButton({
  label,
  viewportX,
  viewportWidth,
  className,
  style,
  onJump,
}: {
  label: string;
  viewportX: number;
  viewportWidth: number;
  className: string;
  style?: CSSProperties;
  onJump: () => void;
}) {
  const align =
    viewportX < 10
      ? 'justify-start [--tip:0%]'
      : viewportX > viewportWidth - 10
        ? '-translate-x-full justify-end [--tip:100%]'
        : '-translate-x-1/2 justify-center [--tip:50%]';
  return (
    <button
      type="button"
      data-timeline-jump
      aria-label={label}
      title={label}
      className={`absolute flex w-5 cursor-pointer items-end rounded-sm ${align} ${className}`}
      style={style}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onJump();
      }}
    >
      <span
        aria-hidden="true"
        className="h-2 w-3 bg-accent [clip-path:polygon(0_0,100%_0,var(--tip)_100%)]"
      />
    </button>
  );
}
