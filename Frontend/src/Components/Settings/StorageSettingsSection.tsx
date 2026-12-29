import { useState, useEffect, useMemo, KeyboardEvent } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Bell, FolderInput, ListRestart, Square } from 'lucide-react';
import { Settings as SettingsType } from '../../Models/types';
import type { RecoveryPromptMessage } from '../../Models/WebSocketMessages';
import { sendMessageToBackend } from '../../Utils/MessageUtils';
import { clampInt } from '../../Utils/NumberUtils';
import { useModal } from '../../Context/ModalContext';
import TrashSettings from './TrashSettings';
import QuotaPreviewModal from './QuotaPreviewModal';
import ConfirmationModal from '../ConfirmationModal';
import Button from '../Button';
import MigrationFlow from '../MigrationFlow';
import { useAppState } from '../../Context/AppStateContext';
import { useContentMigration } from '../../Context/ContentMigrationContext';
import StorageUsageMeter, { StorageExclusions } from './StorageUsageMeter';
import { AutoDeleteClipsToggle, AutoDeleteField } from './AutoDeleteSettings';

const normalizePath = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '');

const limitActions = [
  {
    id: 'CleanUp',
    label: 'Clean up automatically',
    icon: ListRestart,
    detail: 'Permanently remove the oldest eligible recordings. This bypasses Trash.',
  },
  {
    id: 'Warn',
    label: 'Warn only',
    icon: Bell,
    detail: 'Notify me and keep recording past the limit. No quota deletions.',
  },
  {
    id: 'Stop',
    label: 'Stop recording',
    icon: Square,
    detail:
      'Finish the current file and block new recordings until space is available. No quota deletions.',
  },
] as const;

const TYPE_FOLDERS = ['Full Sessions', 'Replay Buffers', 'Clips', 'Highlights'];

// The recording-path root a file currently lives under (the part before its content-type folder).
const deriveSourceRoot = (filePath: string) => {
  const p = normalizePath(filePath);
  const lower = p.toLowerCase();
  for (const folder of TYPE_FOLDERS) {
    const idx = lower.lastIndexOf('/' + folder.toLowerCase() + '/');
    if (idx >= 0) return p.slice(0, idx);
  }
  const lastSlash = p.lastIndexOf('/');
  return lastSlash > 0 ? p.slice(0, lastSlash) : p;
};

function RecoverySettings() {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState('');
  useEffect(() => {
    const receive = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      if (method !== 'RecoveryPrompt') return;
      const { review, files, error } = content as RecoveryPromptMessage;
      if (!review) return;
      setChecking(false);
      setResult(error || (files.length ? '' : 'No interrupted recordings found.'));
    };
    window.addEventListener('websocket-message', receive);
    return () => window.removeEventListener('websocket-message', receive);
  }, []);

  useEffect(() => {
    if (!checking) return;
    const timeout = window.setTimeout(() => {
      setChecking(false);
      setResult('The recording folder is taking longer to check. You can try again.');
    }, 30000);
    return () => window.clearTimeout(timeout);
  }, [checking]);

  return (
    <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
      <div className="flex-1 min-w-48">
        <div className="font-semibold">Interrupted recordings</div>
        <p className="text-sm opacity-70 mt-0.5">
          Recover unfinished files, including those with reminders turned off.
        </p>
        {result && (
          <p role="status" className="text-sm mt-1">
            {result}
          </p>
        )}
      </div>
      <Button
        size="sm"
        variant="primary"
        disabled={checking}
        onClick={() => {
          setChecking(true);
          setResult('');
          sendMessageToBackend('ReviewInterruptedRecordings');
        }}
      >
        {checking ? 'Checking…' : 'Review recordings'}
      </Button>
    </div>
  );
}

interface StorageSettingsSectionProps {
  settings: SettingsType;
  updateSettings: (updates: Partial<SettingsType>) => void;
}

