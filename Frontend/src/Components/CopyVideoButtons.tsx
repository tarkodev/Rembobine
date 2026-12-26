import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide';
import { MorphIcon } from 'morphicons/react';
import type { Content } from '../Models/types';
import { useSettings } from '../Context/SettingsContext';
import { useWebSocketContext } from '../Context/WebSocketContext';
import { consumeEscape } from '../Utils/KeyboardUtils';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import Button from './Button';
import CopyFileButton from './CopyFileButton';
import DropdownChevron from './DropdownChevron';

let sequence = 0;
const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;

export default function CopyVideoButtons({ video }: { video: Content }) {
  const { copyCompressSizesMb } = useSettings();
  const { isConnected } = useWebSocketContext();
  const limits = [...new Set(copyCompressSizesMb ?? [])]
    .filter((n) => n > 0 && n * 1024 < video.fileSizeKb)
    .sort((a, b) => a - b);
  const names = video.audioTrackNames ?? [];
  const [track, setTrack] = useState<number | null>(names.length > 1 ? 0 : null);
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<{ target: number; limit: number } | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [receipt, setReceipt] = useState('');
  const pending = useRef<{ id: string; limit: number } | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => {
      if (!wrapper.current?.contains(e.target as Node)) setOpen(false);
    };
    const close = (e: KeyboardEvent) => {
      if (consumeEscape(e)) setOpen(false);
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  useEffect(() => {
    if (!isConnected) {
      pending.current = null;
      setProgress(null);
      setOpen(false);
      return;
    }
    const receive = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      if (method !== 'ClipboardCompressionProgress' || content?.filePath !== video.filePath) return;
      const job = pending.current;
      if (content.status === 'active' && !job && content.requestId) {
        pending.current = { id: content.requestId, limit: content.limit };
        setProgress(content.progress);
        setTrack(content.audioTrack ?? null);
        setOpen(false);
        return;
      }
      if (!job || content.requestId !== job.id || content.status === 'active') return;
      if (content.status === 'compressing') {
        setProgress(Math.min(content.progress ?? 0, 99));
        return;
      }
      pending.current = null;
      setProgress(null);
      if (content.status === 'review') {
        setReview({ limit: job.limit, target: content.targetMiB });
        setOpen(true);
      } else if (content.status === 'done') {
        const audio =
          content.audioTrack === -1
            ? 'No audio'
            : content.audioTrack == null
              ? 'Original file'
              : video.audioTrackNames?.[content.audioTrack] || `Track ${content.audioTrack + 1}`;
        setReceipt(`${mib(content.sizeBytes)} · ${audio}`);
      }
    };
    window.addEventListener('websocket-message', receive);
    return () => window.removeEventListener('websocket-message', receive);
  }, [isConnected, video.filePath, video.audioTrackNames]);

  const hasLimits = limits.length > 0;
  useEffect(() => {
    if (isConnected && hasLimits)
      sendMessageToBackend('GetCompressedCopy', { ContentId: video.id });
  }, [isConnected, hasLimits, video.id]);

  useEffect(() => {
    if (!receipt) return;
    const timer = window.setTimeout(() => setReceipt(''), 3000);
    return () => window.clearTimeout(timer);
  }, [receipt]);

  const compress = (limit: number, confirmed = false) => {
    if (!isConnected || pending.current) return;
    const id = `video-${performance.timeOrigin}-${++sequence}`;
    pending.current = { id, limit };
    setOpen(false);
    setReview(null);
    setReceipt('');
    setProgress(0);
    sendMessageToBackend('CopyCompressedFileToClipboard', {
      FilePath: video.filePath,
      ContentId: video.id,
      MaxSizeMb: limit,
      AudioTrack: track,
      RequestId: id,
      TryAnyway: confirmed,
    });
  };

  return (
    <div ref={wrapper} className="join relative z-30">
      <CopyFileButton
        filePath={video.filePath}
        contentId={video.id}
        className="join-item"
        copied={!!receipt}
        onCopyStart={() => {
          setReceipt('');
          setOpen(false);
        }}
      />
      {(limits.length > 0 || progress !== null) && (
        <Button
          variant="primary"
          size="sm"
          type="button"
          className="h-10 hover:text-accent join-item px-2"
          aria-label={progress === null ? 'Copy as compressed file' : 'Cancel compressed copy'}
          title={progress === null ? 'Copy as compressed file' : 'Cancel compressed copy'}
          disabled={!isConnected}
          aria-expanded={open}
          onClick={() => {
            if (pending.current) {
              sendMessageToBackend('CancelCompressedCopy', { RequestId: pending.current.id });
            } else {
              setReceipt('');
              setReview(null);
              setOpen(!open);
            }
          }}
        >
          {progress === null ? (
            <DropdownChevron open={open} />
          ) : (
            <>
              <span className="text-xs tabular-nums">{progress}%</span>
              <MorphIcon icon={X} size={14} />
            </>
          )}
        </Button>
      )}
      {open && (
        <div
          role="group"
          aria-label="Compressed copy"
          className="absolute left-0 top-full mt-1 flex flex-col gap-3 bg-base-300 border border-base-400 rounded-lg z-[100] w-64 p-3 shadow-xl text-sm max-h-[60vh] overflow-y-auto"
        >
          {review ? (
            <>
              <p role="status">
                At the lowest target bitrate, this video needs about{' '}
                {review.target.toLocaleString()} MiB. Choose a larger limit or make a shorter clip.
              </p>
              <Button size="sm" onClick={() => setReview(null)}>
                Change size
              </Button>
              <Button size="sm" variant="ghost" onClick={() => compress(review.limit, true)}>
                Try {review.limit} MiB anyway
              </Button>
            </>
          ) : (
            <>
              <div className="flex items-center justify-between">
                <strong>Copy up to</strong>
                <span className="text-xs opacity-70">Source {mib(video.fileSizeKb * 1024)}</span>
              </div>
              <label className="flex flex-col gap-1">
                <span>Audio in copy</span>
                <select
                  className="select select-sm select-bordered bg-base-200 w-full"
                  value={track ?? 'auto'}
                  onChange={(e) =>
                    setTrack(e.target.value === 'auto' ? null : Number(e.target.value))
                  }
                >
                  {names.length > 1 ? (
                    names.map((name, i) => (
                      <option key={i} value={i}>
                        {name || `Track ${i + 1}`}
                      </option>
                    ))
                  ) : (
                    <option value="auto">{names[0] || 'First track if available'}</option>
                  )}
                  <option value="-1">No audio</option>
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                {limits.map((mb) => (
                  <Button key={mb} variant="primary" size="sm" onClick={() => compress(mb)}>
                    {mb} MiB
                  </Button>
                ))}
              </div>
              <p className="text-xs text-base-content/70">
                Temporary H.264 file. Older copies may be cleared after 24 hours. Your original
                stays in the library.
              </p>
            </>
          )}
        </div>
      )}
      {receipt && (
        <div
          role="status"
          className="absolute left-0 top-full mt-1 p-2 text-xs rounded-lg bg-base-300 border border-base-400 shadow-lg w-max max-w-64 break-words pointer-events-none"
        >
          {receipt}
        </div>
      )}
    </div>
  );
}
