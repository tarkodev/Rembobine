import { useId, useRef, type ReactNode } from 'react';
import { ChevronDown, Toolbox } from 'lucide-react';
import { useSettings } from '../Context/SettingsContext';
import type { Content, Screenshot } from '../Models/types';
import Button from './Button';
import VideoProcessingAction from './VideoProcessingAction';

export default function MediaToolsButton({
  media,
  children,
}: {
  media: Content | Screenshot;
  children?: ReactNode;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const isVideo = 'type' in media;
  const { enableAi } = useSettings();
  return (
    <>
      <Button
        ref={trigger}
        type="button"
        popoverTarget={id}
        disabled={isVideo && media.type === 'Session' && !enableAi}
        data-player-button
        size="sm"
        className="h-10 hover:text-accent"
      >
        <Toolbox size={20} /> Tools <ChevronDown size={14} />
      </Button>
      <div
        id={id}
        popover="auto"
        role="group"
        tabIndex={-1}
        aria-label={isVideo ? 'Video tools' : 'Screenshot tools'}
        data-player-button
        className="fixed inset-auto m-0 w-52 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-base-400 bg-base-300 p-1 text-sm shadow-lg"
        onBeforeToggle={(event) => {
          const button = trigger.current;
          if (event.newState !== 'open' || !button) return;
          const rect = button.getBoundingClientRect();
          const menu = event.currentTarget;
          menu.style.right = `clamp(8px, ${window.innerWidth - rect.right}px, calc(100vw - 13rem - 8px))`;
          menu.style.top = isVideo ? 'auto' : `${rect.bottom + 4}px`;
          menu.style.bottom = isVideo ? `${window.innerHeight - rect.top + 4}px` : 'auto';
          menu.style.maxHeight = `${Math.max(0, (isVideo ? rect.top : window.innerHeight - rect.bottom) - 12)}px`;
        }}
        onToggle={(event) => {
          const menu = event.currentTarget;
          if (menu.matches(':popover-open'))
            (menu.querySelector<HTMLButtonElement>('button:enabled') ?? menu).focus({
              preventScroll: true,
            });
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.hidePopover();
          trigger.current?.focus();
        }}
        onBlur={(event) => {
          if (
            event.relatedTarget &&
            event.relatedTarget !== trigger.current &&
            !event.currentTarget.contains(event.relatedTarget)
          )
            event.currentTarget.hidePopover();
        }}
        onClick={(event) => {
          if ((event.target as HTMLElement).closest('button:enabled'))
            event.currentTarget.hidePopover();
        }}
      >
        {children}
        {isVideo && <VideoProcessingAction video={media} />}
      </div>
    </>
  );
}
