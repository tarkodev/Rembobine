import { useCallback, useEffect, useRef, useState } from 'react';
import { useWebSocketContext } from '../Context/WebSocketContext';
import { sendMessageToBackend } from '../Utils/MessageUtils';

export interface TrashItem {
  id: string;
  kind: 'Session' | 'Buffer' | 'Clip' | 'Highlight' | 'Screenshot';
  title: string;
  fileName: string;
  game: string | null;
  isImported: boolean;
  igdbId?: number;
  bytes: number;
  deletedUtc: string;
  expiresUtc?: string | null;
  hasWebcam: boolean;
  canPurge: boolean;
  hasPreview: boolean;
  durationSeconds?: number | null;
}

type Snapshot = { items: TrashItem[]; folder: string; unreadable: number };
type Result = {
  requestId: string;
  snapshot?: Snapshot;
  error?: string;
  done: number;
  failed: number;
};
type Request = { Action: 'list' } | { Action: 'restore' | 'purge'; Ids: string[]; Folder: string };
let sequence = 0;

export function useTrash() {
  const { isConnected } = useWebSocketContext();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<Request['Action']>();
  const pending = useRef<{ id: string; action: Request['Action']; timer: number } | null>(null);
  const refreshAfter = useRef(false);

  const request = useCallback(
    (payload: Request, background = false) => {
      if (!isConnected || pending.current) return;
      const id = 'trash-' + ++sequence;
      const timer = window.setTimeout(() => {
        pending.current = null;
        setBusy(undefined);
        setSnapshot(undefined);
        setError('No response yet. Refresh to check the latest state before trying again.');
      }, 60000);
      pending.current = { id, action: payload.Action, timer };
      refreshAfter.current = false;
      setBusy(payload.Action);
      if (!background) {
        setError('');
        setMessage('');
      }
      sendMessageToBackend('Trash', { RequestId: id, ...payload });
    },
    [isConnected],
  );

  useEffect(() => {
    const receive = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      if (method === 'AppVersion') {
        window.clearTimeout(pending.current?.timer);
        pending.current = null;
        setSnapshot(undefined);
        request({ Action: 'list' });
        return;
      }
      if (method === 'TrashChanged' || method === 'TrashMoved') {
        if (pending.current) refreshAfter.current = true;
        else request({ Action: 'list' }, true);
        return;
      }
      const result = content as Result;
      if (method !== 'TrashResult' || !pending.current || pending.current.id !== result.requestId)
        return;
      const { action, timer } = pending.current;
      window.clearTimeout(timer);
      pending.current = null;
      setBusy(undefined);
      setSnapshot(result.snapshot);
      if (result.error) setError(result.error);
      else if (!result.snapshot) setError('Could not read Trash. Refresh to try again.');
      else if (result.failed) {
        setError(
          action === 'restore'
            ? `${result.done} restored. ${result.failed} could not be restored. Check for an existing file or a busy folder.`
            : `${result.done} deleted. ${result.failed} could not be removed. Check for locked or changed files.`,
        );
      } else if (action === 'restore')
        setMessage(
          result.done === 1
            ? 'Restored to the original folder.'
            : `${result.done} items restored to their original folders.`,
        );
      else if (action === 'purge') setMessage(`${result.done} permanently deleted.`);
      if (result.done) sendMessageToBackend('RefreshStorageStats');
      if (refreshAfter.current) request({ Action: 'list' }, true);
    };
    setBusy(undefined);
    setSnapshot(undefined);
    if (!isConnected) return;
    window.addEventListener('websocket-message', receive);
    request({ Action: 'list' });
    return () => {
      window.removeEventListener('websocket-message', receive);
      window.clearTimeout(pending.current?.timer);
      pending.current = null;
    };
  }, [isConnected, request]);

  return {
    snapshot,
    busy,
    message,
    error: !isConnected ? 'Waiting for Rembobine to reconnect…' : error,
    disabled: !!busy || !isConnected,
    refresh: () => request({ Action: 'list' }),
    apply: (action: 'restore' | 'purge', items: TrashItem[]) => {
      if (
        !snapshot ||
        !items.length ||
        (action === 'purge' && items.some((item) => !item.canPurge))
      )
        return;
      request({ Action: action, Ids: items.map((item) => item.id), Folder: snapshot.folder });
    },
  };
}
