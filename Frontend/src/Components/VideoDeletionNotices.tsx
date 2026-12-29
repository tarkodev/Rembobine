import { useEffect, useEffectEvent, useState } from 'react';
import { Clock3, X } from 'lucide-react';
import { deletion, type DeleteMode } from '../Utils/Deletion';
import { sendMessageToBackend } from '../Utils/MessageUtils';

type Offer = {
  token: string;
  id: string;
  name: string;
  tasks: string[];
  mode: DeleteMode;
  days: number;
  canRetry: boolean;
};

type Stage =
  | 'offer'
  | 'waiting'
  | 'cancelling'
  | 'deleted'
  | 'changed'
  | 'expired'
  | 'failed'
  | 'exportFailed';
type Notice = Offer & { stage: Stage };
const messages = {
  expired: 'The request expired. Check the video and try again.',
  changed: 'The video or settings changed. The video was kept.',
  exportFailed:
    'Export cancelled or incomplete. The original was kept. Request removal again to delete it.',
  failed: 'Removal failed. Check the file and try again.',
  cancelling: 'Cancelling removal…',
};

function respond(token: string, cancel: boolean) {
  sendMessageToBackend('VideoDeletionRetry', { Token: token, Cancel: cancel });
}

// Lives beside Undo, so a change of page never hides a cancellable request.
export default function VideoDeletionNotices() {
  const [notices, setNotices] = useState<Notice[]>([]);
  const cancelAll = useEffectEvent(() => {
    for (const item of notices)
      if (item.canRetry && (item.stage === 'waiting' || item.stage === 'offer'))
        respond(item.token, true);
  });

  useEffect(() => {
    const receive = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      if (method === 'AppVersion') {
        cancelAll();
        setNotices([]);
      }
      if (method === 'VideoDeletionWaiting')
        setNotices((list) =>
          list.map((item) =>
            item.token === content.token ? { ...item, tasks: content.tasks } : item,
          ),
        );
      if (method === 'DeleteContentFailed' || method === 'DeleteMultipleContentResult') {
        const offers = content.blocked as Offer[] | undefined;
        if (!offers?.length) return;
        setNotices((list) => {
          const old = new Map(list.map((item) => [item.id, item]));
          for (const offer of offers) {
            if (old.get(offer.id)?.token !== offer.token)
              old.set(offer.id, { ...offer, stage: 'offer' });
          }
          return [...old.values()];
        });
      }
      if (method === 'VideoDeletionResult') {
        setNotices((list) =>
          list.flatMap((item) => {
            if (item.token !== content.token) return [item];
            if (
              content.status === 'cancelled' ||
              (content.status === 'deleted' && item.mode === 'Rembobine')
            )
              return []; // The regular Trash notice takes over, including Undo.
            return [{ ...item, stage: content.status }];
          }),
        );
      }
    };
    window.addEventListener('websocket-message', receive);
    return () => {
      window.removeEventListener('websocket-message', receive);
      cancelAll();
    };
  }, []);

  function change(token: string, stage?: Stage) {
    setNotices((list) =>
      list.flatMap((item) => (item.token !== token ? [item] : stage ? [{ ...item, stage }] : [])),
    );
  }

  return notices.map(({ token, name, mode, days, tasks, canRetry, stage }) => {
    const removal = deletion(mode, days);
    const action = mode === 'Permanent' ? 'Delete permanently' : removal.action;
    const choosing = stage === 'offer' || stage === 'waiting';
    return (
      <div
        key={token}
        role="group"
        aria-label={`Removal of ${name}`}
        className="pointer-events-auto flex w-fit max-w-full shrink-0 flex-wrap items-center gap-2 rounded-xl border border-base-content/15 bg-base-200 px-4 py-3 text-sm text-base-content shadow-xl"
      >
        <Clock3 size={18} className="shrink-0 text-warning" />
        <div className="min-w-0 max-w-96 flex-1 basis-56" role="status">
          <p className="truncate font-medium" title={name}>
            {name}
          </p>
          {choosing ? (
            <>
              <p>{tasks.join(' · ')}</p>
              <p className="text-xs opacity-80">
                {!canRetry
                  ? 'Could not verify this file. Try again when it is available.'
                  : stage === 'waiting'
                    ? `${action} when available · Waiting up to 2 hours`
                    : removal.detail}
              </p>
            </>
          ) : stage === 'deleted' ? (
            mode === 'Windows' ? (
              'Moved to Recycle Bin'
            ) : (
              'Permanently deleted'
            )
          ) : (
            messages[stage]
          )}
        </div>
        {stage === 'offer' && canRetry && (
          <button
            type="button"
            className={`btn btn-sm ${mode === 'Permanent' ? 'btn-error' : 'btn-primary'}`}
            onClick={() => {
              change(token, 'waiting');
              respond(token, false);
            }}
          >
            {action} when ready
          </button>
        )}
        {stage !== 'cancelling' && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              if (choosing && canRetry) respond(token, true);
              change(token, stage === 'waiting' ? 'cancelling' : undefined);
            }}
            aria-label={choosing && canRetry ? undefined : 'Dismiss removal notice'}
          >
            {choosing && canRetry ? (
              stage === 'waiting' ? (
                'Cancel removal'
              ) : (
                'Keep video'
              )
            ) : (
              <X size={16} />
            )}
          </button>
        )}
      </div>
    );
  });
}
