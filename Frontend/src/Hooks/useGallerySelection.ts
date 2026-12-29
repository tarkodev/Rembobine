import { useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { useGalleryMarquee } from './useGalleryMarquee';

interface GallerySelectionOptions {
  containerRef: RefObject<HTMLDivElement | null>;
  visibleIds: string[];
  selectedItems: Set<string>;
  setSelectedItems: Dispatch<SetStateAction<Set<string>>>;
  shortcutsEnabled: boolean;
  onDelete: () => void;
}

export function useGallerySelection({
  containerRef,
  visibleIds,
  selectedItems,
  setSelectedItems,
  shortcutsEnabled,
  onDelete,
}: GallerySelectionOptions) {
  const [ctrlPressed, setCtrlPressed] = useState(false);
  const { marqueeRect, handleMarqueeMouseDown } = useGalleryMarquee(
    containerRef,
    selectedItems,
    setSelectedItems,
  );

  useEffect(() => {
    const visible = new Set(visibleIds);
    setSelectedItems((items) => {
      const remaining = new Set([...items].filter((id) => visible.has(id)));
      return remaining.size === items.size ? items : remaining;
    });
  }, [visibleIds, setSelectedItems]);

  useEffect(() => {
    const keyDown = (event: KeyboardEvent) => {
      if (
        !shortcutsEnabled ||
        event.defaultPrevented ||
        (event.target instanceof Element &&
          event.target.closest('input, textarea, select, [contenteditable="true"]'))
      )
        return;

      if (event.key === 'Control') setCtrlPressed(true);
      if (event.ctrlKey && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        if (!event.repeat)
          setSelectedItems(new Set(selectedItems.size === visibleIds.length ? [] : visibleIds));
      } else if (event.key === 'Escape') {
        setSelectedItems(new Set());
      } else if (event.key === 'Delete' && selectedItems.size && !event.repeat) {
        event.preventDefault();
        onDelete();
      }
    };
    const releaseCtrl = () => setCtrlPressed(false);
    const keyUp = (event: KeyboardEvent) => {
      if (event.key === 'Control') releaseCtrl();
    };
    window.addEventListener('keydown', keyDown);
    window.addEventListener('keyup', keyUp, true);
    window.addEventListener('blur', releaseCtrl);
    return () => {
      window.removeEventListener('keydown', keyDown);
      window.removeEventListener('keyup', keyUp, true);
      window.removeEventListener('blur', releaseCtrl);
    };
  }, [shortcutsEnabled, selectedItems, setSelectedItems, visibleIds, onDelete]);

  function handleCardClick(id: string, event: React.MouseEvent, open?: () => void) {
    if (!open || event.ctrlKey || ctrlPressed) {
      setSelectedItems((items) => {
        const next = new Set(items);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    } else if (selectedItems.size) {
      setSelectedItems(new Set());
    } else {
      open();
    }
  }

  return {
    handleCardClick,
    handleMarqueeMouseDown,
    marqueeRect,
    isSelectionMode: ctrlPressed || selectedItems.size > 0 || marqueeRect !== null,
  };
}
