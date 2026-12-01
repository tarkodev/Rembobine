import { useEffect, useEffectEvent } from 'react';
import type { Screenshot } from '../Models/types';
import { sendMessageToBackend } from '../Utils/MessageUtils';

export function useScreenshotCopy(
  enabled: boolean,
  getScreenshots: (target: Element | null) => Screenshot[],
) {
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      !event.ctrlKey ||
      event.key.toLowerCase() !== 'c' ||
      event.altKey ||
      event.shiftKey ||
      event.metaKey ||
      event.isComposing ||
      event.defaultPrevented
    )
      return;

    const target = event.target instanceof Element ? event.target : null;
    if (
      target?.closest(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
      ) ||
      window.getSelection()?.type === 'Range' ||
      document.querySelector('dialog:modal')
    )
      return;

    const paths = getScreenshots(target).map((shot) => shot.filePath);
    if (!paths.length) return;
    event.preventDefault();
    if (event.repeat) return;
    if (paths.length === 1) sendMessageToBackend('CopyFileToClipboard', { FilePath: paths[0] });
    else sendMessageToBackend('CopyFilesToClipboard', { FilePaths: paths });
  });

  useEffect(() => {
    if (!enabled) return;
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}