export default function StorageSettingsSection({
  settings,
  updateSettings,
}: StorageSettingsSectionProps) {
  const appState = useAppState();
  const { isMigrating } = useContentMigration();
  const [localStorageLimit, setLocalStorageLimit] = useState<string>(String(settings.storageLimit));
  const { openModal, closeModal } = useModal();
  const driveUsedGb = appState.recordingDriveUsedGb;
  const driveFreeGb = appState.recordingDriveFreeGb;

  useEffect(() => {
    setLocalStorageLimit(String(settings.storageLimit));
  }, [settings.storageLimit]);

  const [localContentFolder, setLocalContentFolder] = useState(settings.contentFolder);
  const [localCacheFolder, setLocalCacheFolder] = useState(settings.cacheFolder);

  useEffect(() => {
    setLocalContentFolder(settings.contentFolder);
  }, [settings.contentFolder]);

  useEffect(() => {
    setLocalCacheFolder(settings.cacheFolder);
  }, [settings.cacheFolder]);

  const blurOnEnter = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') e.currentTarget.blur();
  };

  useEffect(() => {
    sendMessageToBackend('RefreshStorageStats');
  }, []);

  // Content whose video file is stored outside the current recording path (left behind after
  // the recording path was changed). The migration button below offers to consolidate it.
  const outsideContent = useMemo(() => {
    const root = normalizePath((settings.contentFolder || '').trim());
    if (!root) return [];
    const rootPrefix = root.toLowerCase() + '/';
    return appState.content.filter((c) => {
      const filePath = normalizePath(c.filePath || '');
      if (!filePath) return false;
      return !filePath.toLowerCase().startsWith(rootPrefix);
    });
  }, [appState.content, settings.contentFolder]);

  const outsideCount = outsideContent.length;
  const outsideSizeGb = useMemo(
    () => outsideContent.reduce((sum, c) => sum + (c.fileSizeKb || 0), 0) / (1024 * 1024),
    [outsideContent],
  );
  const fromPaths = useMemo(
    () =>
      Array.from(new Set(outsideContent.map((c) => deriveSourceRoot(c.filePath || '')))).filter(
        Boolean,
      ),
    [outsideContent],
  );

  const handleBrowseClick = () => {
    sendMessageToBackend('SetVideoLocation');
  };

  const handleMigrateClick = () => {
    openModal(
      <ConfirmationModal
        title="Move videos to recording path"
        description={
          <MigrationFlow
            fromPaths={fromPaths}
            toPath={settings.contentFolder}
            count={outsideCount}
            sizeGb={outsideSizeGb}
          />
        }
        confirmText="Move Videos"
        cancelText="Cancel"
        onConfirm={() => {
          sendMessageToBackend('MigrateContent');
          closeModal();
        }}
        onCancel={closeModal}
      />,
      { size: 'xl' },
    );
  };

  const handleCacheBrowseClick = () => {
    sendMessageToBackend('SetCacheLocation');
  };

  // A limit below the current folder size makes the next cleanup delete older recordings
  const confirmLimit = (
    limitGb: number,
    onConfirm: () => void,
    onCancel?: () => void,
    exclusions?: Partial<StorageExclusions>,
    action = settings.storageLimitAction,
  ) => {
    // A cached usage figure cannot authorize a more restrictive cleanup policy.
    const raisingLimit =
      !settings.unlimitedStorage &&
      settings.storageLimitAction === 'CleanUp' &&
      !exclusions &&
      limitGb > settings.storageLimit;
    if (action !== 'CleanUp' || raisingLimit) {
      onConfirm();
      return;
    }

    openModal(
      <QuotaPreviewModal
        limitGb={limitGb}
        exclusions={{
          excludeReplayBufferFromStorageLimit: settings.excludeReplayBufferFromStorageLimit,
          excludeClipsFromStorageLimit: settings.excludeClipsFromStorageLimit,
          ...exclusions,
        }}
        onConfirm={() => {
          onConfirm();
          closeModal();
        }}
        onCancel={() => {
          onCancel?.();
          closeModal();
        }}
      />,
    );
  };

  const changeLimitAction = (storageLimitAction: SettingsType['storageLimitAction']) => {
    if (settings.storageLimitAction === storageLimitAction) return;
    confirmLimit(
      settings.storageLimit,
      () => updateSettings({ storageLimitAction }),
      undefined,
      undefined,
      storageLimitAction,
    );
  };

  const handleStorageLimitBlur = () => {
    const numericLimit = clampInt(localStorageLimit, 1, 2147483647, 1);
    setLocalStorageLimit(String(numericLimit));
    if (numericLimit === settings.storageLimit) return;

    confirmLimit(
      numericLimit,
      () => updateSettings({ storageLimit: numericLimit }),
      // Reset to the previous value
      () => setLocalStorageLimit(String(settings.storageLimit)),
    );
  };

  const handleUnlimitedChange = (unlimited: boolean) => {
    if (unlimited) {
      updateSettings({ unlimitedStorage: true });
    } else {
      confirmLimit(settings.storageLimit, () => updateSettings({ unlimitedStorage: false }));
    }
  };

  const handleExclusionChange = (key: keyof StorageExclusions, exclude: boolean) => {
    const updates = { [key]: exclude };
    if (exclude || settings.unlimitedStorage) {
      updateSettings(updates);
    } else {
      confirmLimit(settings.storageLimit, () => updateSettings(updates), undefined, updates);
    }
  };

  return (
    <div className="p-4 bg-base-300 rounded-lg shadow-md border border-base-400">
      <h2 className="text-xl font-semibold mb-4">Storage Settings</h2>
      <div className="grid gap-4 min-[980px]:grid-cols-2">
        {/* Recording Path */}
        <div className="form-control">
          <label className="label">
            <span className="label-text text-base-content">Recording Path</span>
          </label>
          <div className="flex space-x-2">
            <div className="join w-full">
              <input
                type="text"
                name="contentFolder"
                value={localContentFolder}
                onChange={(e) => setLocalContentFolder(e.target.value)}
                onBlur={() => {
                  if (localContentFolder !== settings.contentFolder) {
                    updateSettings({ contentFolder: localContentFolder });
                  }
                }}
                onKeyDown={blurOnEnter}
                placeholder="Enter or select folder path"
                className="input input-bordered flex-1 bg-base-200 join-item"
              />
              <button
                onClick={handleBrowseClick}
                className="btn btn-secondary bg-base-200 hover:bg-base-300 border-base-400 hover:border-base-400 font-semibold join-item"
              >
                Browse
              </button>
            </div>
          </div>
        </div>

        {/* Cache Folder Path */}
        <div className="form-control">
          <label className="label">
            <span className="label-text text-base-content">Cache Path</span>
          </label>
          <div className="flex space-x-2">
            <div className="join w-full">
              <input
                type="text"
                name="cacheFolder"
                value={localCacheFolder}
                onChange={(e) => setLocalCacheFolder(e.target.value)}
                onBlur={() => {
                  if (localCacheFolder !== settings.cacheFolder) {
                    updateSettings({ cacheFolder: localCacheFolder });
                  }
                }}
                onKeyDown={blurOnEnter}
                placeholder="Enter or select folder for metadata"
                className="input input-bordered flex-1 bg-base-200 join-item"
              />
              <button
                onClick={handleCacheBrowseClick}
                className="btn btn-secondary bg-base-200 hover:bg-base-300 border-base-400 hover:border-base-400 font-semibold join-item"
              >
                Browse
              </button>
            </div>
          </div>
        </div>

        {/* Storage Limit */}
        <div className="form-control">
          <label className="label block px-0">
            <span className="label-text text-base-content">Storage Limit</span>
          </label>

          <div className="join w-full">
            <div className="relative flex-1">
              <input
                type="number"
                name="storageLimit"
                aria-label="Storage limit in GiB"
                value={settings.unlimitedStorage ? '' : localStorageLimit}
                onChange={(e) => setLocalStorageLimit(e.target.value)}
                onBlur={handleStorageLimitBlur}
                disabled={settings.unlimitedStorage}
                placeholder={settings.unlimitedStorage ? 'No limit' : 'Set maximum storage in GiB'}
                min="1"
                className="input input-bordered join-item bg-base-200 w-full block pr-12 outline-none focus:border-base-400 disabled:bg-base-200 disabled:border-base-400 disabled:placeholder:opacity-100 disabled:placeholder:text-base-content/50"
              />
              {!settings.unlimitedStorage && (
                <span className="absolute inset-y-0 right-3 flex items-center text-sm opacity-60 pointer-events-none">
                  GiB
                </span>
              )}
            </div>
            {/* Positioned like the input, so its left border paints over the input's edge */}
            <label className="btn btn-secondary bg-base-200 hover:bg-base-300 border-base-400 hover:border-base-400 font-semibold join-item gap-2 relative">
              <input
                type="checkbox"
                name="unlimitedStorage"
                checked={settings.unlimitedStorage}
                onChange={(e) => handleUnlimitedChange(e.target.checked)}
                className="checkbox checkbox-primary checkbox-sm"
              />
              Unlimited
            </label>
          </div>
          <div className="mt-1 px-1 text-xs opacity-70 leading-snug">
            Recording always stops when the drive is nearly full. The age rule is independent.
          </div>
        </div>

        <AutoDeleteField
          settings={settings}
          content={appState.content}
          updateSettings={updateSettings}
        />
      </div>

      <fieldset className="mt-4" disabled={settings.unlimitedStorage}>
        <legend className="font-semibold mb-2">When the storage limit is reached</legend>
        {settings.unlimitedStorage && (
          <p className="text-sm mb-2 text-base-content/70">
            Turn off Unlimited to use these options.
          </p>
        )}
        <div
          className={`grid gap-2 min-[1100px]:grid-cols-3 ${settings.unlimitedStorage ? 'opacity-50' : ''}`}
        >
          {limitActions.map(({ id, label, icon: Icon, detail }) => {
            const checked = settings.storageLimitAction === id;
            return (
              <label
                key={id}
                className={`rounded-lg border p-3 flex items-start gap-2 ${settings.unlimitedStorage ? 'cursor-default' : 'cursor-pointer'} ${checked ? 'border-primary bg-primary/5' : 'border-base-400 bg-base-200 hover:border-base-content/30'}`}
              >
                <input
                  type="radio"
                  name="storageLimitAction"
                  value={id}
                  aria-label={label}
                  className="radio radio-primary radio-sm shrink-0 mt-0.5"
                  checked={checked}
                  onChange={() => changeLimitAction(id)}
                />
                <span className="flex flex-col gap-1">
                  <span className="font-medium flex items-center gap-1.5">
                    <Icon size={16} className={checked ? 'text-primary' : 'opacity-60'} />
                    {label}
                  </span>
                  <span className="text-sm text-base-content/70">{detail}</span>
                </span>
              </label>
            );
          })}
        </div>
        {!settings.unlimitedStorage && settings.storageLimitAction === 'CleanUp' && (
          <p className="mt-2 text-xs text-base-content/70">
            {settings.excludeReplayBufferFromStorageLimit
              ? 'Only older sessions'
              : 'Older sessions and replays'}{' '}
            can be removed at startup, after recording or if the drive runs low during capture.
            Imports and protected videos are kept. Right-click a gallery card to protect it.
          </p>
        )}
      </fieldset>
      <div className="mt-4">
        <StorageUsageMeter
          usage={appState.contentFolderUsage}
          contentFolder={settings.contentFolder}
          storageLimitGb={settings.storageLimit}
          unlimited={settings.unlimitedStorage}
          exclusions={settings}
          driveUsedGb={driveUsedGb}
          driveFreeGb={driveFreeGb}
        />
      </div>

      <div className="mt-4 flex flex-col gap-3">
        <label className="flex items-center gap-3 cursor-pointer p-3 bg-base-200 rounded-lg border border-base-400">
          <input
            type="checkbox"
            name="gameSubfolders"
            checked={settings.gameSubfolders}
            onChange={(e) => updateSettings({ gameSubfolders: e.target.checked })}
            className="checkbox checkbox-primary checkbox-sm"
          />
          <div>
            <div className="font-semibold">Save Recordings and Screenshots in Game Folders</div>
            <div className="text-sm opacity-70 mt-0.5">
              Changing this setting also moves existing recordings and captures. Imported
              screenshots stay in their Imported folder.
            </div>
          </div>
        </label>
        <label className="flex items-center gap-3 cursor-pointer p-3 bg-base-200 rounded-lg border border-base-400">
          <input
            type="checkbox"
            name="excludeReplayBufferFromStorageLimit"
            checked={settings.excludeReplayBufferFromStorageLimit}
            onChange={(e) =>
              handleExclusionChange('excludeReplayBufferFromStorageLimit', e.target.checked)
            }
            className="checkbox checkbox-primary checkbox-sm"
          />
          <div>
            <div className="font-semibold">Exclude Replay Buffer From Storage Limit</div>
            <div className="text-sm opacity-70 mt-0.5">
              Replay Buffers are kept when freeing up space. When on, their size is excluded from
              the limit.
            </div>
          </div>
        </label>
        <label className="flex items-center gap-3 cursor-pointer p-3 bg-base-200 rounded-lg border border-base-400">
          <input
            type="checkbox"
            name="excludeClipsFromStorageLimit"
            checked={settings.excludeClipsFromStorageLimit}
            onChange={(e) =>
              handleExclusionChange('excludeClipsFromStorageLimit', e.target.checked)
            }
            className="checkbox checkbox-primary checkbox-sm"
          />
          <div>
            <div className="font-semibold">Exclude Clips and Highlights From Storage Limit</div>
            <div className="text-sm opacity-70 mt-0.5">
              Clips and highlights are kept when freeing up space. When on, their size is excluded
              from the limit.
            </div>
          </div>
        </label>
        <AutoDeleteClipsToggle
          settings={settings}
          content={appState.content}
          updateSettings={updateSettings}
        />
        <label className="flex items-center gap-3 cursor-pointer p-3 bg-base-200 rounded-lg border border-base-400">
          <input
            type="checkbox"
            name="removeOriginalAfterCompression"
            checked={settings.removeOriginalAfterCompression}
            onChange={(e) => updateSettings({ removeOriginalAfterCompression: e.target.checked })}
            className="checkbox checkbox-primary checkbox-sm"
          />
          <div>
            <div className="font-semibold">Delete Original After Compression</div>
            <div className="text-sm opacity-70 mt-0.5">
              Removes the full-size video once its compressed copy is saved.
            </div>
          </div>
        </label>
      </div>

      <TrashSettings settings={settings} updateSettings={updateSettings} />
      <RecoverySettings key={settings.contentFolder} />

      {/* Migrate content stored outside the recording path */}
      <AnimatePresence initial={false}>
        {outsideCount > 0 && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{
              opacity: 1,
              height: 'fit-content',
              transition: {
                duration: 0.3,
                height: { type: 'spring', stiffness: 300, damping: 30 },
              },
            }}
            exit={{
              opacity: 0,
              height: 0,
              transition: {
                duration: 0.2,
              },
            }}
            style={{ overflow: 'hidden' }}
          >
            <div className="mt-4 flex flex-col gap-3 rounded-lg border border-base-400 bg-base-200 p-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="text-base-content font-medium">
                  {outsideCount} video{outsideCount === 1 ? '' : 's'} ({outsideSizeGb.toFixed(2)}{' '}
                  GB) stored outside your recording path
                </p>
                <p className="text-sm opacity-70">
                  Move them into your recording path to keep all your content in one place.
                </p>
              </div>
              <Button
                variant="primary"
                className="gap-2 shrink-0"
                onClick={handleMigrateClick}
                loading={isMigrating}
              >
                {!isMigrating && <FolderInput size={16} className="shrink-0" />}
                <span className="inline-block">
                  {isMigrating ? 'Moving...' : 'Move to Recording Path'}
                </span>
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
