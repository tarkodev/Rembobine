import { FolderOpen } from 'lucide-react';
import { openFileLocation } from '../Utils/FileUtils';
import Button from './Button';

export default function OpenFileLocationButton({ filePath }: { filePath: string }) {
  return (
    <Button size="sm" className="h-10 hover:text-accent" onClick={() => openFileLocation(filePath)}>
      <FolderOpen size={20} /> Open File Location
    </Button>
  );
}
