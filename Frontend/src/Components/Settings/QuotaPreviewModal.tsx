import { useEffect, useRef, useState } from 'react';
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
    : bytes >= 1024 ** 2
      ? Math.ceil(bytes / 1024 ** 2) + ' MiB'
      : bytes >= 1024
        ? Math.ceil(bytes / 1024) + ' KiB'
        : bytes + ' B';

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
  const [changed, setChanged] = useState(false);
  const approved = useRef<Plan | undefined>(undefined);
  const { excludeClipsFromStorageLimit, excludeReplayBufferFromStorageLimit } = exclusions;
  useEffect(() => {
    const requestId = Math.random().toString(36).slice(2);
    setPlan(undefined);
    setFailed(false);
    let active = true;
    const timer = window.setTimeout(() => {
      active = false;
      approved.current = undefined;
      setFailed(true);
    }, 15000);
    const receive = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      if (!active || method !== 'QuotaPreview' || content.requestId !== requestId) return;
      active = false;
      window.clearTimeout(timer);
      const previous = approved.current;
      approved.current = undefined;
      // Re-read before applying. Growth of an open recording need not prompt
      // twice when exactly the same files would cover the new excess.
      if (previous && content.plan) {
        if (
          content.plan.required <= content.plan.freed &&
          JSON.stringify(previous.affected) === JSON.stringify(content.plan.affected)
        ) {
          onConfirm();
          return;
        }
        setChanged(true);
      }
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
  }, [
    limitGb,
    excludeClipsFromStorageLimit,
    excludeReplayBufferFromStorageLimit,
    attempt,
    onConfirm,
  ]);

  return (
    <>
      <h2 className="font-bold text-2xl text-warning">
        {plan && plan.required > plan.freed
          ? `Cleanup cannot meet the ${limitGb} GiB limit`
          : `Apply a ${limitGb} GiB limit?`}
      </h2>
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
          {changed && plan.required <= plan.freed && (
            <p role="alert" className="text-warning">
              The affected recordings changed. Review the new estimate before applying the limit.
            </p>
          )}
          {plan.required === 0 ? (
            <p>
              No recordings need to be removed right now. Future cleanups permanently delete
              eligible recordings, bypassing Trash.
            </p>
          ) : plan.required > plan.freed ? (
            <>
              <p>
                This limit requires freeing <strong>{size(plan.required)}</strong>.{' '}
                {plan.freed === 0
                  ? 'No recordings are eligible for cleanup.'
                  : `Eligible recordings total ${size(plan.freed)}.`}
              </p>
              <p className="text-warning" role="alert">
                {plan.freed > 0 &&
                  `You would still be ${size(plan.required - plan.freed)} over the limit. `}
                No recordings will be deleted. Raise the limit, choose Warn only or free space and
                retry.
              </p>
            </>
          ) : (
            <p>
              Over the limit by <strong>{size(plan.required)}</strong>. The next cleanup could
              permanently delete{' '}
              <strong>
                {plan.affected.length} {plan.affected.length === 1 ? 'recording' : 'recordings'}
              </strong>{' '}
              ({size(plan.freed)}), bypassing Trash.
            </p>
          )}
          {plan.required > 0 && plan.required <= plan.freed && (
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
                    {new Date(file.createdAt).toLocaleString()} · {file.bookmarks}{' '}
                    {file.bookmarks === 1 ? 'bookmark' : 'bookmarks'} · {size(file.total)} total
                  </div>
                </li>
              ))}
            </ol>
          )}
          <p className="text-xs opacity-80">
            {plan.required <= plan.freed &&
              'This estimate can change with file activity. Select “Protect from auto-delete” on a gallery card to keep a recording. '}
            The drive needs {size(plan.reserve)} free during recording.
          </p>
        </div>
      )}
      <div className="modal-action flex justify-end gap-3">
        <Button variant="primary" onClick={onCancel}>
          Cancel
        </Button>
        {(failed || (plan && plan.required > plan.freed)) && (
          <Button variant="ghost" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </Button>
        )}
        <Button
          variant="danger"
          disabled={failed || !plan || plan.required > plan.freed}
          onClick={() => {
            if (!plan || plan.required > plan.freed) return;
            approved.current = plan;
            setAttempt((n) => n + 1);
          }}
        >
          Apply Limit
        </Button>
      </div>
    </>
  );
}
