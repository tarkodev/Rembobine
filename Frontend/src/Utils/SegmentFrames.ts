import type { Segment } from '../Models/types';
import { getVideoPlaybackUrl } from './FileUtils';

export const lastSegmentTime = (segment: Segment) =>
  Math.max(segment.startTime, segment.endTime - 0.000001);

function presentedTime(player: HTMLVideoElement, seek: () => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      player.cancelVideoFrameCallback(callback);
      player.removeEventListener('error', fail);
    };
    const fail = () => {
      cleanup();
      reject(new Error('Video frame unavailable'));
    };
    const timer = window.setTimeout(fail, 3000);
    const callback = player.requestVideoFrameCallback((_, frame) => {
      cleanup();
      resolve(frame.mediaTime);
    });
    player.addEventListener('error', fail);
    seek();
  });
}

export async function readSegmentFrames(segments: Segment[]) {
  const frames = new Map<number, { firstFrameTime: number; lastFrameTime: number }>();
  const player = document.createElement('video');
  if (!player.requestVideoFrameCallback || document.hidden) return frames;
  player.muted = true;
  player.preload = 'auto';
  const unavailable = new Set<string>();
  try {
    for (const segment of segments) {
      const url = getVideoPlaybackUrl(segment.filePath, segment.type, segment.contentId);
      if (unavailable.has(url) || document.hidden) continue;
      try {
        if (player.src !== url) {
          // Consume the initial frame before seeking so it cannot satisfy a boundary request.
          await presentedTime(player, () => {
            player.src = url;
          });
        }
        const firstFrameTime = await presentedTime(player, () => {
          player.currentTime = segment.startTime;
        });
        const lastFrameTime = await presentedTime(player, () => {
          player.currentTime = lastSegmentTime(segment);
        });
        frames.set(segment.id, { firstFrameTime, lastFrameTime });
      } catch {
        // The exporter also accepts timeline bounds for media this WebView cannot decode.
        unavailable.add(url);
      }
    }
  } finally {
    player.removeAttribute('src');
    player.load();
  }
  return frames;
}
