import { Check, RotateCcw, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useModal } from '../Context/ModalContext';
import { useWebSocketContext } from '../Context/WebSocketContext';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import VideoDeletionNotices from './VideoDeletionNotices';

type Move = { folder: string; ids: string[]; name?: string };
type Stage = 'ready' | 'pending' | 'restored' | 'error';

function Notice({
  move,
  dismiss,
  onOpenTrash,
}: {
  move: Move;
  dismiss: (move: Move) => void;
  onOpenTrash: () => void;
}) {
  const { isModalOpen } = useModal();
  const [stage, setStage] = useState<Stage>('ready');
  const [info, setInfo] = useState('');
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const pending = useRef(false);
  const requestId = 'undo-' + move.ids[0];
  const count = move.ids.length;

  useEffect(() => {
    const receive = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      if (method !== 'TrashResult') return;
      if (content.requestId === requestId && pending.current) {
        pending.current = false;
        if (content.done) sendMessageToBackend('RefreshStorageStats');
        if (content.error || content.failed || content.done !== count) {
          setStage('error');
          setInfo(content.error || `${content.done} of ${count} restored. Check Trash.`);
        } else setStage('restored');
      } else if (stage === 'ready' && content.done && content.snapshot) {
        // The user may already have restored or purged these items manually.
        const remaining = new Set(content.snapshot.items.map((item: { id: string }) => item.id));
        if (move.ids.some((id) => !remaining.has(id))) dismiss(move);
      }
    };
    window.addEventListener('websocket-message', receive);
    return () => window.removeEventListener('websocket-message', receive);
  }, [count, dismiss, move, requestId, stage]);

  useEffect(() => {
    if (stage === 'pending') {
      const timer = window.setTimeout(() => {
        pending.current = false;
        setStage('error');
        setInfo('No response yet. Check Trash before retrying.');
      }, 60000);
      return () => window.clearTimeout(timer);
    }
    if (isModalOpen || hover || focus) return;
    let timer: number | undefined;
    function updateTimer() {
      window.clearTimeout(timer);
      if (!document.hidden)
        timer = window.setTimeout(() => dismiss(move), stage === 'restored' ? 3200 : 15000);
    }
    updateTimer();
    document.addEventListener('visibilitychange', updateTimer);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', updateTimer);
    };
  }, [dismiss, focus, hover, isModalOpen, move, stage]);

  function undo() {
    if (pending.current) return;
    pending.current = true;
    setStage('pending');
    sendMessageToBackend('Trash', {
      RequestId: requestId,
      Action: 'undo',
      Folder: move.folder,
      Ids: move.ids,
    });
  }

  return (
    <div
      className="pointer-events-auto flex w-fit max-w-full shrink-0 items-center gap-3 rounded-xl border border-base-content/15 bg-base-200 px-4 py-2 text-sm text-base-content shadow-xl"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setFocus(true)}
      onBlur={() => setFocus(false)}
    >
      {stage === 'restored' ? (
        <Check className="size-4 shrink-0 text-success" />
      ) : (
        <Trash2 className="size-4 shrink-0 opacity-70" />
      )}
      <div role="status" className="min-w-0">
        {stage === 'ready' && (
          <>
            <p>{count === 1 ? 'Moved to Trash' : `${count} items moved to Trash`}</p>
            {move.name && (
              <p className="max-w-64 truncate text-xs opacity-70" title={move.name}>
                {move.name}
              </p>
            )}
          </>
        )}
        {stage === 'pending' && 'Restoring…'}
        {stage === 'restored' && (count === 1 ? 'Restored' : `${count} items restored`)}
        {stage === 'error' && <p className="max-w-72 text-warning">{info}</p>}
      </div>
      {stage === 'ready' && (
        <button className="btn btn-primary btn-sm shrink-0" type="button" onClick={undo}>
          <RotateCcw className="size-4" />
          Undo
        </button>
      )}
      {stage === 'error' && (
        <button
          className="btn btn-sm shrink-0"
          type="button"
          onClick={() => {
            dismiss(move);
            onOpenTrash();
          }}
        >
          Open Trash
        </button>
      )}
      {stage !== 'pending' && (
        <button
          className="btn btn-ghost btn-sm btn-square shrink-0"
          type="button"
          aria-label="Dismiss Trash notice"
          onClick={() => dismiss(move)}
        >
          <X className="size-4" />
        </button>
      )}
    </div>
  );
}

export default function TrashUndo({ onOpenTrash }: { onOpenTrash: () => void }) {
  const { isConnected } = useWebSocketContext();
  const [moves, setMoves] = useState<Move[]>([]);
  const dismiss = useCallback(
    (move: Move) => setMoves((list) => list.filter((item) => item !== move)),
    [],
  );

  useEffect(() => {
    if (!isConnected) return;
    const receive = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      if (method === 'TrashMoved' && content.ids?.length) setMoves((list) => [content, ...list]);
      if (method === 'AppVersion') setMoves([]);
    };
    window.addEventListener('websocket-message', receive);
    return () => window.removeEventListener('websocket-message', receive);
  }, [isConnected]);

  if (!isConnected) return null;
  return (
    <div className="pointer-events-none fixed inset-x-3 bottom-5 z-50 flex max-h-[45vh] flex-col items-center gap-2 overflow-y-auto py-1">
      <VideoDeletionNotices />
      {moves.map((move) => (
        <Notice key={move.ids[0]} move={move} dismiss={dismiss} onOpenTrash={onOpenTrash} />
      ))}
    </div>
  );
}
