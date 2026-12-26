import { useEffect, useState, type RefObject } from 'react';

// Request one byte per visible bar plus a viewport on either side. Scrolling
// inside this buffer needs no redraw. Abort obsolete reads on seek or close.
export function useWaveformView(
  canvasRef: RefObject<HTMLCanvasElement | null>,
  scrollRef: RefObject<HTMLDivElement | null>,
  url: string | null,
  totalWidth: number,
  version: number,
) {
  const [unavailable, setUnavailable] = useState<string | null>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    const scroller = scrollRef.current;
    if (!canvas || !scroller || !url || totalWidth <= 0) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    let frame = 0;
    let active: AbortController | null = null;
    let first = 0;
    let last = 0;

    function request() {
      if (!scroller || !canvas || !ctx) return;
      const view = scroller.clientWidth;
      const x = scroller.scrollLeft;
      if (!view || (x >= first && x + view <= last)) return;
      const width = Math.min(16384, view * 3, Math.ceil(totalWidth));
      const left = Math.max(0, Math.min(Math.floor(x - view), Math.ceil(totalWidth) - width));
      active?.abort();
      active = new AbortController();
      const { signal } = active;
      first = left;
      last = left + width;
      fetch(`${url}&pixels=${totalWidth}&left=${left}&width=${width}`, { signal })
        .then(async (response) => {
          if (!response.ok || response.headers.get('content-type') !== 'application/octet-stream')
            throw new Error('Waveform unavailable');
          const bars = new Uint8Array(await response.arrayBuffer());
          if (signal.aborted) return;
          if (bars.length !== width + 1) throw new Error('Incomplete waveform');
          setUnavailable(null);
          canvas.width = width;
          canvas.style.left = `${left}px`;
          ctx.fillStyle = '#49515b';
          const scale = (canvas.height * 0.8) / (bars[0] || 128);
          for (let i = 0; i < width; i++) {
            const height = Math.max(1, bars[i + 1] * scale);
            ctx.fillRect(i, canvas.height - height, 1, height);
          }
        })
        .catch(() => {
          if (!signal.aborted) {
            first = last = 0;
            setUnavailable(url);
          }
        });
    }

    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(request);
    };
    schedule();
    scroller.addEventListener('scroll', schedule, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      active?.abort();
      scroller.removeEventListener('scroll', schedule);
    };
  }, [canvasRef, scrollRef, url, totalWidth, version]);
  return !!url && unavailable === url;
}
