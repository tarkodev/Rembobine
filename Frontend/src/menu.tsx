import { useSettings } from './Context/SettingsContext';
import { useAppState } from './Context/AppStateContext';
import GameIcon from './Components/GameIcon';
import RecordingCard from './Components/RecordingCard';
import CircularProgress from './Components/CircularProgress';
import { sendMessageToBackend } from './Utils/MessageUtils';
import { useUploads } from './Context/UploadContext';
import { useImports } from './Context/ImportContext';
import { useContentMigration } from './Context/ContentMigrationContext';
import { useClipping } from './Context/ClippingContext';
import { useUpdate } from './Context/UpdateContext';
import { useObsDownload } from './Context/ObsDownloadContext';
import { useAiHighlights } from './Context/AiHighlightsContext';
import UploadCard from './Components/UploadCard';
import ImportCard from './Components/ImportCard';
import ContentMigrationCard from './Components/ContentMigrationCard';
import ClippingCard from './Components/ClippingCard';
import UpdateCard from './Components/UpdateCard';
import UnavailableDeviceCard from './Components/UnavailableDeviceCard';
import StatusCardStack, { StatusCard } from './Components/StatusCardStack';
import {
  Clapperboard,
  OctagonX,
  Trash2,
  Settings,
  History,
  Crown,
  Camera,
  Monitor,
  Play,
  LucideIcon,
} from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';
import { useRef, useEffect, useLayoutEffect, useState, useMemo } from 'react';
import Button from './Components/Button';
import {
  MenuItemId,
  DEFAULT_MENU_ITEMS,
  getMenuItemLabel,
  menuItemHasContent,
} from './Models/types';

interface MenuProps {
  selectedMenu: string;
  onSelectMenu: (menu: string) => void;
}

const MENU_ICONS: Record<MenuItemId | 'Trash', LucideIcon> = {
  'Full Sessions': Play,
  'Replay Buffer': History,
  Clips: Clapperboard,
  Highlights: Crown,
  Screenshots: Camera,
  Settings: Settings,
  Trash: Trash2,
};

