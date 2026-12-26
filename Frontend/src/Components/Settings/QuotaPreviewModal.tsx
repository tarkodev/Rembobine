import { useEffect, useState } from 'react';
import { sendMessageToBackend } from '../../Utils/MessageUtils';
import type { StorageExclusions } from './StorageUsageMeter';
import Button from '../Button';

type Plan = {
  required: number;
  freed: number;
  reserve: number;
  affected: {
    id: string;
    name: string;
    game: string;
    createdAt: string;
    bookmarks: number;
    size: number;
    total: number;
  }[];
};

const size = (bytes: number) =>
  bytes >= 1024 ** 3
    ? (bytes / 1024 ** 3).toFixed(2) + ' GiB'
    : Math.ceil(bytes / 1024 ** 2) + ' MiB';

export default function QuotaPreviewModal({
  limitGb,
  exclusions,
  onConfirm,
  onCancel,
}: {
  limitGb: number;
  exclusions: StorageExclusions;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const [plan, setPlan] = useState<Plan>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { excludeClipsFromStorageLimit, excludeReplayBufferFromStorageLimit } = exclusions;
  useEffect(() => {
    const requestId = Math.random().toString(36).slice(2);
    setPlan(undefined);
    setFailed(false);
    const timer = window.setTimeout(() => setFailed(true), 15000);
    const receive = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      if (method !== 'QuotaPreview' || content.requestId !== requestId) return;
      window.clearTimeout(timer);
      setFailed(!content.plan);
      setPlan(content.plan);
    };
    window.addEventListener('websocket-message', receive);
    sendMessageToBackend('PreviewQuota', {
      requestId,
      limitGb,
      excludeClipsFromStorageLimit,
      excludeReplayBufferFromStorageLimit,
    });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('websocket-message', receive);
    };
  }, [limitGb, excludeClipsFromStorageLimit, excludeReplayBufferFromStorageLimit, attempt]);

  return (
    <>
      <h2 className="font-bold text-2xl text-warning">Apply a {limitGb} GiB limit?</h2>
      {failed ? (
        <p className="my-4">
          Could not check which videos would be affected. Your limit has not changed.
        </p>
      ) : !plan ? (
        <p role="status" className="my-4">
          Checking eligible recordings…
        </p>
      ) : (
        <div className="mt-4 space-y-3 text-sm">
          {plan.required === 0 ? (
            <p>
              No recordings need to be removed right now. Future cleanups permanently delete
              eligible recordings, bypassing Trash.
            </p>
          ) : (
            <p>
              Over the limit by <strong>{size(plan.required)}</strong>. At the next cleanup, up to{' '}
              <strong>{plan.affected.length} recordings</strong> ({size(plan.freed)}) in this list
              could be permanently deleted, bypassing Trash.
            </p>
          )}
          <ol className="max-h-[34vh] divide-y divide-base-300 overflow-y-auto">
            {plan.affected.map((file, i) => (
              <li key={file.id} className="py-2">
                <div className="flex items-start gap-2">
                  <span className="min-w-0 flex-1 break-words font-medium">
                    {i + 1}. {file.game} · {file.name}
                  </span>
                  <span>{size(file.size)}</span>
                </div>
                <div className="opacity-70">
                  {new Date(file.createdAt).toLocaleString()} · {file.bookmarks} bookmarks ·{' '}
                  {size(file.total)} total
                </div>
              </li>
            ))}
          </ol>
          {plan.required > plan.freed && (
            <p className="text-warning">
              Eligible recordings cannot free enough space. {size(plan.required - plan.freed)} would
              still be needed.
            </p>
          )}
          <p className="text-xs opacity-80">
            This estimate can change with file activity. Cancel and select “Protect from
            auto-delete” on a gallery card to keep a recording. The drive also needs{' '}
            {size(plan.reserve)} free during recording.
          </p>
        </div>
      )}
      <div className="modal-action flex justify-end gap-3">
        <Button variant="primary" onClick={onCancel}>
          Cancel
        </Button>
        {failed ? (
          <Button variant="ghost" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </Button>
        ) : (
          <Button variant="danger" disabled={!plan} onClick={onConfirm}>
            Apply Limit
          </Button>
        )}
      </div>
    </>
  );
}
