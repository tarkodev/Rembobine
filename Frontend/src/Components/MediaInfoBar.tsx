import { ArrowLeft } from 'lucide-react';
import { getFileName } from '../Utils/FileUtils';
import Button from './Button';
import LibraryMediaMetadata from './LibraryMediaMetadata';
import type { ReactNode } from 'react';

interface MediaInfoBarProps {
  className?: string;
  createdAt: string;
  title: string;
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
  children,
  recordedEnd,
  fileSize,
  filePath,
  game,
  gameIcon,
  onBack,
}: MediaInfoBarProps) {
  return (
    <div
      className={`flex flex-wrap items-center gap-2 px-2 py-1 text-xs leading-tight text-gray-300 border rounded-lg bg-base-300 border-base-400 ${className}`}
    >
      <Button
        variant="ghost"
        size="xs"
        className="h-6 min-h-0 px-1"
        onClick={onBack}
        aria-label="Back"
      >
        <ArrowLeft className="w-4 h-4" />
      </Button>
      <h1 className="card-title min-w-0 truncate" title={getFileName(filePath)}>
        {title}
      </h1>
      <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">{children}</div>
      <div className="ml-auto" aria-label={recordedEnd ? 'Selection ended' : 'Created'}>
        <LibraryMediaMetadata
          game={game ?? null}
          gameIcon={gameIcon}
          fileSize={fileSize}
          createdAt={createdAt}
        />
      </div>
    </div>
  );
}