export default function Menu({ selectedMenu, onSelectMenu }: MenuProps) {
  const settings = useSettings();
  const appState = useAppState();
  const { hasLoadedObs, recording, preRecording, alwaysOnBufferActive, runningGame } = appState;
  const { updateInfo } = useUpdate();
  const { aiProgress } = useAiHighlights();
  const { obsDownloadProgress } = useObsDownload();
  const { migrations: contentMigrations } = useContentMigration();
  const { uploads } = useUploads();
  const { imports } = useImports();
  const { clippingProgress } = useClipping();
  const [buttonCooldown, setButtonCooldown] = useState(false);

  const buttonRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [indicatorPosition, setIndicatorPosition] = useState({ top: 12 });
  const [indicatorAnimated, setIndicatorAnimated] = useState(false);

  const visibleMenuItems = useMemo(() => {
    const items =
      settings.menuItems && settings.menuItems.length > 0 ? settings.menuItems : DEFAULT_MENU_ITEMS;
    // Force-show items that contain content so the user always has a way to reach their files.
    const visible = items.filter(
      (item) =>
        item.id === 'Settings' ||
        item.visible ||
        menuItemHasContent(item.id, appState.content, appState.screenshots),
    );
    return settings.manualDeleteMode === 'Rembobine' || selectedMenu === 'Trash'
      ? [...visible, { id: 'Trash' as const }]
      : visible;
  }, [
    settings.menuItems,
    settings.manualDeleteMode,
    selectedMenu,
    appState.content,
    appState.screenshots,
  ]);

  const computeIndicatorPosition = () => {
    if (!visibleMenuItems.some((item) => item.id === selectedMenu)) return;
    const rowEl = buttonRefs.current[selectedMenu];
    if (!rowEl) return;
    const buttonEl = rowEl.firstElementChild as HTMLElement | null;
    const buttonHeight = buttonEl?.offsetHeight || 48;
    const indicatorTop = rowEl.offsetTop + buttonHeight / 2 - 20;
    setIndicatorPosition({ top: indicatorTop });
  };

  useLayoutEffect(() => {
    // Skip while the active row is mid-exit (App.tsx will redirect selectedMenu to a
    // fallback on the next tick). Otherwise we'd read a stale layout for one frame.
    computeIndicatorPosition();
    // After the row enter/exit animation finishes (200ms), recompute. Showing a row
    // grows its height over the animation window so rows below settle into their final
    // offsetTop only at the end — this second pass corrects the indicator to match.
    const timeoutId = setTimeout(computeIndicatorPosition, 220);
    return () => clearTimeout(timeoutId);
  }, [selectedMenu, visibleMenuItems]);

  // Enable the slide transition only after the first paint, so the initial render
  // snaps the indicator to the correct row without animating from the default top.
  useEffect(() => {
    setIndicatorAnimated(true);
  }, []);

  const aiProgressValues = Object.values(aiProgress);
  const hasActiveAiHighlights = aiProgressValues.length > 0;
  const averageAiProgress = hasActiveAiHighlights
    ? Math.round(aiProgressValues.reduce((sum, p) => sum + p.progress, 0) / aiProgressValues.length)
    : 0;

  const hasUnavailableDevices = () => {
    const unavailableInput = settings.inputDevices.some(
      (deviceSetting: { id: string }) =>
        deviceSetting.id !== 'default' &&
        !appState.inputDevices.some((d) => d.id === deviceSetting.id),
    );
    const unavailableOutput = settings.outputDevices.some(
      (deviceSetting: { id: string }) =>
        deviceSetting.id !== 'default' &&
        !appState.outputDevices.some((d) => d.id === deviceSetting.id),
    );
    return unavailableInput || unavailableOutput;
  };

  const statusCards: StatusCard[] = [
    ...(updateInfo ? [{ key: 'update', node: <UpdateCard /> }] : []),
    ...Object.values(uploads).map((file) => ({
      key: `upload:${file.uploadId}`,
      node: <UploadCard upload={file} />,
    })),
    ...Object.values(imports).map((importItem) => ({
      key: `import:${importItem.id}`,
      node: <ImportCard importItem={importItem} />,
    })),
    ...Object.values(contentMigrations).map((migration) => ({
      key: `migration:${migration.id}`,
      node: <ContentMigrationCard migration={migration} />,
    })),
    ...(hasUnavailableDevices()
      ? [{ key: 'unavailable-devices', node: <UnavailableDeviceCard /> }]
      : []),
    ...(preRecording || (recording && recording.endTime == null)
      ? [
          {
            key: 'recording',
            node: <RecordingCard recording={recording} preRecording={preRecording} />,
            pinned: true,
          },
        ]
      : []),
    ...Object.values(clippingProgress).map((clipping) => ({
      key: `clip:${clipping.id}`,
      node: <ClippingCard clipping={clipping} />,
    })),
  ];

  // Floats above the button without taking space, so it hides while a card sits flush on the button
  const showAlwaysOnBuffer =
    alwaysOnBufferActive &&
    !recording &&
    !preRecording &&
    !updateInfo &&
    Object.keys(uploads).length === 0 &&
    Object.keys(imports).length === 0 &&
    Object.keys(contentMigrations).length === 0 &&
    Object.keys(clippingProgress).length === 0;

  return (
    <div className="bg-base-300 w-56 h-screen flex flex-col border-r border-base-400">
      {/* Menu Items */}
      <div className="flex flex-col px-4 text-left py-2 relative mt-2">
        {/* Selection indicator rectangle */}
        <div
          className={`absolute w-1.5 bg-primary rounded-r ${
            indicatorAnimated ? 'transition-all duration-200 ease-in-out' : ''
          }`}
          style={{
            left: 0,
            top: `${indicatorPosition.top}px`,
            height: '40px',
          }}
        />
        <AnimatePresence initial={false} mode="popLayout">
          {visibleMenuItems.map(({ id }) => {
            const Icon = MENU_ICONS[id];
            const isActive = selectedMenu === id;

            const buttonNode =
              id === 'Highlights' ? (
                <Button
                  variant="nav"
                  className={`justify-between ${isActive ? 'text-primary' : ''}`}
                  aria-current={isActive ? 'page' : undefined}
                  onMouseDown={(event) => {
                    if (event.button === 0) onSelectMenu(id);
                  }}
                  onClick={(event) => {
                    if (event.detail === 0) onSelectMenu(id);
                  }}
                >
                  <span className="flex items-center gap-2">
                    <Icon className="w-5 h-5" />
                    {id}
                  </span>
                  <div className="ml-auto flex items-center">
                    <AnimatePresence>
                      {hasActiveAiHighlights && !isActive && (
                        <motion.div
                          className="flex items-center justify-center"
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          exit={{ opacity: 0 }}
                          transition={{ duration: 0.2 }}
                        >
                          <CircularProgress
                            progress={averageAiProgress}
                            size={24}
                            strokeWidth={2}
                          />
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                </Button>
              ) : (
                <Button
                  variant="nav"
                  className={isActive ? 'text-primary' : ''}
                  aria-current={isActive ? 'page' : undefined}
                  onMouseDown={(event) => {
                    if (event.button === 0) onSelectMenu(id);
                  }}
                  onClick={(event) => {
                    if (event.detail === 0) onSelectMenu(id);
                  }}
                >
                  <Icon className="w-5 h-5" />
                  {id === 'Trash' ? id : getMenuItemLabel(id)}
                </Button>
              );

            return (
              <motion.div
                key={id}
                ref={(el) => {
                  buttonRefs.current[id] = el;
                }}
                layout
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.2, ease: 'easeInOut' }}
                className="overflow-hidden pb-2 last:pb-0"
              >
                {buttonNode}
              </motion.div>
            );
          })}
        </AnimatePresence>
      </div>

      {/* Status Cards */}
      <StatusCardStack cards={statusCards} />

      {/* OBS Loading Section */}
      {!hasLoadedObs && obsDownloadProgress !== null && obsDownloadProgress < 100 && (
        <div className="mb-4 flex flex-col items-center px-4">
          <p className="text-center text-sm text-gray-300 mb-2">Downloading OBS</p>
          <div className="w-full bg-base-200 rounded-full h-1.5">
            <div
              className="h-1.5 rounded-full bg-primary transition-all duration-300"
              style={{ width: `${obsDownloadProgress}%` }}
            ></div>
          </div>
          <p className="text-gray-500 text-xs mt-1">{obsDownloadProgress}%</p>
        </div>
      )}

      {/* Start and Stop Buttons */}
      <div className="relative mb-4 px-4">
        <AnimatePresence>
          {showAlwaysOnBuffer && (
            <motion.div
              key="always-on-buffer"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.2 }}
              className="pointer-events-none absolute inset-x-0 bottom-full mb-2 flex items-center justify-center gap-1.5 text-xs leading-none text-gray-400"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
              Replay Buffer
            </motion.div>
          )}
        </AnimatePresence>
        <div className="flex flex-col items-center gap-2 z-50">
          {runningGame && !recording && !preRecording && !appState.isFinishingRecording && (
            <>
              {(runningGame.paused || runningGame.waitingForWindow) && (
                <p className="text-center text-xs text-warning" role="status">
                  <span className="block truncate max-w-48">{runningGame.name}</span>
                  {runningGame.paused ? 'Auto-recording paused' : 'No game window found'}
                </p>
              )}
              <Button
                variant="primary"
                className="w-full h-12"
                title={runningGame.name}
                disabled={!hasLoadedObs || buttonCooldown}
                onClick={() => {
                  setButtonCooldown(true);
                  setTimeout(() => setButtonCooldown(false), 1000);
                  sendMessageToBackend('StartRunningGame', { Pid: runningGame.pid });
                }}
              >
                <GameIcon
                  key={runningGame.pid}
                  name={runningGame.name}
                  iconId={runningGame.icon}
                  customIcon={runningGame.customIcon}
                  size={20}
                />
                {runningGame.paused
                  ? 'Resume Game'
                  : runningGame.waitingForWindow
                    ? 'Retry Game'
                    : 'Display Game'}
              </Button>
            </>
          )}
          <Button
            variant="primary"
            className="w-full h-12"
            disabled={
              buttonCooldown || (appState.recording && recording && recording.endTime !== null)
            }
            onClick={() => {
              if (!appState.hasLoadedObs) return;
              setButtonCooldown(true);
              setTimeout(() => setButtonCooldown(false), 1000);
              sendMessageToBackend(
                appState.recording || appState.preRecording ? 'StopRecording' : 'StartRecording',
              );
            }}
          >
            {appState.recording || appState.preRecording ? (
              <>
                <OctagonX className="w-4 h-4" />
                {appState.preRecording ? 'Cancel' : 'Stop'}
              </>
            ) : (
              <>
                <Monitor className="w-4 h-4" />
                Record Display
              </>
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}
