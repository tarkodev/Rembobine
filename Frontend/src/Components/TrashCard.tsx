import { useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Clapperboard,
  Clock,
  Crown,
  History,
  Play,
  RotateCcw,
  Trash2,
  Video,
} from 'lucide-react';
import type { TrashItem } from '../Hooks/useTrash';
import { getFileName, getTrashPreviewUrl } from '../Utils/FileUtils';
import { formatTime } from '../Utils/NumberUtils';
import { formatFileSize } from '../Utils/ContentFormat';
import Button from './Button';
import { GallerySelectionCheckbox } from './GallerySelection';
import LibraryMediaMetadata from './LibraryMediaMetadata';

export const trashTypes = {
  Session: { label: 'Full session', icon: Play },
  Buffer: { label: 'Replay buffer', icon: History },
  Clip: { label: 'Clip', icon: Clapperboard },
  Highlight: { label: 'Highlight', icon: Crown },
  Screenshot: { label: 'Screenshot', icon: Camera },
};

export function mediaSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return formatFileSize({ fileSizeKb: bytes / 1024, fileSize: '' });
}

const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });
type Props = {
  item: TrashItem;
  icon?: string | null;
  selected: boolean;
  selecting: boolean;
  disabled: boolean;
  onSelect: (event: React.MouseEvent) => void;
  onRestore: () => void;
  onDelete: () => void;
};

export default function TrashCard({
  item,
  icon,
  selected,
  selecting,
  disabled,
  onSelect,
  onRestore,
  onDelete,
}: Props) {
  const [unavailable, setUnavailable] = useState(false);
  const title = item.title || getFileName(item.fileName) || item.fileName;
  const { icon: Icon, label } = trashTypes[item.kind];
  return (
    <article
      data-content-id={item.id}
      className={`card card-compact group min-w-0 w-full select-none bg-base-300 text-gray-300 ${selected ? '!outline !outline-1 !outline-primary' : ''} ${disabled ? '' : 'cursor-pointer'}`}
      onClick={disabled ? undefined : onSelect}
    >
      <figure className="relative aspect-video border border-b-0 border-[#49515b] bg-base-200">
        {item.hasPreview && !unavailable ? (
          <img
            className="absolute inset-0 h-full w-full object-contain"
            src={getTrashPreviewUrl(item.id)}
            onError={() => setUnavailable(true)}
            alt=""
            draggable={false}
            loading="lazy"
            decoding="async"
          />
        ) : (
          <Icon size={48} strokeWidth={1.5} className="text-base-content/30" aria-hidden="true" />
        )}
        <span className="absolute bottom-2 left-2 flex items-center gap-1.5 rounded bg-black/75 px-2 py-1 text-xs text-white">
          <Icon size={14} /> {label}
          {item.hasWebcam && (
            <span role="img" aria-label="Includes webcam" title="Includes webcam">
              <Video size={15} />
            </span>
          )}
        </span>
        {!!item.durationSeconds && (
          <span className="absolute bottom-2 right-2 rounded bg-black/75 px-2 py-1 text-xs text-white">
            {formatTime(item.durationSeconds)}
          </span>
        )}
        <button
          type="button"
          className="absolute inset-0 cursor-pointer rounded-[inherit] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
          disabled={disabled}
          aria-label={`Select ${title}`}
          aria-pressed={selected}
        />
        <GallerySelectionCheckbox visible={selecting} checked={selected} />
      </figure>
      <div className="card-body min-w-0 gap-1 rounded-b-[inherit] border border-t-0 border-[#49515b] pt-2">
        <h2 className="card-title !block truncate" title={item.fileName}>
          {title}
        </h2>
        <div
          className="text-sm text-gray-200"
          title={`Moved to Trash on ${date.format(new Date(item.deletedUtc))}`}
        >
          <LibraryMediaMetadata
            game={item.game}
            gameIcon={icon}
            fileSize={mediaSize(item.bytes)}
            createdAt={item.deletedUtc}
          />
        </div>
        {!item.canPurge ? (
          <div
            className="flex items-center gap-1.5 text-sm text-warning"
            title="Try restoring this item. Automatic and permanent deletion are disabled."
          >
            <AlertTriangle size={15} /> Incomplete item · Restore only
          </div>
        ) : (
          <div className="flex items-center gap-1.5 text-sm text-base-content/70">
            <Clock size={14} className="shrink-0" />
            {item.expiresUtc ? (
              <time dateTime={item.expiresUtc}>
                Expires {date.format(new Date(item.expiresUtc))}
              </time>
            ) : (
              'No automatic deletion'
            )}
          </div>
        )}
        <div
          className="mt-2 flex items-center justify-between gap-2"
          onClick={(event) => event.stopPropagation()}
        >
          <Button
            size="sm"
            type="button"
            className="h-8 gap-1"
            onClick={onRestore}
            title={`Restore to ${item.fileName}`}
            aria-label={`Restore ${title}`}
            disabled={disabled}
          >
            <RotateCcw size={16} /> Restore
          </Button>
          <Button
            size="sm"
            type="button"
            variant="ghost"
            className="h-8 hover:!text-error"
            aria-label={`Delete ${title} forever`}
            title="Delete forever"
            onClick={onDelete}
            disabled={disabled || !item.canPurge}
          >
            <Trash2 size={17} />
          </Button>
        </div>
      </div>
    </article>
  );
}
