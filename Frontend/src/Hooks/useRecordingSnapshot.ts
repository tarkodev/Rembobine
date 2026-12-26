import { useEffect, useRef, useState } from 'react';
import { useWebSocketContext } from '../Context/WebSocketContext';
import type { Content } from '../Models/types';
import { sendMessageToBackend } from '../Utils/MessageUtils';

let nextRequestId = 0;

// Only the viewer that requested the snapshot should navigate when it is ready.
export function useRecordingSnapshot() {
  const pending = useRef<{ id: number; onReady: (session: Content) => void } | null>(null);
  const [opening, setOpening] = useState(false);
  const [failure, setFailure] = useState('');
  const { isConnected } = useWebSocketContext();
  const timer = useRef<number | undefined>(undefined);

  function cancel(message: string) {
    if (!pending.current) return;
    window.clearTimeout(timer.current);
    pending.current = null;
    setOpening(false);
    setFailure(message);
  }

  useEffect(() => {
    if (!isConnected) cancel('Connection to the recorder lost. Retry once it reconnects.');
  }, [isConnected]);

  useEffect(() => {
    const handleMessage = (event: CustomEvent) => {
      const { method, content } = event.detail;
      if (method !== 'RecordingSnapshotReady' && method !== 'RecordingSnapshotFailed') return;
      const request = pending.current;
      if (!request || request.id !== content.requestId) return;
      if (method === 'RecordingSnapshotFailed') {
        cancel(content.message || 'Could not open this recording.');
        return;
      }
      window.clearTimeout(timer.current);
      pending.current = null;
      setOpening(false);
      request.onReady(content.session);
    };
    window.addEventListener('websocket-message', handleMessage as EventListener);
    return () => {
      window.clearTimeout(timer.current);
      window.removeEventListener('websocket-message', handleMessage as EventListener);
      pending.current = null;
    };
  }, []);

  function openSnapshot(
    filePath: string,
    onReady: (session: Content) => void,
    bookmarkTime?: number,
    expectedFile?: string,
  ) {
    if (pending.current) return;
    if (!isConnected) {
      setFailure('Waiting for the recorder to reconnect.');
      return;
    }
    const requestId = ++nextRequestId;
    setFailure('');
    timer.current = window.setTimeout(() => cancel('Opening the recording took too long.'), 30000);
    pending.current = { id: requestId, onReady };
    setOpening(true);
    sendMessageToBackend('OpenRecordingSnapshot', {
      filePath,
      requestId,
      bookmarkTime,
      expectedFile,
    });
  }

  return { opening, openSnapshot, failure };
}
