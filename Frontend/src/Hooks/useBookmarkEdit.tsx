import { useCallback, useEffect, useEffectEvent, useRef } from 'react';
import { useModal } from '../Context/ModalContext';
import { BookmarkType } from '../Models/types';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import ConfirmationModal from '../Components/ConfirmationModal';

type Edit = { ContentId: string; Id: number; TimeUs?: number; Type?: BookmarkType };

// Never put a bookmark on the timeline before the recorder has accepted it.
// Retries use the original id and position, even while playback continues.
export function useBookmarkEdit(contentId: string) {
  const { openModal, closeModal } = useModal();
  const jobs = useRef(new Map<number, { edit: Edit; timer: number }>());
  const issue = useCallback(
    function send(edit: Edit) {
      const fail = (message: string) => {
        jobs.current.delete(edit.Id);
        openModal(
          <ConfirmationModal
            title={
              edit.TimeUs === undefined
                ? 'Bookmark removal not confirmed'
                : 'Bookmark not confirmed'
            }
            description={message}
            confirmText="Retry"
            onConfirm={() => {
              closeModal();
              send(edit);
            }}
            onCancel={closeModal}
          />,
        );
      };
      if (jobs.current.has(edit.Id)) return;
      const timer = window.setTimeout(
        () =>
          fail(
            'The recorder did not respond. Retry at the original position or reopen the session to check.',
          ),
        15000,
      );
      jobs.current.set(edit.Id, { edit, timer });
      sendMessageToBackend(edit.TimeUs === undefined ? 'DeleteBookmark' : 'AddBookmark', edit);
    },
    [openModal, closeModal],
  );

  const handleResult = useEffectEvent((event: Event) => {
    const active = jobs.current;
    const { method, content } = (event as CustomEvent).detail;
    if (method !== 'BookmarkEditResult' || content.contentId !== contentId) return;
    const request = active.get(content.id);
    if (!request) return;
    window.clearTimeout(request.timer);
    active.delete(content.id);
    if (!content.saved) {
      openModal(
        <ConfirmationModal
          title={content.delete ? 'Could not remove bookmark' : 'Could not save bookmark'}
          description="Check library access. If the recording has ended or moved to another file, open the saved session."
          confirmText="Retry"
          onConfirm={() => {
            closeModal();
            issue(request.edit);
          }}
          onCancel={closeModal}
        />,
      );
    }
  });
  useEffect(() => {
    const active = jobs.current;
    const receive = (event: Event) => handleResult(event);
    window.addEventListener('websocket-message', receive);
    return () => {
      window.removeEventListener('websocket-message', receive);
      for (const job of active.values()) window.clearTimeout(job.timer);
      active.clear();
    };
  }, [contentId]);

  return {
    addBookmark: (time: number) => {
      if (!Number.isFinite(time) || time < 0) return;
      issue({
        ContentId: contentId,
        Type: BookmarkType.Manual,
        TimeUs: Math.round(time * 1_000_000),
        Id: Math.floor(Math.random() * 2147483647) + 1,
      });
    },
    removeBookmark: useCallback(
      (id: number) => issue({ ContentId: contentId, Id: id }),
      [contentId, issue],
    ),
  };
}
