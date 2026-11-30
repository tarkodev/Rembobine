import { useEffect, useState, type RefObject } from 'react';

const holdDelayMs = 350;

function isSpace(event: KeyboardEvent) {
  return event.code === 'Space' || event.key === ' ' || event.key === 'Spacebar';
}

function ownsSpace(target: EventTarget | null) {
  return (
    target instanceof Element &&
    ((target instanceof HTMLElement && target.isContentEditable) ||
      Boolean(target.closest('input, textarea, select, dialog, [data-player-button]')))
  );
}

export function useSpacePlayback(
  videoRef: RefObject<HTMLVideoElement | null>,
  isModalOpen: boolean,
  togglePlayback: () => void,
) {
  const [boosted, setBoosted] = useState(false);

  useEffect(() => {
    const player = videoRef.current;
    if (!player || isModalOpen) return;

    let timer: number | undefined;
    let holding = false;
    let startedPaused = false;

    const cancel = () => {
      window.clearTimeout(timer);
      timer = undefined;
      if (holding) {
        holding = false;
        setBoosted(false);
        if (startedPaused) player.pause();
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (!isSpace(event) || event.defaultPrevented || ownsSpace(event.target)) return;
      event.preventDefault();
      if (event.repeat || timer !== undefined || holding) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        holding = true;
        startedPaused = player.paused;
        setBoosted(true);
        if (startedPaused) {
          void player.play().catch(() => {
            if (holding && player.paused) cancel();
          });
        }
      }, holdDelayMs);
    };

    function onKeyUp(event: KeyboardEvent) {
      if (!isSpace(event) || (timer === undefined && !holding)) return;
      event.preventDefault();
      const tap = !holding && !ownsSpace(event.target);
      cancel();
      if (tap) togglePlayback();
    }

    function onVisibilityChange() {
      if (document.hidden) cancel();
    }

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', cancel);
    document.addEventListener('visibilitychange', onVisibilityChange);
    player.addEventListener('ended', cancel);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', cancel);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      player.removeEventListener('ended', cancel);
      cancel();
    };
  }, [videoRef, isModalOpen, togglePlayback]);

  return boosted;
}
