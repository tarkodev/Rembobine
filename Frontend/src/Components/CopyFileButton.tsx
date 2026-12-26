import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide';
import { MorphIcon } from 'morphicons/react';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import Button from './Button';

interface CopyFileButtonProps {
  filePath: string;
  contentId?: string;
  selectionId?: string | null;
  className?: string;
  copied?: boolean;
  onCopyStart?: () => void;
}

let nextCopy = 0;

export default function CopyFileButton({
  filePath,
  contentId,
  selectionId,
  className = '',
  copied = false,
  onCopyStart,
}: CopyFileButtonProps) {
  const [fileCopied, setFileCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const pending = useRef<string | null>(null);
  const resetTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    setFileCopied(false);
    setCopying(false);
    const received = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      if (method !== 'FileCopyResult' || !pending.current || content.requestId !== pending.current)
        return;
      pending.current = null;
      window.clearTimeout(resetTimer.current);
      setCopying(false);
      if (content.copied) {
        setFileCopied(true);
        resetTimer.current = window.setTimeout(() => setFileCopied(false), 1500);
      }
    };
    window.addEventListener('websocket-message', received);
    return () => {
      pending.current = null;
      window.clearTimeout(resetTimer.current);
      window.removeEventListener('websocket-message', received);
    };
  }, [filePath, contentId, selectionId]);

  const copy = () => {
    if (pending.current) return;
    onCopyStart?.();
    pending.current = `file-${performance.timeOrigin}-${++nextCopy}`;
    setFileCopied(false);
    setCopying(true);
    window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => {
      pending.current = null;
      setCopying(false);
    }, 30000);
    sendMessageToBackend('CopyFileToClipboard', {
      FilePath: filePath,
      ContentId: contentId,
      SelectionId: selectionId,
      RequestId: pending.current,
    });
  };

  return (
    <Button
      type="button"
      variant="primary"
      size="sm"
      className={`h-10 hover:text-accent ${className}`}
      disabled={copying}
      aria-busy={copying}
      onClick={copy}
    >
      <MorphIcon icon={fileCopied || copied ? Check : Copy} size={20} spring="snappy" />
      <span aria-live="polite">
        {copying ? 'Copying…' : fileCopied || copied ? 'Copied' : 'Copy'}
      </span>
    </Button>
  );
}
