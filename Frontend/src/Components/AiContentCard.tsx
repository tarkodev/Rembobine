import { getContentFileUrl } from '../Utils/FileUtils';
import { timeStringToSeconds } from '../Utils/NumberUtils';
import React, { useEffect, useState, useRef, memo } from 'react';
import { AiProgress } from '../Models/types';

interface VideoBackgroundProps {
  videoUrl: string;
  bookmarks: Array<{ id: number; type: string; time: string }>;
}

// Memoized video component to prevent re-renders
const VideoBackground = memo(({ videoUrl, bookmarks }: VideoBackgroundProps) => {
  const [currentKillIndex, setCurrentKillIndex] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const endTimeRef = useRef<number>(0);

  // Handle video playback of bookmarks
  useEffect(() => {
    if (!videoRef.current || bookmarks.length === 0) {
      // If no kill bookmarks, just play the video normally
      if (videoRef.current) {
        videoRef.current.play().catch((err) => console.error('Video play error:', err));
      }
      return;
    }

    const video = videoRef.current;
    const currentKill = bookmarks[currentKillIndex % bookmarks.length];
    const killTime = timeStringToSeconds(currentKill.time);
    const startTime = Math.max(0, killTime - 5); // 5 seconds before
    const endTime = killTime + 5; // 5 seconds after

    endTimeRef.current = endTime;

    // Seek to the start time
    video.currentTime = startTime;
    video.play().catch((err) => console.error('Video play error:', err));
  }, [currentKillIndex, bookmarks, videoUrl]);

  // Separate effect for timeupdate listener to avoid re-creating it
  useEffect(() => {
    if (!videoRef.current || bookmarks.length === 0) return;

    const video = videoRef.current;

    const handleTimeUpdate = () => {
      if (video.currentTime >= endTimeRef.current) {
        // Move to next bookmark
        const nextIndex = (currentKillIndex + 1) % bookmarks.length;
        setCurrentKillIndex(nextIndex);
      }
    };

    video.addEventListener('timeupdate', handleTimeUpdate);

    return () => {
      video.removeEventListener('timeupdate', handleTimeUpdate);
    };
  }, [currentKillIndex, bookmarks.length]);

  return (
    <video
      ref={videoRef}
      src={videoUrl}
      className="w-full h-full object-cover"
      muted
      loop={bookmarks.length === 0}
      playsInline
    />
  );
});

VideoBackground.displayName = 'VideoBackground';

interface AiContentCardProps {
  progress: AiProgress;
  preview: boolean;
}

const AiContentCard: React.FC<AiContentCardProps> = ({ progress, preview }) => {
  const { content } = progress;
  const failed = progress.progress < 0;
  const percent = Math.max(0, Math.min(100, Math.round(progress.progress)));
  const videoUrl = `${getContentFileUrl(content.filePath)}&type=${content.type.toLowerCase()}`;
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!preview || !ref.current) return;
    let inView = false;
    const update = () => setVisible(inView && !document.hidden);
    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      update();
    });
    observer.observe(ref.current);
    document.addEventListener('visibilitychange', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, [preview]);

  return (
    <div
      ref={ref}
      data-highlight-job={progress.id}
      className="card card-compact shadow-xl w-full relative highlight-card overflow-hidden"
    >
      <div className="rounded-lg highlight-border p-px h-full">
        <div className="card relative h-full bg-base-300 z-2">
          {/* Video Figure */}
          <figure className="relative aspect-video">
            {/* Video Background */}
            {preview && visible && (
              <VideoBackground videoUrl={videoUrl} bookmarks={content.bookmarks} />
            )}

            {/* Backdrop Blur Overlay */}
            <div className="absolute inset-0 backdrop-blur-[2px] bg-black/30" />

            {/* Centered Content */}
            <div className="absolute inset-0 flex flex-col items-center justify-center p-4">
              <p className="text-base  text-white/90">
                {failed ? 'Highlight failed' : 'Creating Highlight'}
              </p>
              {!failed && (
                <div className="mt-3 w-2/3">
                  <div className="w-full h-1.5 bg-white/20 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-white/90 rounded-full"
                      style={{
                        width: `${percent}%`,
                        transition: 'width 0.7s ease-out',
                      }}
                    ></div>
                  </div>
                  <p className="text-xs text-center mt-1.5 text-white/80">
                    <span>{percent}%</span>
                  </p>
                </div>
              )}
            </div>
          </figure>

          {/* Card Body - Game Title */}
          <div className="card-body gap-1.5 pt-2 text-gray-300">
            <div className="flex justify-between items-center">
              <h2 className="card-title truncate h-[36px]">{progress.content.game}</h2>
            </div>
            <p className="text-xs opacity-70 truncate" title={content.fileName}>
              {content.title || content.fileName}
            </p>
            <p className="text-sm line-clamp-2" title={progress.message}>
              {progress.message}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AiContentCard;
