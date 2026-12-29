import type { ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Trash2 } from 'lucide-react';
import Button from './Button';

export function GallerySelectionCheckbox({
  visible,
  checked,
}: {
  visible: boolean;
  checked: boolean;
}) {
  return (
    <input
      type="checkbox"
      aria-hidden="true"
      tabIndex={-1}
      className={`checkbox checkbox-primary checkbox-sm pointer-events-none absolute top-2 left-2 [&:not(:checked)]:bg-black/30 transition-opacity duration-200 ${visible ? 'opacity-100' : 'opacity-0'}`}
      checked={checked}
      readOnly
    />
  );
}

interface GallerySelectionBarProps {
  count: number;
  dragging: boolean;
  deleting?: boolean;
  deleteDisabled?: boolean;
  deleteLabel?: string;
  retry?: boolean;
  onDelete: () => void;
  onCancel: () => void;
  children?: ReactNode;
}

export function GallerySelectionBar({
  count,
  dragging,
  deleting,
  deleteDisabled,
  deleteLabel = 'Delete',
  retry,
  onDelete,
  onCancel,
  children,
}: GallerySelectionBarProps) {
  return (
    <AnimatePresence>
      {count > 0 && (
        <motion.div
          initial={{ opacity: 0, y: dragging ? 0 : 50 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: dragging ? 0 : 50 }}
          transition={{ duration: 0.2 }}
          data-marquee-ignore
          className="fixed bottom-3 left-1/2 -translate-x-1/2 bg-base-300 border border-base-400 rounded-xl px-4 py-2 flex items-center gap-3 shadow-lg z-50 w-max max-w-[95vw] flex-wrap"
        >
          <span className="text-sm text-gray-300">{count} Selected</span>
          {children}
          <Button
            variant="danger"
            size="sm"
            className="h-8"
            disabled={deleting || deleteDisabled}
            onClick={onDelete}
          >
            <Trash2 size={16} /> {deleting ? 'Deleting…' : retry ? 'Retry delete' : deleteLabel}
          </Button>
          <Button variant="primary" size="sm" className="h-8" onClick={onCancel}>
            Cancel
          </Button>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
