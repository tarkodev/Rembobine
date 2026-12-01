import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Maximize,
  Minimize,
  SkipBack,
  SkipForward,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useScreenshotTooltip } from '../Hooks/useScreenshotTooltip';
import { useScreenshotCopy } from '../Hooks/useScreenshotCopy';
import { useAppState } from '../Context/AppStateContext';
import { useSettings } from '../Context/SettingsContext';
import { getContentGameIcon } from '../Utils/GameIconUtils';
import { consumeEscape } from '../Utils/KeyboardUtils';
import { useModal } from '../Context/ModalContext';
import { MAX_SCREENSHOT_ZOOM, useScreenshotViewport } from '../Hooks/useScreenshotViewport';
import type { Screenshot } from '../Models/types';
import { getContentFileUrl } from '../Utils/FileUtils';
import { getScreenshotRatio, rememberScreenshotRatio } from '../Utils/ScreenshotUtils';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import Button from './Button';
import LibraryMediaMetadata from './LibraryMediaMetadata';
import { ScreenshotRenameInput, ScreenshotViewerActions } from './ScreenshotActions';

interface ScreenshotViewerProps {
  screenshot: Screenshot;
  navigation?: {
    previous?: Screenshot;
    next?: Screenshot;
    onSelect: (screenshot: Screenshot) => void;
  };
  onBack: () => void;
}

const playerButtonClass =
  'flex items-center justify-center p-1.5 rounded-full text-white/90 cursor-pointer transition-colors hover:text-white hover:bg-white/15 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent';

