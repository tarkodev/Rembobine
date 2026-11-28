import { useEffect, useRef, useState, type RefObject } from 'react';

export function useGalleryMarquee(
  containerRef: RefObject<HTMLDivElement | null>,
  selectedItems: Set<string>,
  setSelectedItems: (items: Set<string>) => void,
) {
  const cancelDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelDrag.current?.(), []);
  const [marqueeRect, setMarqueeRect] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  const handleMarqueeMouseDown = (e: React.MouseEvent) => {
    const container = containerRef.current;
    if (!container || e.button !== 0) return;

    const target = e.target as HTMLElement;
    if (
      target.closest(
        '[data-content-id], button, input, select, a, .dropdown, .menu, [data-marquee-ignore]',
      )
    ) {
      return;
    }

    cancelDrag.current?.();
    const startRect = container.getBoundingClientRect();
    if (e.clientX - startRect.left >= container.clientWidth) return; // Scrollbar

    e.preventDefault();
    // preventDefault stops the browser's focus change, so close any focus-based dropdown manually.
    (document.activeElement as HTMLElement | null)?.blur();

    const drag = {
      anchorX: e.clientX - startRect.left + container.scrollLeft,
      anchorY: e.clientY - startRect.top + container.scrollTop,
      startClientX: e.clientX,
      startClientY: e.clientY,
      clientX: e.clientX,
      clientY: e.clientY,
      baseSelection: e.ctrlKey ? new Set(selectedItems) : new Set<string>(),
      additive: e.ctrlKey,
      didDrag: false,
      raf: 0,
    };

    const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

    const update = () => {
      const c = containerRef.current;
      if (!c) return;
      const cRect = c.getBoundingClientRect();

      // Auto-scroll when dragging near the top or bottom edge
      const zone = 48;
      const offsetY = drag.clientY - cRect.top;
      if (offsetY < zone) {
        c.scrollTop -= Math.min(24, Math.ceil((zone - offsetY) / 4));
      } else if (offsetY > c.clientHeight - zone) {
        c.scrollTop += Math.min(24, Math.ceil((offsetY - (c.clientHeight - zone)) / 4));
      }

      const x = clamp(drag.clientX - cRect.left, 0, c.clientWidth) + c.scrollLeft;
      const y = clamp(drag.clientY - cRect.top, 0, c.clientHeight) + c.scrollTop;
      const left = Math.min(drag.anchorX, x);
      const top = Math.min(drag.anchorY, y);
      const width = Math.abs(drag.anchorX - x);
      const height = Math.abs(drag.anchorY - y);
      setMarqueeRect({ left, top, width, height });

      const ids = new Set(drag.baseSelection);
      c.querySelectorAll('[data-content-id]').forEach((el) => {
        const r = el.getBoundingClientRect();
        const elLeft = r.left - cRect.left + c.scrollLeft;
        const elTop = r.top - cRect.top + c.scrollTop;
        const intersects =
          left < elLeft + r.width &&
          left + width > elLeft &&
          top < elTop + r.height &&
          top + height > elTop;
        if (intersects) {
          const id = el.getAttribute('data-content-id');
          if (id) ids.add(id);
        }
      });
      setSelectedItems(ids);
    };

    const tick = () => {
      if (drag.didDrag) update();
      drag.raf = requestAnimationFrame(tick);
    };
    drag.raf = requestAnimationFrame(tick);

    const finish = (fromMouseUp: boolean) => {
      cancelDrag.current = null;
      cancelAnimationFrame(drag.raf);
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
      window.removeEventListener('blur', handleWindowBlur);
      setMarqueeRect(null);
      // A plain click on the background (no drag) clears the selection
      if (fromMouseUp && !drag.didDrag && !drag.additive) {
        setSelectedItems(new Set());
      }
    };

    const handleMove = (ev: MouseEvent) => {
      drag.clientX = ev.clientX;
      drag.clientY = ev.clientY;
      if (!drag.didDrag) {
        const dx = ev.clientX - drag.startClientX;
        const dy = ev.clientY - drag.startClientY;
        if (dx * dx + dy * dy >= 16) drag.didDrag = true;
      }
    };

    const handleUp = () => {
      if (drag.didDrag) update();
      finish(true);
    };
    const handleWindowBlur = () => finish(false);

    cancelDrag.current = handleWindowBlur;
    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
    window.addEventListener('blur', handleWindowBlur);
  };

  return { marqueeRect, handleMarqueeMouseDown };
}
