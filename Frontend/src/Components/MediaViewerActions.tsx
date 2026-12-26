import type { ReactNode } from 'react';
import { PenLine } from 'lucide-react';
import type { Content, Screenshot } from '../Models/types';
import Button from './Button';
import CopyFileButton from './CopyFileButton';
import DeleteMediaButton from './DeleteMediaButton';
import MediaToolsButton from './MediaToolsButton';
import OpenFileLocationButton from './OpenFileLocationButton';

export default function MediaViewerActions({
  media,
  onRename,
  copyButton,
  children,
}: {
  media: Content | Screenshot;
  onRename: () => void;
  copyButton?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <>
      {copyButton ?? (
        <CopyFileButton
          filePath={media.filePath}
          contentId={'id' in media ? media.id : undefined}
          selectionId={'selectionId' in media ? media.selectionId : undefined}
        />
      )}
      <Button size="sm" className="h-10 hover:text-accent" onClick={onRename}>
        <PenLine size={20} /> Rename
      </Button>
      <OpenFileLocationButton filePath={media.filePath} />
      <DeleteMediaButton media={media} />
      <MediaToolsButton media={media}>{children}</MediaToolsButton>
    </>
  );
}
