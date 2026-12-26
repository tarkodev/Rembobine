import { useId, useRef, useState } from 'react';
import { Scissors, Trash2 } from 'lucide-react';
import Button from './Button';
import DropdownChevron from './DropdownChevron';

interface Props {
  busy: boolean;
  hasSegments: boolean;
  onCut: (deleteOriginal: boolean) => void;
}

export default function LosslessCutButton({ busy, hasSegments, onCut }: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);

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
          setConfirming(false);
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
          Lossless cuts can include extra frames before and after each selection. For precise cuts,
          use Create Clip with Quick Cut off.
          {confirming && (
            <strong className="mt-1 block text-error">
              The original will be permanently deleted after verification.
            </strong>
          )}
        </div>
        <Button
          type="button"
          variant={confirming ? 'danger' : 'ghost'}
          size="sm"
          className="justify-start gap-2 px-2 hover:text-error"
          title="Export the selected segments and delete the original session"
          disabled={busy || !hasSegments}
          onClick={(event) => {
            if (!confirming) {
              setConfirming(true);
              return;
            }
            closeMenu();
            if (event.detail <= 1) onCut(true);
          }}
        >
          <span aria-hidden="true" className="inline-flex items-center gap-1">
            <Scissors size={16} />
            <Trash2 size={16} />
          </span>
          <span className="grid justify-items-start whitespace-nowrap">
            <span className={`col-start-1 row-start-1 ${confirming ? 'invisible' : ''}`}>
              Cut &amp; Delete
            </span>
            {confirming && <span className="col-start-1 row-start-1">Confirm</span>}
          </span>
        </Button>
      </div>
    </>
  );
}
