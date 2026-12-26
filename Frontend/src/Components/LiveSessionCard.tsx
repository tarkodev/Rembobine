import { getThumbnailUrl } from '../Utils/FileUtils';
import { useEffect, useRef, useState } from 'react';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import { Recording } from '../Models/types';
import { useSelectedVideo } from '../Context/SelectedVideoContext';
import { useRecordingSnapshot } from '../Hooks/useRecordingSnapshot';
import { formatCreatedAt } from '../Utils/ContentFormat';
import { gameIconSource } from '../Utils/GameIconSource';
import { useAppState } from '../Context/AppStateContext';
import { useSettings } from '../Context/SettingsContext';
import LibraryGameIcon from './LibraryGameIcon';
import { Monitor } from 'lucide-react';
import { getLiveThumbnail, setLiveThumbnail } from '../Utils/LiveThumbnails';

// The session being recorded; opening it plays a stream-copied snapshot of the file so far
export default function LiveSessionCard({
  recording,
  isFinishing = false,
}: {
  recording: Recording;
  isFinishing?: boolean;
}) {
  const startMs = new Date(recording.startTime).getTime();
  const filePath = recording.filePath;
  const [thumbnailUrl, setThumbnailUrl] = useState(() =>
    filePath ? getLiveThumbnail(filePath) : undefined,
  );
  const [thumbnailLoaded, setThumbnailLoaded] = useState(() => !!thumbnailUrl);
  const [previewWarning, setPreviewWarning] = useState('');
  const [ignored, setIgnored] = useState<string>();
  const lostSource = !isFinishing && recording.captureUnavailable === true;
  const card = useRef<HTMLDivElement>(null);
  const { opening, openSnapshot, failure } = useRecordingSnapshot();
  const { setSelectedVideo } = useSelectedVideo();
  const { gameList } = useAppState();
  const { games: gameSettings, loadGameArtwork } = useSettings();
  const iconSrc = gameIconSource(
    recording.game,
    undefined,
    gameList,
    gameSettings,
    loadGameArtwork,
  );
  // Opening usually takes well under a second, so the overlay only shows when it takes longer
  const [showOpening, setShowOpening] = useState(false);
  useEffect(() => {
    if (!opening) {
      setShowOpening(false);
      return;
    }
    const timer = setTimeout(() => setShowOpening(true), 300);
    return () => clearTimeout(timer);
  }, [opening]);

  // Ask for a fresh sample only while this card is on screen. An old cached
  // image is not evidence that the game is still visible to OBS.
  useEffect(() => {
    if (!filePath || !card.current) return;
    let visible = false;
    setPreviewWarning('');
    if (lostSource) {
      setLiveThumbnail(filePath);
      setThumbnailLoaded(false);
      setThumbnailUrl(undefined);
      return;
    }
    setThumbnailLoaded(!!getLiveThumbnail(filePath));
    const update = () => {
      if (visible && !document.hidden && !isFinishing)
        sendMessageToBackend('RefreshLiveThumbnail', { filePath });
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      update();
    });
    observer.observe(card.current);
    const load = () => setThumbnailUrl(`${getThumbnailUrl(filePath)}&live=1&t=${Date.now()}`);
    const handleMessage = (event: CustomEvent) => {
      const { method, content } = event.detail;
      if (method !== 'LiveThumbnailReady' || content.filePath !== filePath) return;
      const span = content.seconds > 0 ? ` over ${content.seconds} s` : '';
      setPreviewWarning(
        content.issue === 'unchanged'
          ? `Sampled previews look unchanged${span}.`
          : content.issue === 'black'
            ? `Sampled previews are near black${span}.`
            : content.issue === 'unavailable'
              ? `Preview unavailable${span}.`
              : content.available === false
                ? 'Preview is black or unavailable.'
                : '',
      );
      if (content.available === false) {
        setThumbnailLoaded(false);
        setLiveThumbnail(filePath);
        setThumbnailUrl(undefined);
      } else load();
    };
    window.addEventListener('websocket-message', handleMessage as EventListener);
    document.addEventListener('visibilitychange', update);
    const timer = window.setInterval(update, 15000);
    load();
    return () => {
      observer.disconnect();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('websocket-message', handleMessage as EventListener);
    };
  }, [filePath, isFinishing, lostSource]);

  return (
    <div
      ref={card}
      className={`card card-compact bg-base-300 text-gray-300 w-full ${opening ? 'cursor-default' : 'cursor-pointer'}`}
      onClick={() => {
        if (filePath) openSnapshot(filePath, setSelectedVideo);
      }}
    >
      <figure className="relative aspect-video border border-b-0 border-[#49515b] [background:linear-gradient(#000,#000)_padding-box,linear-gradient(#49515b,#49515b)_border-box]">
        <div
          className={`absolute inset-0 rounded-none bg-base-200/75 transition-opacity duration-200 ${thumbnailLoaded ? 'opacity-0' : 'opacity-100'}`}
        ></div>
        {!lostSource && thumbnailUrl && (
          <img
            src={thumbnailUrl}
            alt="thumbnail"
            className={`w-full h-full object-contain select-none transition-opacity duration-200 ${thumbnailLoaded ? 'opacity-100' : 'opacity-0'}`}
            width={1600}
            height={900}
            draggable={false}
            onLoad={() => {
              if (filePath) setLiveThumbnail(filePath, thumbnailUrl);
              setThumbnailLoaded(true);
            }}
            onError={() => {
              setThumbnailLoaded(false);
              if (filePath) setLiveThumbnail(filePath);
              setThumbnailUrl(undefined);
            }}
          />
        )}
        {!isFinishing && (
          <span className="absolute top-2 left-2 flex items-center gap-1.5 bg-black/75 text-white text-xs px-2 py-1 rounded">
            <span className="h-2 w-2 rounded-full bg-red-500" />
            REC
          </span>
        )}
        {(lostSource || previewWarning) &&
          ignored !== filePath &&
          !isFinishing &&
          !opening &&
          !failure && (
            <div
              className="absolute inset-x-0 bottom-0 bg-black/85 p-2 text-center text-sm text-warning"
              role="status"
            >
              <p>
                {lostSource
                  ? 'Waiting for the game video to return.'
                  : `${previewWarning} Check the capture source.`}
              </p>
              <button
                type="button"
                className="text-xs underline text-gray-200"
                onClick={(event) => {
                  event.stopPropagation();
                  setIgnored(filePath);
                }}
              >
                Hide for this session
              </button>
            </div>
          )}
        {failure && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/80 p-2 text-sm text-white">
            <span role="alert">{failure}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={(event) => {
                event.stopPropagation();
                if (filePath) openSnapshot(filePath, setSelectedVideo);
              }}
            >
              Retry
            </button>
          </div>
        )}
        {showOpening && (
          <div className="absolute inset-0 bg-black/70 flex items-center justify-center gap-2 text-sm text-white">
            <span className="loading loading-spinner loading-xs" />
            Opening...
          </div>
        )}
      </figure>

      <div className="card-body gap-1 pt-2 border border-t-0 border-[#49515b] rounded-b-[inherit]">
        <div className="flex justify-between items-center">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            {recording.game === 'Manual Recording' ? (
              <Monitor size={18} />
            ) : (
              <LibraryGameIcon src={iconSrc} name={recording.game} />
            )}
            <h2 className="card-title !block truncate min-w-0">{recording.game}</h2>
          </div>
          {/* Same size as the menu button on other cards so the rows line up */}
          <span className="btn btn-ghost btn-sm btn-circle invisible" aria-hidden="true" />
        </div>
        <div className="text-sm text-gray-200">
          {formatCreatedAt(new Date(startMs).toISOString())}
        </div>
      </div>
    </div>
  );
}
