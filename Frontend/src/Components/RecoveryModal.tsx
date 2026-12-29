import { useState, useMemo, useRef, useEffect } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { RecoveryFileData } from '../Models/WebSocketMessages';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import { useAppState } from '../Context/AppStateContext';
import Button from './Button';
import ConfirmationModal from './ConfirmationModal';

interface RecoveryModalProps {
  files: RecoveryFileData[];
  onClose: () => void;
}

export default function RecoveryModal({ files, onClose }: RecoveryModalProps) {
  const [working, setWorking] = useState<string | null>(
    () => files.find((f) => f.working)?.recoveryId ?? null,
  );
  const [failure, setFailure] = useState('');
  const [triedRecovery, setTriedRecovery] = useState(false);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [remainingFiles, setRemainingFiles] = useState(files);
  const [gameOverrides, setGameOverrides] = useState<Record<string, string>>({});
  const [inputValue, setInputValue] = useState('');
  const [showDropdown, setShowDropdown] = useState(false);
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const appState = useAppState();

  const currentFile = remainingFiles[currentIndex];
  const totalCount = remainingFiles.length;

  useEffect(() => {
    setFailure('');
    setTriedRecovery(false);
  }, [currentFile.recoveryId]);

  const getCurrentGame = (file: RecoveryFileData) => {
    return gameOverrides[file.recoveryId] || file.detectedGame || '';
  };

  const allGames = useMemo(() => {
    return appState.gameList.map((game) => game.name).sort();
  }, [appState.gameList]);

  const filteredGames = useMemo(() => {
    const query = inputValue.trim().toLowerCase();

    // Show first 10 games if no search query or query is too short
    if (!query || query.length < 2) return allGames.slice(0, 10);

    // First try startsWith
    const startsWithMatches = allGames.filter((game) => game.toLowerCase().startsWith(query));

    // If fewer than 3 results, add includes matches (excluding duplicates)
    if (startsWithMatches.length < 3) {
      const includesMatches = allGames.filter((game) => {
        const gameLower = game.toLowerCase();
        return gameLower.includes(query) && !gameLower.startsWith(query);
      });
      return [...startsWithMatches, ...includesMatches];
    }

    return startsWithMatches;
  }, [inputValue, allGames]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setShowDropdown(false);
        setInputValue('');
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleGameSelect = (game: string) => {
    const newOverrides = { ...gameOverrides, [currentFile.recoveryId]: game };

    if (currentFile.detectedGame) {
      remainingFiles.forEach((file) => {
        if (
          file.detectedGame === currentFile.detectedGame &&
          file.recoveryId !== currentFile.recoveryId
        ) {
          newOverrides[file.recoveryId] = game;
        }
      });
    }

    setGameOverrides(newOverrides);
    setInputValue('');
    setShowDropdown(false);
  };

  const openInExplorer = () => {
    sendMessageToBackend('OpenFileLocation', { FilePath: currentFile.filePath });
  };

  const handleAction = (action: 'recover' | 'delete' | 'skip' | 'ignore' | 'remind') => {
    if (working) return;
    setFailure('');
    setTriedRecovery(action === 'recover');
    setWorking(currentFile.recoveryId);
    const selectedGame = getCurrentGame(currentFile);

    sendMessageToBackend('RecoveryConfirm', {
      recoveryId: currentFile.recoveryId,
      action,
      gameOverride: selectedGame || undefined,
    });
  };

  useEffect(() => {
    const receive = (event: Event) => {
      const { method, content } = (event as CustomEvent).detail;
      if (method === 'RecoveryPrompt') {
        const next: RecoveryFileData[] = content.files;
        if (!next.length) {
          onClose();
          return;
        }
        setWorking(next.find((file) => file.working)?.recoveryId ?? null);
        setRemainingFiles(next);
        setCurrentIndex((index) => Math.min(index, next.length - 1));
        setIsConfirmingDelete(false);
        return;
      }
      if (
        method !== 'RecoveryResult' ||
        !remainingFiles.some((f) => f.recoveryId === content.recoveryId)
      )
        return;
      setWorking(null);
      if (!content.success) {
        setFailure(content.error || 'Recovery failed. The original was kept.');
        return;
      }
      const next = remainingFiles.filter((f) => f.recoveryId !== content.recoveryId);
      if (!next.length) {
        onClose();
        return;
      }
      setRemainingFiles(next);
      setCurrentIndex((index) => Math.min(index, next.length - 1));
      setInputValue('');
      setShowDropdown(false);
    };
    window.addEventListener('websocket-message', receive);
    return () => window.removeEventListener('websocket-message', receive);
  }, [remainingFiles, onClose]);

  const goToPrevious = () => {
    if (currentIndex > 0) {
      setCurrentIndex(currentIndex - 1);
    }
  };

  const goToNext = () => {
    if (currentIndex < totalCount - 1) {
      setCurrentIndex(currentIndex + 1);
    }
  };

  if (isConfirmingDelete) {
    return (
      <ConfirmationModal
        title="Permanently delete the interrupted original?"
        description={
          <>
            Are you sure you want to permanently delete <strong>{currentFile.fileName}</strong>?
            <br />
            <span className="text-sm text-gray-400">This action cannot be undone.</span>
          </>
        }
        confirmText="Delete"
        onConfirm={() => {
          setIsConfirmingDelete(false);
          handleAction('delete');
        }}
        onCancel={() => setIsConfirmingDelete(false)}
      />
    );
  }

  return (
    <>
      <div className="modal-header pb-4 border-b border-gray-700 [@media(max-height:600px)]:pb-1">
        <div className="flex flex-wrap gap-2 items-center justify-between w-full pr-8">
          <h2 className="font-bold text-2xl mb-0 text-warning">Interrupted recording</h2>
          {totalCount > 1 && (
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={goToPrevious}
                aria-label="Previous recording"
                disabled={!!working || currentIndex === 0}
              >
                <ChevronLeft size={20} />
              </Button>
              <span className="text-gray-400 text-sm">
                {currentIndex + 1} of {totalCount}
              </span>
              <Button
                variant="ghost"
                size="sm"
                onClick={goToNext}
                aria-label="Next recording"
                disabled={!!working || currentIndex === totalCount - 1}
              >
                <ChevronRight size={20} />
              </Button>
            </div>
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          icon
          className="absolute right-4 top-4 z-10"
          aria-label="Close recovery"
          onClick={onClose}
        >
          ✕
        </Button>
      </div>

      <div className="modal-body py-2 mt-4 [@media(max-height:600px)]:py-0 [@media(max-height:600px)]:mt-2">
        <div className="text-gray-300 text-lg mb-4 [@media(max-height:600px)]:mb-2">
          <div className="font-semibold break-all">{currentFile.fileName}</div>
          <div className="text-sm text-gray-400 mt-1">
            Rembobine can save the playable part as a separate copy and verify its video and audio.
            The original stays in this folder.
          </div>
          {currentFile.camera && (
            <p className="text-sm mt-2 break-all">
              Webcam · {currentFile.camera.name}
              <span className="block text-gray-400">
                {currentFile.camera.paired
                  ? 'A separate webcam copy will be linked if verified. Both originals are kept.'
                  : 'Timing is unconfirmed. Keep the original webcam file separately.'}
              </span>
            </p>
          )}
          {failure && (
            <div role="alert" className="mt-2 text-sm text-error">
              {failure}
            </div>
          )}
        </div>

        <div className="bg-base-200 rounded-lg p-4 space-y-2 [@media(max-height:600px)]:p-2 [@media(max-height:600px)]:space-y-1">
          <div className="flex justify-between items-center">
            <span className="text-gray-400">Type</span>
            <span className="text-gray-200 font-medium">{currentFile.typeLabel}</span>
          </div>
          <div className="flex justify-between items-center">
            <span className="text-gray-400">Size</span>
            <span className="text-gray-200 font-medium">{currentFile.fileSize}</span>
          </div>
          <div className="flex justify-between items-center">
            <span className="text-gray-400">Game</span>
            <div className="relative" ref={dropdownRef}>
              <input
                type="text"
                className="input input-sm bg-base-300 border-base-400 text-gray-200 font-medium w-[200px]"
                placeholder={getCurrentGame(currentFile) || 'Search games...'}
                value={inputValue}
                onChange={(e) => {
                  setInputValue(e.target.value);
                  setShowDropdown(true);
                }}
                onFocus={() => {
                  setShowDropdown(true);
                }}
              />
              {showDropdown && filteredGames.length > 0 && inputValue.trim().length >= 2 && (
                <div className="absolute z-50 w-full mt-1 bg-base-200 border border-base-400 rounded-lg shadow-lg max-h-[7.5rem] overflow-y-auto">
                  {filteredGames.map((game) => {
                    const isSelected = game === getCurrentGame(currentFile);
                    return (
                      <div
                        key={game}
                        className={`p-2 hover:bg-base-300 cursor-pointer border-b border-base-300 last:border-b-0 text-sm truncate ${isSelected ? 'bg-accent/20 text-accent font-medium' : ''}`}
                        onClick={() => handleGameSelect(game)}
                        title={game}
                      >
                        {game}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
          <div className="flex justify-between items-center">
            <span className="text-gray-400">Location</span>
            <button
              onClick={openInExplorer}
              className="text-blue-400 hover:text-blue-300 underline text-sm"
            >
              Open in File Explorer
            </button>
          </div>
        </div>
        {currentFile.canIgnore && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 [@media(max-height:600px)]:mt-2">
            <p className="flex-1 min-w-48 text-sm text-gray-400">
              {currentFile.ignored
                ? 'Reminders are off for this file. You can still recover it here.'
                : 'Keep this file without reminders. Find it again in Settings → Storage.'}
            </p>
            <Button
              variant="ghost"
              size="sm"
              className="underline underline-offset-4"
              disabled={!!working}
              onClick={() => handleAction(currentFile.ignored ? 'remind' : 'ignore')}
            >
              {currentFile.ignored ? 'Turn reminders on' : 'Don’t ask again'}
            </Button>
          </div>
        )}
      </div>

      <div className="modal-action mt-4 flex flex-wrap justify-end gap-3 [@media(max-height:600px)]:mt-1">
        <Button variant="success" disabled={!!working} onClick={() => handleAction('recover')}>
          {working ? 'Working…' : failure && triedRecovery ? 'Retry recovery' : 'Recover a copy'}
        </Button>
        {!currentFile.tracked && (
          <Button variant="danger" disabled={!!working} onClick={() => setIsConfirmingDelete(true)}>
            Delete original
          </Button>
        )}
        <Button variant="primary" disabled={!!working} onClick={() => handleAction('skip')}>
          {currentFile.ignored ? 'Close' : 'Not now'}
        </Button>
      </div>
    </>
  );
}
