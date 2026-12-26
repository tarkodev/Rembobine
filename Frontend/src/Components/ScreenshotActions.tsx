import { useId, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Ellipsis, FolderOpen, PenLine, Trash2 } from 'lucide-react';
import { useSettings } from '../Context/SettingsContext';
import { deletion } from '../Utils/Deletion';
import { useDeleteConfirmation } from '../Hooks/useDeleteConfirmation';
import { BookmarkType, type Screenshot } from '../Models/types';
import { getScreenshotUrl, openFileLocation } from '../Utils/FileUtils';
import { getScreenshotMediaId } from '../Utils/ScreenshotUtils';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import Button from './Button';
import SourceMediaActions from './SourceMediaActions';
import MediaViewerActions from './MediaViewerActions';
import InlineRenameInput from './InlineRenameInput';

interface ScreenshotRenameProps {
  screenshot: Screenshot;
  onClose: () => void;
}

export function ScreenshotRenameInput({ screenshot, onClose }: ScreenshotRenameProps) {
  return (
    <InlineRenameInput
      label="Rename screenshot"
      initialValue={screenshot.hasCustomTitle === false ? '' : screenshot.title}
      placeholder={screenshot.game || 'Screenshot'}
      onSave={(title) =>
        sendMessageToBackend('RenameScreenshot', {
          FilePath: screenshot.filePath,
          Title: title,
          SelectionId: screenshot.selectionId,
        })
      }
      onClose={onClose}
    />
  );
}

export function ScreenshotViewerActions({
  screenshot,
  onRename,
}: {
  screenshot: Screenshot;
  onRename: () => void;
}) {
  return (
    <>
      <MediaViewerActions
        media={screenshot}
        onRename={onRename}
        key={screenshot.selectionId ?? screenshot.filePath}
      >
        <SourceMediaActions
          bookmarkType={BookmarkType.ScreenshotSaved}
          mediaId={getScreenshotMediaId(screenshot)}
          previewUrl={getScreenshotUrl(screenshot)}
        />
      </MediaViewerActions>
    </>
  );
}

export type ScreenshotMenuAnchor = 'button' | { x: number; y: number };

interface ScreenshotCardMenuProps {
  screenshot: Screenshot;
  anchor: ScreenshotMenuAnchor | null;
  onOpen: () => void;
  onClose: () => void;
  onRename: () => void;
}

export function ScreenshotCardMenu({
  screenshot,
  anchor,
  onOpen,
  onClose,
  onRename,
}: ScreenshotCardMenuProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const menuId = useId();
  const confirmDelete = useDeleteConfirmation();
  const { manualDeleteMode, trashRetentionDays } = useSettings();
  const removal = deletion(manualDeleteMode, trashRetentionDays);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!anchor || !menu || !trigger) return;

    const rect = trigger.getBoundingClientRect();
    const gap = 4;
    const margin = 8;
    const maxLeft = window.innerWidth - menu.offsetWidth - margin;
    const maxTop = window.innerHeight - menu.offsetHeight - margin;
    const top =
      rect.bottom + gap <= maxTop ? rect.bottom + gap : rect.top - menu.offsetHeight - gap;
    const x = anchor === 'button' ? rect.right - menu.offsetWidth : anchor.x;
    const y = anchor === 'button' ? top : anchor.y;
    menu.style.left = `${Math.max(margin, Math.min(maxLeft, x))}px`;
    menu.style.top = `${Math.max(margin, Math.min(maxTop, y))}px`;
    menu.querySelector('button')?.focus({ preventScroll: true });

    const dismiss = onClose;
    const dismissOutside = (event: Event) => {
      if (
        event.target instanceof Node &&
        !menu.contains(event.target) &&
        !trigger.contains(event.target)
      )
        dismiss();
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      trigger.focus({ preventScroll: true });
    };

    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    document.addEventListener('keydown', dismissOnEscape, true);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
      document.removeEventListener('keydown', dismissOnEscape, true);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [anchor, onClose]);

  const runAction = (action: () => void) => {
    onClose();
    triggerRef.current?.focus({ preventScroll: true });
    action();
  };

  const showLocation = () => openFileLocation(screenshot.filePath);
  const deleteScreenshot = () =>
    confirmDelete({
      title: manualDeleteMode === 'Permanent' ? 'Delete screenshot?' : removal.action + '?',
      confirmText: removal.action,
      description: (
        <>
          <strong>{screenshot.fileName}</strong>
          <br />
          {removal.detail}
        </>
      ),
      onConfirm: () => {
        sendMessageToBackend('DeleteScreenshot', {
          ...removal.parameters,
          FilePath: screenshot.filePath,
          SelectionId: screenshot.selectionId,
        });
      },
    });

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="btn btn-ghost btn-sm btn-circle hover:bg-white/10 active:bg-white/10"
        aria-label="Screenshot actions"
        title="Screenshot actions"
        aria-expanded={!!anchor}
        aria-controls={anchor ? menuId : undefined}
        onClick={anchor ? onClose : onOpen}
      >
        <Ellipsis size={24} />
      </button>
      {anchor &&
        createPortal(
          <ul
            ref={menuRef}
            id={menuId}
            aria-label="Screenshot actions"
            className="menu fixed top-0 left-0 z-1000 w-52 rounded-box border border-base-400 bg-base-300 p-2 shadow-xl"
            onKeyDown={(event) => event.stopPropagation()}
          >
            <li>
              <Button
                variant="menu"
                onClick={() =>
                  runAction(() =>
                    sendMessageToBackend('CopyFileToClipboard', {
                      FilePath: screenshot.filePath,
                      SelectionId: screenshot.selectionId,
                    }),
                  )
                }
              >
                <Copy size={20} />
                Copy
              </Button>
            </li>
            <li>
              <Button variant="menu" onClick={() => runAction(onRename)}>
                <PenLine size={20} />
                Rename
              </Button>
            </li>
            <li>
              <Button variant="menu" onClick={() => runAction(showLocation)}>
                <FolderOpen size={20} />
                Open File Location
              </Button>
            </li>
            <li>
              <Button variant="menuDanger" onClick={() => runAction(deleteScreenshot)}>
                <Trash2 size={20} />
                {removal.action}
              </Button>
            </li>
          </ul>,
          document.body,
        )}
    </>
  );
}
