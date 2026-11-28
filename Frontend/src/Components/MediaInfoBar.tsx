import { ArrowLeft } from 'lucide-react';
import { getFileName } from '../Utils/FileUtils';
import Button from './Button';
import LibraryMediaMetadata from './LibraryMediaMetadata';
import type { ReactNode } from 'react';

interface MediaInfoBarProps {
  className?: string;
  createdAt: string;
  title: string;
  titleEditor?: ReactNode;
  children?: ReactNode;
  recordedEnd?: boolean;
  fileSize: string;
  filePath: string;
  game?: string;
  gameIcon?: string | null;
  onBack: () => void;
}

export default function MediaInfoBar({
  className = 'mb-2 shrink-0',
  createdAt,
  title,
  titleEditor,
  children,
  recordedEnd,
  fileSize,
  filePath,
  game,
  gameIcon,
  onBack,
}: MediaInfoBarProps) {
  return (
    <header
      className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 @min-[56rem]:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] ${className}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Button variant="ghost" size="sm" onClick={onBack} aria-label="Back">
          <ArrowLeft className="w-4 h-4" />
        </Button>
        {titleEditor ?? (
          <h1 className="card-title min-w-0 truncate" title={getFileName(filePath)}>
            {title}
          </h1>
        )}
      </div>
      <div className="col-span-2 row-start-2 flex flex-wrap justify-center gap-2 @min-[56rem]:col-span-1 @min-[56rem]:col-start-2 @min-[56rem]:row-start-1">
        {children}
      </div>
      <div
        className="col-start-2 row-start-1 justify-self-end text-xs text-gray-300 @min-[56rem]:col-start-3"
        aria-label={recordedEnd ? 'Selection ended' : 'Created'}
      >
        <LibraryMediaMetadata
          game={game ?? null}
          gameIcon={gameIcon}
          fileSize={fileSize}
          createdAt={createdAt}
        />
      </div>
    </header>
  );
}
