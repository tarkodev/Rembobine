import { useId, useRef, useState } from 'react';
import { Scissors, Trash2 } from 'lucide-react';
import Button from './Button';
import DropdownChevron from './DropdownChevron';

interface Props {
  busy: boolean;
  hasSegments: boolean;
  onCut: (deleteOriginal: boolean) => void;
  onPrecise: () => void;
}

export default function LosslessCutButton({ busy, hasSegments, onCut, onPrecise }: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  const closeMenu = () => {
    menu.current?.hidePopover();
    trigger.current?.focus();
  };

  return (
    <>
      <div className="join shrink-0">
        <Button
          type="button"
          data-player-button
          size="sm"
          className="join-item h-10 hover:text-accent"
          disabled={busy}
          title="Copy from the preceding keyframe into new Full Sessions and keep the original. Use Create Clip with Quick Cut off for precise boundaries."
          onClick={() => onCut(false)}
        >
          <Scissors size={20} />
          <span className="@max-[35rem]:sr-only">Lossless Cut</span>
        </Button>
        <Button
          ref={trigger}
          type="button"
          data-player-button
          size="sm"
          className="join-item h-10 px-2 hover:text-accent"
          disabled={busy}
          aria-label="Lossless Cut options"
          aria-expanded={menuOpen}
          popoverTarget={id}
        >
          <DropdownChevron open={menuOpen} />
        </Button>
      </div>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="group"
        data-player-button
        aria-label="Lossless Cut options"
        className="fixed inset-auto m-0 w-max max-w-[calc(100vw-1rem)] rounded-lg border border-base-400 bg-base-300 p-1 shadow-lg"
        onBeforeToggle={(event) => {
          setMenuOpen(event.newState === 'open');
          if (event.newState !== 'open' || !trigger.current) return;
          const rect = trigger.current.getBoundingClientRect();
          event.currentTarget.style.bottom = `${window.innerHeight - rect.top + 4}px`;
          event.currentTarget.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
        }}
        onToggle={(event) => {
          const panel = event.currentTarget;
          if (!panel.matches(':popover-open')) return;
          if (panel.getBoundingClientRect().left < 8)
            panel.style.right = `${window.innerWidth - panel.offsetWidth - 8}px`;
          panel.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true });
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeMenu();
          }
          if (event.key === 'Enter' && event.repeat) event.preventDefault();
        }}
        onBlur={(event) => {
          if (
            event.relatedTarget &&
            event.relatedTarget !== trigger.current &&
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            event.currentTarget.hidePopover();
          }
        }}
      >
        <div className="max-w-64 px-2 py-1 text-xs text-base-content/80" role="note">
          A lossless copy can include extra frames on either side. Review the saved cuts before
          deleting the original.
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="w-full justify-start gap-2 px-2"
          title="Encode these segments precisely once, even with Quick Cut on. Keep the original."
          disabled={busy || !hasSegments}
          onClick={() => {
            closeMenu();
            onPrecise();
          }}
        >
          <Scissors size={16} /> Create precise clip
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="w-full justify-start gap-2 px-2 hover:text-error"
          title="Save lossless copies, then review before deleting the original."
          disabled={busy || !hasSegments}
          onClick={(event) => {
            closeMenu();
            if (event.detail <= 1) onCut(true);
          }}
        >
          <Trash2 size={16} /> Cut &amp; Delete…
        </Button>
      </div>
    </>
  );
}
