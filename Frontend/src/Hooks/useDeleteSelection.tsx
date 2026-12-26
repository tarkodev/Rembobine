import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { deletion } from '../Utils/Deletion';
import { useSettings } from '../Context/SettingsContext';
import { useModal } from '../Context/ModalContext';
import { useWebSocketContext } from '../Context/WebSocketContext';
import ConfirmationModal from '../Components/ConfirmationModal';
import type { Content, Screenshot } from '../Models/types';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import { screenshotKey } from '../Utils/ScreenshotUtils';

// A selection can be removed with one key press, even if only one file is selected.
// Keep the confirmation independent of quick deletion in an individual card menu.
export function useDeleteSelection(
  type: 'video' | 'screenshot',
  entries: (Content | Screenshot)[],
  selected: Set<string>,
  setSelected: Dispatch<SetStateAction<Set<string>>>,
) {
  const { manualDeleteMode, trashRetentionDays } = useSettings();
  const { openModal, closeModal } = useModal();
  const { isConnected } = useWebSocketContext();
  const [deleting, setDeleting] = useState(false);
  const [failedIds, setFailedIds] = useState<Set<string>>(new Set());
  const pending = useRef<Set<string> | null>(null);
  const command = type === 'video' ? 'DeleteMultipleContent' : 'DeleteMultipleScreenshots';

  useEffect(() => {
    const receive = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      const batch = pending.current;
      if (!batch) return;
      if (method === command + 'Result') {
        const { deleted, failed } = content as { deleted: string[]; failed: string[] };
        if (![...deleted, ...failed].some((id) => batch.has(id))) return;
        const removed = new Set(deleted.filter((id) => batch.has(id)));
        setFailedIds(new Set(failed.filter((id) => batch.has(id))));
        setSelected((current) => new Set([...current].filter((id) => !removed.has(id))));
      } else if (method !== 'AppVersion') return;
      // A reconnect refreshes the library. Don't replay an unacknowledged request.
      pending.current = null;
      setDeleting(false);
    };
    window.addEventListener('websocket-message', receive);
    return () => window.removeEventListener('websocket-message', receive);
  }, [command, setSelected]);

  const deleteSelected = useCallback(() => {
    if (!selected.size || pending.current || !isConnected) return;
    const items = entries.filter((item) =>
      selected.has('id' in item ? item.id : screenshotKey(item)),
    );
    if (!items.length) return;
    const ids = items.map((item) => ('id' in item ? item.id : screenshotKey(item)));
    const removal = deletion(manualDeleteMode, trashRetentionDays);
    const label = `${ids.length} ${type}${ids.length === 1 ? '' : 's'}`;
    const protectedItems = items.filter(
      (item) => 'protectFromCleanup' in item && item.protectFromCleanup,
    );
    openModal(
      <ConfirmationModal
        title={manualDeleteMode === 'Permanent' ? `Delete ${label}?` : `${removal.action}?`}
        description={
          <>
            <p>
              {manualDeleteMode === 'Permanent'
                ? `This will permanently delete the selected ${label}.`
                : `Selected: ${label}`}
            </p>
            <ul className="my-3 text-sm text-base-content max-h-28 overflow-auto">
              {items.slice(0, 5).map((item, index) => (
                <li key={ids[index]} className="truncate" title={item.filePath}>
                  {item.game && <span className="text-gray-400">{item.game} · </span>}
                  {item.title || item.fileName}
                </li>
              ))}
              {items.length > 5 && <li>And {items.length - 5} more</li>}
            </ul>
            {protectedItems.length > 0 && (
              <p className="text-warning text-sm mb-2">
                Protected from automatic cleanup: {protectedItems.length}. Manual deletion still
                removes them.
              </p>
            )}
            <p>{removal.detail}</p>
          </>
        }
        confirmText={removal.action}
        onConfirm={() => {
          if (pending.current) return;
          pending.current = new Set(ids);
          setDeleting(true);
          sendMessageToBackend(command, {
            ...removal.parameters,
            ...(type === 'video' ? { Ids: ids } : { Keys: ids }),
          });
          closeModal();
        }}
        onCancel={closeModal}
      />,
      { size: 'md' },
    );
  }, [
    selected,
    entries,
    command,
    type,
    isConnected,
    openModal,
    closeModal,
    manualDeleteMode,
    trashRetentionDays,
  ]);

  return {
    deleteSelected,
    deleting: deleting || !isConnected,
    retry: selected.size > 0 && [...selected].every((id) => failedIds.has(id)),
  };
}
