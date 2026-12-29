import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { PreRecording, Recording, GameResponse, GameSetting, Display } from '../Models/types';
import { Ellipsis, Ban, Eye, EyeOff, Trash2 } from 'lucide-react';
import { Gamepad2, Monitor, AppWindow } from 'lucide';
import { MorphIcon } from 'morphicons/react';
import { useSettings, useSettingsUpdater } from '../Context/SettingsContext';
import { useAppState } from '../Context/AppStateContext';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import Button from './Button';
import ConfirmationModal from './ConfirmationModal';
import { useModal } from '../Context/ModalContext';
import { useSegments } from '../Context/SegmentsContext';
import DropdownSelect from './DropdownSelect';

const pad = (n: number) => String(n).padStart(2, '0');

interface RecordingCardProps {
  recording?: Recording;
  preRecording?: PreRecording;
}

const RecordingCard: React.FC<RecordingCardProps> = ({ recording, preRecording }) => {
  const timerRef = useRef<HTMLSpanElement>(null);
  const previewImgRef = useRef<HTMLImageElement>(null);
  const previewVisibleRef = useRef(false);
  const settings = useSettings();
  const showGameBackground = settings.showGameBackground && settings.loadGameArtwork;
  const updateSettings = useSettingsUpdater();
  const state = useAppState();
  const [coverUrl, setCoverUrl] = useState<string | null>(null);
  const lastFetchedGameRef = useRef<string | null>(null);
  const [showShockwave, setShowShockwave] = useState(false);
  const [hasPreviewFrame, setHasPreviewFrame] = useState(false);
  const [replayStatus, setReplayStatus] = useState('');

  const gameName = preRecording ? preRecording.game : recording?.game;
  const gameListEntry = state.gameList.find((g) => g.name === gameName);
  const canBlockGame = !!gameListEntry && gameListEntry.executables.length > 0;
  const canTogglePreview = !!recording && !preRecording && recording.endTime == null;
  const { openModal, closeModal } = useModal();
  const { segments } = useSegments();
  const filePath = canTogglePreview ? recording?.filePath : undefined;
  const hasDraft = !!filePath && segments.some((segment) => segment.filePath === filePath);
  const previewEnabled = canTogglePreview && state.recordingPreviewEnabled;

  // Monitor dropdown next to the Display capture indicator: manual recordings only, when several
  // monitors share the display's aspect ratio (game recordings follow the game's monitor).
  const isManualRecording = gameName === 'Manual Recording';
  const captureMode = recording?.isUsingGameHook
    ? 'game'
    : recording?.isUsingWindowCapture
      ? 'window'
      : 'display';
  const isDisplayCapture =
    !!recording && !recording.captureUnavailable && captureMode === 'display';
  const captureTooltip = recording?.captureUnavailable
    ? 'Waiting for the game window to return'
    : captureMode === 'game'
      ? 'Game capture (using game hook)'
      : captureMode === 'window'
        ? 'Window capture (game hook unavailable)'
        : 'Display capture (not using game hook)';
  const captureTooltipColor = captureMode === 'game' ? 'tooltip-success' : 'tooltip-warning';
  const CaptureIcon =
    captureMode === 'game' ? Gamepad2 : captureMode === 'window' ? AppWindow : Monitor;
  const displayAspectRatio = (d: Display) => (d.height > 0 ? d.width / d.height : 0);
  // Resolve against the live display list: a cached selectedDisplay from an older version may
  // lack the width/height fields needed for the aspect-ratio comparison.
  const currentDisplay =
    (settings.selectedDisplay &&
      state.displays.find((d) => d.deviceId === settings.selectedDisplay!.deviceId)) ||
    state.displays.find((d) => d.isPrimary) ||
    state.displays[0] ||
    null;
  const sameRatioDisplays = useMemo(() => {
    if (!currentDisplay || displayAspectRatio(currentDisplay) <= 0) return [];
    return state.displays.filter(
      (d) => Math.abs(displayAspectRatio(d) - displayAspectRatio(currentDisplay)) < 0.02,
    );
  }, [state.displays, currentDisplay]);
  const showMonitorDropdown = isDisplayCapture && isManualRecording && sameRatioDisplays.length > 1;

  const monitorItems = sameRatioDisplays.map((d) => {
    const displayIndex = state.displays.findIndex((other) => other.deviceId === d.deviceId);
    const hasDuplicateName = state.displays.some(
      (other, j) => j !== displayIndex && other.deviceName === d.deviceName,
    );
    return {
      value: d.deviceId,
      label: hasDuplicateName
        ? `${d.deviceName} (${displayIndex + 1})${d.isPrimary ? ' (Primary)' : ''}`
        : `${d.deviceName}${d.isPrimary ? ' (Primary)' : ''}`,
    };
  });

  const handleAddToBlocklist = useCallback(() => {
    if (!gameListEntry) return;
    const games = settings.games.some((g) => g.name === gameListEntry.name)
      ? settings.games.map((g) => (g.name === gameListEntry.name ? { ...g, record: false } : g))
      : [
          ...settings.games,
          {
            name: gameListEntry.name,
            paths: [],
            igdbId: gameListEntry.igdbId ?? null,
            icon: gameListEntry.icon,
            customIcon: null,
            record: false,
            qualityOverride: null,
            canvasModeOverride: null,
            videoFramingOverride: null,
            recordingModeOverride: null,
            discardSessionsWithoutBookmarksOverride: null,
            enableHdrOverride: null,
            volumeOverride: null,
            highlightPaddingOverride: null,
          } as GameSetting,
        ];
    updateSettings({ games });
    sendMessageToBackend('StopRecording');
  }, [gameListEntry, settings.games, updateSettings]);

  // Listen for bookmarks and preview frames.
  useEffect(() => {
    let clearStatus: number | undefined;
    const showReplayStatus = (text: string, duration = 8000) => {
      window.clearTimeout(clearStatus);
      setReplayStatus(text);
      clearStatus = window.setTimeout(() => setReplayStatus(''), duration);
    };
    setReplayStatus('');
    const handleMessage = (event: CustomEvent) => {
      const method = event.detail?.method;
      const data = event.detail?.content;
      if (method === 'ReplayBufferSaveStarted') {
        showReplayStatus(
          data?.queued ? 'Replay queued. Its end may shift.' : 'Saving replay…',
          30000,
        );
      } else if (
        method === 'ReplayBufferSaved' &&
        data?.game === recording?.game &&
        Number.isFinite(data?.duration) &&
        new Date(data?.recordingStart).getTime() === new Date(recording?.startTime ?? 0).getTime()
      ) {
        const late = data.delay >= 0.5 ? ` · ended ${data.delay.toFixed(1)} s late` : '';
        const short =
          data.duration + 2 < data.requestedLength ? ` of ${data.requestedLength} s` : '';
        showReplayStatus(`Replay saved · ${data.duration.toFixed(1)} s${short}${late}`);
      } else if (method === 'ReplayBufferNotReady') {
        showReplayStatus(
          data?.busy
            ? 'Already saving and clearing the buffer. No second replay started.'
            : 'Waiting for new video. Try saving again in a moment.',
        );
      } else if (method === 'ReplayBufferSaveFailed') {
        showReplayStatus('Check the last replay save.');
      }
      if (method === 'BookmarkCreated' || method === 'ReplayBufferSaveStarted') {
        setShowShockwave(true);
        setTimeout(() => setShowShockwave(false), 600);
      } else if (method === 'RecordingPreviewFrame') {
        const img = previewImgRef.current;
        const b64 = event.detail?.content?.jpegBase64;
        if (previewVisibleRef.current && img && typeof b64 === 'string' && b64.length > 0) {
          img.src = `data:image/jpeg;base64,${b64}`;
          setHasPreviewFrame(true);
        }
      }
    };

    window.addEventListener('websocket-message', handleMessage as EventListener);
    return () => {
      window.removeEventListener('websocket-message', handleMessage as EventListener);
      window.clearTimeout(clearStatus);
    };
  }, [recording?.startTime, recording?.game]);

  useEffect(() => {
    const img = previewImgRef.current;
    if (!previewEnabled || !img) return;
    let inView = false;
    let disposed = false;
    setHasPreviewFrame(false);
    const update = () => {
      const visible = !disposed && inView && !document.hidden;
      if (previewVisibleRef.current === visible) return;
      previewVisibleRef.current = visible;
      if (!visible) {
        setHasPreviewFrame(false);
        img.removeAttribute('src');
      }
      sendMessageToBackend('RecordingPreviewVisibility', { visible });
    };
    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      update();
    });
    observer.observe(img);
    document.addEventListener('visibilitychange', update);
    return () => {
      disposed = true;
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
      update();
    };
  }, [previewEnabled, recording?.startTime]);

  useEffect(() => {
    const origin = preRecording?.detectedAt ?? recording?.startTime;
    if (!origin) return;
    const startTime = new Date(origin).getTime();

    const updateElapsedTime = () => {
      if (!timerRef.current) return;
      const now = Date.now();
      const secondsElapsed = Math.max(0, Math.floor((now - startTime) / 1000));

      const hours = Math.floor(secondsElapsed / 3600);
      const minutes = Math.floor((secondsElapsed % 3600) / 60);
      const seconds = secondsElapsed % 60;

      timerRef.current.textContent =
        hours > 0
          ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
          : `${pad(minutes)}:${pad(seconds)}`;
    };

    updateElapsedTime();
    const intervalId = setInterval(updateElapsedTime, 1000);
    return () => clearInterval(intervalId);
  }, [recording?.startTime, preRecording]);

  // Fetch game data from Segra.tv API
  const fetchGameData = useCallback(async () => {
    // Skip API call entirely if game background is disabled
    if (!showGameBackground) {
      setCoverUrl(null);
      lastFetchedGameRef.current = null;
      return;
    }

    const gameName = preRecording ? preRecording.game : recording?.game;

    // Don't fetch for "Manual Recording"
    if (!gameName || gameName === 'Manual Recording') {
      setCoverUrl(null);
      return;
    }

    try {
      // Use coverImageId directly if available, otherwise search by name
      const coverImageId = recording?.coverImageId || preRecording?.coverImageId;
      if (coverImageId) {
        setCoverUrl(`https://segra.tv/api/games/cover/${coverImageId}`);
        lastFetchedGameRef.current = gameName;
        return;
      }

      // Skip if we already fetched for this game
      if (lastFetchedGameRef.current === gameName) {
        return;
      }

      const response = await fetch(
        `https://segra.tv/api/games/search?name=${encodeURIComponent(gameName)}`,
      );

      if (!response.ok) {
        throw new Error('Game not found');
      }

      const data: GameResponse = await response.json();

      if (data.game?.cover?.image_id) {
        setCoverUrl(`https://segra.tv/api/games/cover/${data.game.cover.image_id}`);
      }
      lastFetchedGameRef.current = gameName;
    } catch (error) {
      console.error('Error fetching game data:', error);
      setCoverUrl(null);
      lastFetchedGameRef.current = gameName;
    }
  }, [preRecording, recording, showGameBackground]);

  // Call fetchGameData when game changes
  useEffect(() => {
    fetchGameData();
  }, [fetchGameData]);

  return (
    <div className="mb-2 px-2">
      <div className="group bg-base-300 border border-base-400 border-opacity-75 rounded-lg px-3 py-3.5 cursor-default relative">
        {/* Shockwave effect on bookmark creation */}
        {showShockwave && (
          <div className="absolute inset-0 z-20 pointer-events-none overflow-hidden rounded-lg">
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-0 h-0 rounded-full bg-primary/40 animate-shockwave" />
          </div>
        )}
        {/* Background image with game cover */}
        {coverUrl && showGameBackground && (
          <div className="absolute inset-0 z-0 opacity-25">
            <div
              className="absolute inset-0 rounded-[7px]"
              style={{
                backgroundImage: `url(${coverUrl})`,
                backgroundSize: 'cover',
                backgroundPosition: 'center',
                backgroundRepeat: 'no-repeat',
              }}
            ></div>
          </div>
        )}

        {/* Recording Indicator */}
        <div className="flex items-center justify-between mb-1 relative z-20">
          <div className="flex items-center">
            <span
              className={`w-3 h-3 shrink-0 mb-0.5 rounded-full mr-1.5 ${preRecording ? 'bg-orange-500' : 'bg-red-500'}`}
            ></span>
            <span className="text-gray-200 text-sm font-medium">
              {preRecording ? preRecording.status : 'Recording'}
            </span>
            {!preRecording && (
              <div
                className={`tooltip tooltip-right ${captureTooltipColor} flex items-center ml-1.5 [&::before]:delay-200 [&::after]:delay-200`}
                data-tip={captureTooltip}
              >
                <div className="flex h-5 w-5 cursor-default items-center justify-center">
                  <MorphIcon
                    icon={CaptureIcon}
                    size={20}
                    spring="snappy"
                    className={`text-gray-300 transition-transform ${captureMode === 'game' ? '' : 'scale-90'}`}
                  />
                </div>
              </div>
            )}
            <AnimatePresence initial={false}>
              {showMonitorDropdown && (
                <motion.div
                  className="ml-1 flex w-5"
                  initial={{ opacity: 0, scale: 0.8 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.8 }}
                  transition={{ duration: 0.2, ease: 'easeOut' }}
                >
                  <DropdownSelect
                    items={monitorItems}
                    value={currentDisplay?.deviceId}
                    onChange={(val) => {
                      const display = state.displays.find((d) => d.deviceId === val);
                      if (display) updateSettings({ selectedDisplay: display });
                    }}
                    align="start"
                    buttonClassName="btn btn-ghost btn-xs flex border-none h-5 min-h-5 px-0 shadow-none"
                    menuClassName="dropdown-content menu menu-md bg-base-300 border border-base-400 rounded-box z-[20000] w-56 p-2 shadow flex-nowrap"
                    // Chevron-only trigger: the swap icon already shows the capture indicator.
                    buttonContent={null}
                    forceDirection={sameRatioDisplays.length === 2 ? 'down' : 'up'}
                  />
                </motion.div>
              )}
            </AnimatePresence>
          </div>
          {(canBlockGame || canTogglePreview) && (
            <div className="flex items-center opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity delay-200">
              <div className="dropdown dropdown-top" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  aria-label="Recording options"
                  className="cursor-pointer rounded-full p-0.5 hover:bg-white/10 active:bg-white/10 flex items-center justify-center"
                >
                  <Ellipsis className="h-5 w-5 text-gray-300" />
                </button>
                <ul
                  tabIndex={0}
                  className="dropdown-content menu bg-base-300 border border-base-400 rounded-box z-[9999] w-max min-w-52 p-2"
                >
                  {canTogglePreview && (
                    <li>
                      <Button
                        variant="menu"
                        onClick={() => {
                          (document.activeElement as HTMLElement).blur();
                          sendMessageToBackend('ToggleRecordingPreview');
                        }}
                      >
                        {previewEnabled ? <EyeOff size={20} /> : <Eye size={20} />}
                        <span>{previewEnabled ? 'Disable' : 'Enable'} Recording Preview</span>
                      </Button>
                    </li>
                  )}
                  {filePath && (
                    <li className="mt-1 border-t border-base-400 pt-1">
                      <Button
                        variant="menuDanger"
                        disabled={hasDraft}
                        title={
                          hasDraft
                            ? 'Save or remove the clip segments from this recording first.'
                            : undefined
                        }
                        onClick={() => {
                          (document.activeElement as HTMLElement).blur();
                          openModal(
                            <ConfirmationModal
                              title="Discard recording?"
                              description={`This will stop and permanently delete the current recording of ${gameName} and its bookmarks. Saved clips, replays and screenshots will be kept.`}
                              confirmText="Discard"
                              onConfirm={() => {
                                closeModal();
                                sendMessageToBackend('DiscardRecording', { filePath });
                              }}
                              onCancel={closeModal}
                            />,
                          );
                        }}
                      >
                        <Trash2 size={20} />
                        <span>Discard Recording</span>
                      </Button>
                    </li>
                  )}
                  {canBlockGame && (
                    <li>
                      <Button
                        variant="menuDanger"
                        onClick={() => {
                          (document.activeElement as HTMLElement).blur();
                          handleAddToBlocklist();
                        }}
                      >
                        <Ban size={20} />
                        <span>Add to Block List</span>
                      </Button>
                    </li>
                  )}
                </ul>
              </div>
            </div>
          )}
        </div>

        {preRecording && (
          <p className="relative z-10 mb-1 text-xs text-warning" role="status">
            No recording yet
          </p>
        )}
        {/* Recording Details */}
        <div className="flex items-center text-gray-400 text-sm relative z-10">
          <div className="flex items-center max-w-[105%]">
            <span ref={timerRef} className="tabular-nums">
              00:00
            </span>
            <p className="truncate ml-2">{preRecording ? preRecording.game : recording?.game}</p>
          </div>
        </div>

        {!preRecording && recording?.outputAudio && (
          <p
            className={`relative z-10 mt-1 text-xs ${['fallback', 'waiting', 'none'].includes(recording.outputAudio) ? 'text-warning' : 'text-gray-400'}`}
          >
            {
              {
                game: 'Game audio connected',
                desktop: 'Desktop audio selected',
                fallback: 'Desktop audio fallback active',
                waiting: 'Waiting for game audio',
                none: 'No output audio source',
              }[recording.outputAudio]
            }
          </p>
        )}

        {!preRecording &&
          (recording?.captureUnavailable ||
            recording?.captureBlack ||
            recording?.replayUnavailable) && (
            <div className="relative z-10 mt-1 text-xs text-warning" role="status">
              {recording.captureUnavailable ? (
                <p>Game video lost. Waiting for the game window.</p>
              ) : (
                recording.captureBlack && <p>Black video detected. Check the live preview.</p>
              )}
              {recording.replayUnavailable && <p>Session active. Replay unavailable.</p>}
            </div>
          )}

        {!preRecording && replayStatus && (
          <p role="status" className="relative z-10 mt-1 text-xs text-gray-300">
            {replayStatus}
          </p>
        )}

        {/* Live recording preview */}
        <AnimatePresence initial={false}>
          {previewEnabled && (
            <motion.div
              initial={{ opacity: 0, height: 0, marginTop: 0 }}
              animate={{
                opacity: 1,
                height: 'auto',
                marginTop: 8,
                transition: {
                  duration: 0.25,
                  height: { type: 'spring', stiffness: 300, damping: 30 },
                },
              }}
              exit={{ opacity: 0, height: 0, marginTop: 0, transition: { duration: 0.2 } }}
              className="relative z-10 w-full overflow-hidden"
            >
              <div className="aspect-video w-full overflow-hidden rounded bg-black">
                <img
                  ref={previewImgRef}
                  alt=""
                  className={`h-full w-full object-contain transition-opacity duration-200 ${hasPreviewFrame ? 'opacity-100' : 'opacity-0'}`}
                />
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
};

export default RecordingCard;
