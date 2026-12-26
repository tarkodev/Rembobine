import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Image, Film, RefreshCw, RotateCcw, Trash2, Video, X } from 'lucide-react';
import { useModal } from '../Context/ModalContext';
import { useWebSocketContext } from '../Context/WebSocketContext';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import Button from './Button';

type Item = {
  id: string;
  kind: string;
  title: string;
  fileName: string;
  game?: string;
  bytes: number;
  deletedUtc: string;
  expiresUtc?: string;
  hasWebcam: boolean;
  canPurge: boolean;
};

type Result = {
  requestId: string;
  snapshot?: { items: Item[]; folder: string; unreadable: number };
  error?: string;
  done: number;
  failed: number;
};

type Request =
  { Action: 'list' } | { Action: 'restore'; Id: string } | { Action: 'purge'; Ids: string[] };
let sequence = 0;
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const when = (value: string) => date.format(new Date(value));

function size(bytes: number) {
  const scale = bytes < 1024 ? 0 : Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), 4);
  return `${(bytes / 1024 ** scale).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][scale]}`;
}

export function useTrashModal() {
  const { openModal } = useModal();
  return () => openModal(<TrashModal />, { size: '3xl' });
}

function TrashModal() {
  const { closeModal } = useModal();
  const { isConnected } = useWebSocketContext();
  const [snapshot, setSnapshot] = useState<Result['snapshot']>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Item[]>([]);
  const pending = useRef<{ id: string; action: Request['Action'] } | null>(null);
  const request = useCallback(
    (payload: Request) => {
      if (pending.current || !isConnected) return;
      const id = 'trash-' + ++sequence;
      pending.current = { id, action: payload.Action };
      setBusy(true);
      setError('');
      setMessage('');
      setConfirm([]);
      sendMessageToBackend('Trash', { RequestId: id, ...payload });
    },
    [isConnected],
  );

  useEffect(() => {
    const receive = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      if (method === 'TrashChanged' || method === 'AppVersion') {
        if (method === 'AppVersion') pending.current = null;
        request({ Action: 'list' });
        return;
      }
      const result = content as Result;
      if (method !== 'TrashResult' || !pending.current || pending.current.id !== result.requestId)
        return;
      const { action } = pending.current;
      pending.current = null;
      setBusy(false);
      setSnapshot(result.snapshot);
      if (result.error) setError(result.error);
      else if (result.failed)
        setError(
          `${result.done} deleted. ${result.failed} could not be removed. Check for locked or changed files.`,
        );
      else if (action === 'restore') setMessage('Restored to the original folder.');
      else if (action === 'purge') setMessage(`${result.done} permanently deleted.`);
      if (result.done) sendMessageToBackend('RefreshStorageStats');
    };
    pending.current = null;
    setBusy(false);
    setConfirm([]);
    window.addEventListener('websocket-message', receive);
    if (isConnected) request({ Action: 'list' });
    return () => window.removeEventListener('websocket-message', receive);
  }, [isConnected, request]);

  useEffect(() => {
    if (!busy) return;
    const timer = window.setTimeout(() => {
      pending.current = null;
      setBusy(false);
      setSnapshot(undefined);
      setError('No response yet. Refresh to check the latest state before trying again.');
    }, 60000);
    return () => window.clearTimeout(timer);
  }, [busy]);

  const items = snapshot?.items ?? [];
  const purgeable = items.filter((item) => item.canPurge);
  const bytes = items.reduce((total, item) => total + item.bytes, 0);
  const disabled = busy || !isConnected;
  const warning = !isConnected ? 'Waiting for Rembobine to reconnect…' : error;

  return (
    <section aria-label="Rembobine Trash" className="flex flex-col max-h-[76vh] gap-4 min-h-0">
      <header className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl grid place-items-center bg-base-200 text-primary shrink-0">
          <Trash2 size={21} />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-xl font-semibold">Rembobine Trash</h2>
          <p className="text-sm text-base-content/70" title={snapshot?.folder}>
            {snapshot
              ? `${items.length} ${items.length === 1 ? 'item' : 'items'} · ${size(bytes)} on disk`
              : busy
                ? 'Checking files…'
                : 'Current library'}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label="Refresh Trash"
          disabled={disabled}
          onClick={() => request({ Action: 'list' })}
        >
          <RefreshCw size={17} className={busy ? 'animate-spin' : ''} />
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label="Close Trash"
          onClick={closeModal}
        >
          <X size={20} />
        </Button>
      </header>
      {warning && (
        <p role="alert" className="text-sm text-warning">
          {warning}
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-success">
          {message}
        </p>
      )}
      {!!snapshot?.unreadable && (
        <p role="alert" className="text-sm text-warning break-words">
          {snapshot.unreadable} unreadable entries left untouched in {snapshot.folder}.
        </p>
      )}
      {confirm.length > 0 ? (
        <div className="p-4 rounded-lg border border-error/40 bg-base-200">
          <h3 className="font-semibold flex items-center gap-2">
            <AlertTriangle size={18} className="text-error" />
            Delete forever?
          </h3>
          <p className="mt-2 text-sm break-words">
            {confirm.length === 1 ? confirm[0].fileName : `${confirm.length} items`} ·{' '}
            {size(confirm.reduce((total, item) => total + item.bytes, 0))}. This permanently deletes
            the selected files and their saved details. You can’t undo this.
          </p>
          <div className="flex gap-2 justify-end flex-wrap mt-4">
            <Button type="button" onClick={() => setConfirm([])}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={disabled}
              onClick={() => request({ Action: 'purge', Ids: confirm.map((item) => item.id) })}
            >
              Delete forever
            </Button>
          </div>
        </div>
      ) : (
        snapshot &&
        (!items.length ? (
          <div className="py-10 text-center bg-base-200 rounded-xl">
            <Trash2 size={30} className="mx-auto mb-3 opacity-60" />
            <h3 className="font-medium">Trash is empty</h3>
            <p className="mt-1 text-sm text-base-content/70">
              Items sent to Rembobine Trash from this library appear here.
            </p>
          </div>
        ) : (
          <>
            <ul className="divide-y divide-base-400 overflow-y-auto min-h-0 pr-2">
              {items.map((item) => {
                const Icon = item.kind === 'Screenshot' ? Image : Film;
                const label = item.title || item.game || item.fileName.split('/').pop();
                return (
                  <li key={item.id} className="py-3 flex items-center gap-3 flex-wrap">
                    <Icon size={20} className="opacity-60 shrink-0" />
                    <div className="flex-1 min-w-[min(100%,14rem)] max-w-full">
                      <div className="flex items-center gap-2">
                        <span className="font-medium truncate" title={label}>
                          {label}
                        </span>
                        {item.hasWebcam && (
                          <span className="text-xs opacity-70 inline-flex items-center gap-1">
                            <Video size={14} />
                            Webcam
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-base-content/65 truncate" title={item.fileName}>
                        {item.fileName}
                      </p>
                      <p className="text-xs mt-1 text-base-content/70">
                        {size(item.bytes)} · Removed {when(item.deletedUtc)}
                      </p>
                      <p
                        className={`text-xs ${item.canPurge ? 'text-base-content/85' : 'text-warning'}`}
                      >
                        {!item.canPurge
                          ? 'Incomplete item. Try restoring it. Automatic deletion is disabled.'
                          : item.expiresUtc
                            ? `Deletes permanently on ${when(item.expiresUtc)}`
                            : 'No automatic deletion'}
                      </p>
                    </div>
                    <div className="flex gap-1 ml-auto">
                      <Button
                        type="button"
                        size="sm"
                        disabled={disabled}
                        onClick={() => request({ Action: 'restore', Id: item.id })}
                      >
                        <RotateCcw size={15} />
                        Restore
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="hover:text-error"
                        title="Delete forever"
                        aria-label={`Delete ${label} forever`}
                        disabled={disabled || !item.canPurge}
                        onClick={() => setConfirm([item])}
                      >
                        <Trash2 size={16} />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
            <footer className="border-t border-base-400 pt-3 flex items-center gap-2 flex-wrap">
              <p className="text-sm opacity-70 flex-1 min-w-36">
                Restore keeps names and bookmarks. Existing files are never overwritten.
              </p>
              <Button
                type="button"
                size="sm"
                variant="danger"
                disabled={disabled || !purgeable.length}
                onClick={() => setConfirm(purgeable)}
              >
                Empty Trash
              </Button>
            </footer>
          </>
        ))
      )}
    </section>
  );
}