export default function ScreenshotViewer({
  screenshot,
  navigation,
  onBack,
}: ScreenshotViewerProps) {
  const { isModalOpen } = useModal();
  const screenshotTooltip = useScreenshotTooltip();
  const { gameList } = useAppState();
  const { games, loadGameArtwork } = useSettings();
  const gameIcon = useMemo(
    () => getContentGameIcon(screenshot, gameList, games, loadGameArtwork),
    [screenshot, gameList, games, loadGameArtwork],
  );
  const { previous, next, onSelect } = navigation ?? {};
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  useScreenshotCopy(!isModalOpen && !renaming, () => [screenshot]);
  const fullscreenRef = useRef(false);
  const [imageFailed, setImageFailed] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(false);
  const hideTimer = useRef<number | undefined>(undefined);
  const controlGroupClass = `flex items-center gap-1 has-[:focus-visible]:pointer-events-auto [@media(hover:none)]:pointer-events-auto ${controlsVisible ? 'pointer-events-auto' : ''}`;

  function showControls(event: React.PointerEvent<HTMLDivElement>) {
    window.clearTimeout(hideTimer.current);
    setControlsVisible(true);
    if (event.target instanceof Element && event.target.closest('button')) return;
    hideTimer.current = window.setTimeout(() => setControlsVisible(false), 1750);
  }
  const imageKey = screenshot.selectionId ?? screenshot.filePath;
  const {
    stageRef,
    viewportRef,
    viewportSize,
    frameFitted,
    imageFitted,
    imageRef,
    onImageLoad,
    view,
    isPanning,
    changeZoom,
    onPointerDown,
    onPointerMove,
    endPan,
  } = useScreenshotViewport(imageKey, getScreenshotRatio(screenshot));
  const hasImage = imageFitted && !imageFailed;

  useLayoutEffect(() => {
    setRenaming(false);
    setImageFailed(false);
  }, [screenshot.filePath]);

  const toggleFullscreen = useCallback(() => {
    const enabled = !fullscreenRef.current;
    fullscreenRef.current = enabled;
    setIsFullscreen(enabled);
    sendMessageToBackend('ToggleFullscreen', { enabled });
  }, []);

  useEffect(
    () => () => {
      window.clearTimeout(hideTimer.current);
      if (fullscreenRef.current) sendMessageToBackend('ToggleFullscreen', { enabled: false });
    },
    [],
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isModalOpen || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey)
        return;

      switch (event.key) {
        case 'ArrowLeft':
          if (!previous || !onSelect) return;
          onSelect(previous);
          break;
        case 'ArrowRight':
          if (!next || !onSelect) return;
          onSelect(next);
          break;
        case 'f':
        case 'F':
          if (event.repeat) return;
          toggleFullscreen();
          break;
        case 'Escape':
          if (!consumeEscape(event)) return;
          if (isFullscreen) toggleFullscreen();
          else onBack();
          break;
        default:
          return;
      }
      event.preventDefault();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isModalOpen, isFullscreen, next, onBack, onSelect, previous, toggleFullscreen]);

  return (
    <section
      className={`@container flex h-full min-h-0 flex-col overflow-hidden p-4 ${frameFitted ? 'bg-base-200' : 'bg-base-300'}`}
    >
      {!isFullscreen && (
        <header className="mb-2 grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 @min-[56rem]:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
          <div className="flex min-w-0 items-center gap-2">
            <Button variant="ghost" size="sm" onClick={onBack} aria-label="Back">
              <ArrowLeft size={18} />
            </Button>
            {renaming ? (
              <ScreenshotRenameInput screenshot={screenshot} onClose={() => setRenaming(false)} />
            ) : (
              <h1
                className="card-title min-w-0 truncate !block"
                title={screenshotTooltip(screenshot)}
              >
                {screenshot.title}
              </h1>
            )}
          </div>
          <div className="col-span-2 row-start-2 flex flex-wrap justify-center gap-2 @min-[56rem]:col-span-1 @min-[56rem]:col-start-2 @min-[56rem]:row-start-1">
            <ScreenshotViewerActions screenshot={screenshot} onRename={() => setRenaming(true)} />
          </div>
          <div className="col-start-2 row-start-1 justify-self-end whitespace-nowrap text-xs text-gray-300 @min-[56rem]:col-start-3">
            <LibraryMediaMetadata
              game={screenshot.game}
              gameIcon={gameIcon}
              fileSize={screenshot.fileSize}
              createdAt={screenshot.createdAt}
            />
          </div>
        </header>
      )}
      <div
        ref={stageRef}
        className={`flex items-center justify-center overflow-hidden bg-inherit ${isFullscreen ? 'fixed inset-0 z-50' : 'min-h-0 flex-1'}`}
      >
        <div
          className={`relative shrink-0 overflow-hidden ${hasImage ? '' : 'bg-base-300'} ${isFullscreen ? '' : 'rounded-lg'}`}
          style={viewportSize}
          onPointerEnter={showControls}
          onPointerMove={showControls}
          onPointerLeave={() => {
            window.clearTimeout(hideTimer.current);
            setControlsVisible(false);
          }}
        >
          <div
            ref={viewportRef}
            data-cursor-hidden={controlsVisible ? undefined : ''}
            className={`absolute inset-0 overflow-hidden ${view.scale > 1 ? `touch-none ${isPanning ? 'cursor-grabbing' : 'cursor-grab'}` : ''}`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endPan}
            onPointerCancel={endPan}
            onLostPointerCapture={endPan}
          >
            {imageFailed ? (
              <div
                className="grid h-full place-items-center p-4 text-center text-white/70"
                role="status"
              >
                Could not open this screenshot.
              </div>
            ) : (
              <img
                key={imageKey}
                ref={imageRef}
                className={`block h-full w-full select-none object-contain ${imageFitted ? '' : 'invisible'}`}
                style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
                draggable={false}
                src={getContentFileUrl(screenshot.filePath)}
                alt={screenshot.title}
                onLoad={(event) => {
                  rememberScreenshotRatio(screenshot, event.currentTarget);
                  onImageLoad(event);
                }}
                onError={() => setImageFailed(true)}
              />
            )}
          </div>
          <div
            className={`pointer-events-none absolute inset-x-0 bottom-0 isolate flex flex-wrap items-center px-3 pb-2 select-none transition-opacity duration-200 has-[:focus-visible]:opacity-100 [@media(hover:none)]:opacity-100 ${controlsVisible ? 'opacity-100' : 'opacity-0'}`}
          >
            {hasImage && (
              <div className="absolute inset-x-0 bottom-0 -z-10 h-24 bg-linear-to-t from-black/80 via-black/35 to-transparent" />
            )}
            {navigation && (
              <div className={controlGroupClass}>
                <button
                  type="button"
                  className={playerButtonClass}
                  disabled={!previous}
                  onClick={() => previous && navigation.onSelect(previous)}
                  aria-label="Previous screenshot"
                  title="Previous screenshot (←)"
                >
                  <SkipBack className="h-5 w-5" />
                </button>
                <button
                  type="button"
                  className={playerButtonClass}
                  disabled={!next}
                  onClick={() => next && navigation.onSelect(next)}
                  aria-label="Next screenshot"
                  title="Next screenshot (→)"
                >
                  <SkipForward className="h-5 w-5" />
                </button>
              </div>
            )}
            <div className={`ml-auto ${controlGroupClass}`}>
              <button
                type="button"
                className={playerButtonClass}
                disabled={imageFailed || view.scale <= 1}
                onClick={() => changeZoom((scale) => scale - 0.5)}
                aria-label="Zoom out"
                title="Zoom out"
              >
                <ZoomOut className="h-5 w-5" />
              </button>
              <button
                type="button"
                className={playerButtonClass}
                disabled={imageFailed || view.scale >= MAX_SCREENSHOT_ZOOM}
                onClick={() => changeZoom((scale) => scale + 0.5)}
                aria-label="Zoom in"
                title="Zoom in"
              >
                <ZoomIn className="h-5 w-5" />
              </button>
              <button
                type="button"
                className={playerButtonClass}
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                title={isFullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen (F)'}
                onClick={toggleFullscreen}
              >
                {isFullscreen ? <Minimize className="h-5 w-5" /> : <Maximize className="h-5 w-5" />}
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
