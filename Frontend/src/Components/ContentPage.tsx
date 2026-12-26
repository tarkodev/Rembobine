import { useGallerySelection } from '../Hooks/useGallerySelection';
import { GallerySelectionBar } from './GallerySelection';
import { useAppState } from '../Context/AppStateContext';
import ContentCard from './ContentCard';
import { useSelectedVideo } from '../Context/SelectedVideoContext';
import type { PendingClip } from '../Context/ClippingContext';
import type { Content, ContentType } from '../Models/types';
import { useScroll } from '../Context/ScrollContext';
import { useLayoutEffect, useRef, useState, useMemo, useEffect, useCallback } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Merge } from 'lucide-react';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import { timeStringToSeconds } from '../Utils/NumberUtils';
import ContentFilters, { ALL_GAMES, matchesGameFilter, SortOption } from './ContentFilters';
import { useSettings } from '../Context/SettingsContext';
import { useModal } from '../Context/ModalContext';
import { useImports } from '../Context/ImportContext';
import Button from './Button';
import LibraryFolderActions from './LibraryFolderActions';
import MergeModal from './MergeModal';
import EmptyLibraryState from './EmptyLibraryState';
import { useDeleteConfirmation } from '../Hooks/useDeleteConfirmation';
import { useLibraryGames } from '../Hooks/useLibraryGames';

// Escape a filename for use inside a CSS attribute-selector string. Windows
// filenames can't contain " or \, but escape defensively all the same.
const escapeAttrValue = (value: string) => value.replace(/["\\]/g, '\\$&');

interface ContentPageProps {
  contentType: ContentType;
  sectionId: string;
  title: string;
  Icon: LucideIcon;
  pendingClips?: PendingClip[];
  completedClipKeys?: Record<string, string>;
  progressItems?: Record<string, any>; // For AI highlights or clipping progress
  isProgressVisible?: boolean;
  progressCardElement?: React.ReactNode; // Direct element instead of component
}

export default function ContentPage({
  contentType,
  sectionId,
  title,
  Icon,
  pendingClips,
  completedClipKeys,
  progressItems = {},
  isProgressVisible = false,
  progressCardElement,
}: ContentPageProps) {
  const state = useAppState();
  const { setSelectedVideo } = useSelectedVideo();
  const { scrollPositions, setScrollPosition } = useScroll();
  const { isModalOpen, openModal, closeModal } = useModal();
  const confirmDelete = useDeleteConfirmation();
  const { imports } = useImports();
  const containerRef = useRef<HTMLDivElement>(null);
  const isSettingScroll = useRef(false);

  // When a single-file import finishes, scroll the freshly imported card into
  // view. The completed import message doesn't carry the stored filename, so we
  // snapshot the current items and diff once the reloaded content arrives.
  const handledImportIdsRef = useRef<Set<string>>(new Set());
  const importSnapshotRef = useRef<Set<string> | null>(null);

  const [selectedItems, setSelectedItems] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState(false);
  const [failedDeletes, setFailedDeletes] = useState<string[]>([]);
  const deleteBatch = useRef<Set<string> | null>(null);
  const [highlightedContentId, setHighlightedContentId] = useState<string | null>(null);
  const highlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const contentItems = useMemo(
    () => state.content.filter((video) => video.type === contentType),
    [state.content, contentType],
  );
  const { showImportInClipsAndHighlights } = useSettings();
  const showImport =
    sectionId === 'sessions' ||
    sectionId === 'replayBuffer' ||
    (showImportInClipsAndHighlights && (sectionId === 'clips' || sectionId === 'highlights'));
  const [selectedGame, setSelectedGame] = useState<string>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(`${sectionId}-filters`) ?? 'null');
      // Older versions stored a multi-select array
      if (Array.isArray(saved)) return saved.length === 1 ? saved[0] : ALL_GAMES;
      return typeof saved === 'string' ? saved : ALL_GAMES;
    } catch {
      return ALL_GAMES;
    }
  });

  const [sortOption, setSortOption] = useState<SortOption>(() => {
    try {
      const saved = localStorage.getItem(`${sectionId}-sort`);
      return saved ? JSON.parse(saved) : 'newest';
    } catch {
      return 'newest';
    }
  });

  const pendingContentIds = new Set(pendingClips?.map((clip) => clip.contentId));
  const gameItems = pendingClips?.length
    ? [
        ...contentItems.filter((item) => !pendingContentIds.has(item.id)),
        ...pendingClips.map(({ segment }) => ({
          game: segment.game ?? null,
          igdbId: segment.igdbId,
          isImported: false,
        })),
      ]
    : contentItems;
  const { gameOptions, gamesByName } = useLibraryGames(gameItems);

  useEffect(() => {
    if (selectedGame !== ALL_GAMES && !gameOptions.some((g) => g.key === selectedGame)) {
      setSelectedGame(ALL_GAMES);
    }
  }, [gameOptions, selectedGame]);

  const filteredItems = useMemo(() => {
    const filtered = contentItems.filter((item) => matchesGameFilter(item, selectedGame));

    const byOption = (a: (typeof filtered)[number], b: (typeof filtered)[number]) => {
      switch (sortOption) {
        case 'newest':
          return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        case 'oldest':
          return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
        case 'size':
          return (b.fileSizeKb ?? 0) - (a.fileSizeKb ?? 0);
        case 'duration':
          return timeStringToSeconds(b.duration) - timeStringToSeconds(a.duration);
        case 'game': {
          const byGame = a.game.localeCompare(b.game);
          return byGame !== 0
            ? byGame
            : new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        }
        default:
          return 0;
      }
    };

    // A compressed copy shares its original's date, so ties put the compressed copy first
    filtered.sort((a, b) => byOption(a, b) || Number(b.compressed) - Number(a.compressed));

    return filtered;
  }, [contentItems, selectedGame, sortOption]);

  const handleGameFilterChange = (game: string) => {
    setSelectedGame(game);
    setSelectedItems(new Set());
  };

  const handleSortChange = (option: SortOption) => {
    setSortOption(option);
    localStorage.setItem(`${sectionId}-sort`, JSON.stringify(option));
  };

  const visibleIds = useMemo(
    () =>
      filteredItems
        .filter((item) => !pendingClips?.some((clip) => clip.contentId === item.id))
        .map((item) => item.id),
    [filteredItems, pendingClips],
  );

  const handleDeleteSelected = useCallback(() => {
    if (selectedItems.size === 0 || deleteBatch.current) return;

    const ids = Array.from(selectedItems);

    const count = ids.length;
    confirmDelete({
      title: `Delete ${count} ${count === 1 ? 'item' : 'items'}?`,
      description: `Are you sure you want to permanently delete the selected ${count === 1 ? 'item' : `${count} items`}?\n\nThis action cannot be undone.`,
      onConfirm: () => {
        deleteBatch.current = new Set(ids);
        setDeleting(true);
        sendMessageToBackend('DeleteMultipleContent', { Ids: ids });
      },
    });
  }, [selectedItems, confirmDelete]);

  // Whether a selection can be merged without re-encoding, keyed by its sorted ids
  const [mergeChecks, setMergeChecks] = useState<Record<string, boolean>>({});
  const requestedMergeChecks = useRef(new Set<string>());
  const selectionKey = useMemo(() => [...selectedItems].sort().join(','), [selectedItems]);
  const mergeIsFast: boolean | undefined = mergeChecks[selectionKey];

  useEffect(() => {
    if (selectedItems.size < 2 || requestedMergeChecks.current.has(selectionKey)) return;
    const timer = setTimeout(() => {
      requestedMergeChecks.current.add(selectionKey);
      sendMessageToBackend('CheckMerge', { Ids: selectionKey.split(',') });
    }, 200);
    return () => clearTimeout(timer);
  }, [selectionKey, selectedItems.size]);

  useEffect(() => {
    const handleMergeCheck = (event: CustomEvent<{ method: string; content: any }>) => {
      if (event.detail.method === 'DeleteMultipleContentResult' && deleteBatch.current) {
        const { deleted, failed } = event.detail.content as { deleted: string[]; failed: string[] };
        if (![...deleted, ...failed].some((id) => deleteBatch.current?.has(id))) return;
        deleteBatch.current = null;
        setDeleting(false);
        setFailedDeletes(failed);
        setSelectedItems((current) => new Set([...current].filter((id) => !deleted.includes(id))));
        return;
      }
      if (event.detail.method !== 'MergeCheck') return;
      const { ids, fast } = event.detail.content as { ids: string[]; fast: boolean };
      setMergeChecks((prev) => ({ ...prev, [[...ids].sort().join(',')]: fast }));
    };
    // A reconnect sends a fresh library. Don't leave Delete disabled if the reply was lost.
    const reconnected = (event: Event) => {
      if ((event as CustomEvent).detail.method !== 'AppVersion') return;
      deleteBatch.current = null;
      setDeleting(false);
    };
    window.addEventListener('websocket-message', reconnected);
    window.addEventListener('websocket-message', handleMergeCheck as EventListener);
    return () => {
      window.removeEventListener('websocket-message', reconnected);
      window.removeEventListener('websocket-message', handleMergeCheck as EventListener);
    };
  }, []);

  // Re-encoding hours of video takes far too long, so sessions only merge when they can be copied
  const isSessionPage = contentType === 'Session';
  const isMergeDisabled = selectedItems.size < 2 || (isSessionPage && mergeIsFast !== true);
  const mergeHint =
    selectedItems.size < 2
      ? 'Select at least two to merge'
      : mergeIsFast !== false
        ? undefined
        : isSessionPage
          ? 'These were recorded with different video or audio settings. Merging them would mean re-encoding, which takes too long for full sessions.'
          : 'These were recorded with different video settings, so they get re-encoded with your clip settings.';

  const handleMergeSelected = () => {
    const items = contentItems
      .filter((item) => selectedItems.has(item.id))
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    if (items.length < 2) return;

    openModal(
      <MergeModal
        items={items}
        slow={mergeIsFast === false}
        onMerge={(ids) => {
          sendMessageToBackend('MergeContent', { Ids: ids });
          setSelectedItems(new Set());
          closeModal();
        }}
        onClose={closeModal}
      />,
      { size: 'lg' },
    );
  };

  // Detect a single-file import completing and remember the items that existed
  // just before its reloaded content arrives.
  useEffect(() => {
    for (const importItem of Object.values(imports)) {
      if (
        importItem.status === 'done' &&
        importItem.totalFiles === 1 &&
        !handledImportIdsRef.current.has(importItem.id)
      ) {
        handledImportIdsRef.current.add(importItem.id);
        importSnapshotRef.current = new Set(contentItems.map((item) => item.id));
      }
    }
  }, [imports, contentItems]);

  // Once the reloaded content includes the newly imported item, scroll to it.
  useEffect(() => {
    const snapshot = importSnapshotRef.current;
    if (!snapshot) return;

    const newItem = contentItems.find((item) => item.isImported && !snapshot.has(item.id));
    if (!newItem) return; // Reloaded content hasn't arrived yet

    importSnapshotRef.current = null;

    // Pulse the card border twice to draw the eye to it (0.7s delay + 2x0.9s = 2.5s).
    setHighlightedContentId(newItem.id);
    if (highlightTimeoutRef.current) clearTimeout(highlightTimeoutRef.current);
    highlightTimeoutRef.current = setTimeout(() => setHighlightedContentId(null), 2600);

    requestAnimationFrame(() => {
      containerRef.current
        ?.querySelector(`[data-content-id="${escapeAttrValue(newItem.id)}"]`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }, [contentItems]);

  useEffect(() => {
    return () => {
      if (highlightTimeoutRef.current) clearTimeout(highlightTimeoutRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    const position =
      sectionId === 'clips'
        ? scrollPositions.clips
        : sectionId === 'highlights'
          ? scrollPositions.highlights
          : sectionId === 'replayBuffer'
            ? scrollPositions.replayBuffer
            : sectionId === 'sessions'
              ? scrollPositions.sessions
              : 0;

    if (containerRef.current && position > 0) {
      isSettingScroll.current = true;
      containerRef.current.scrollTop = position;
      setTimeout(() => {
        isSettingScroll.current = false;
      }, 100);
    }
  }, []); // Only run on mount

  const scrollTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleScroll = () => {
    if (containerRef.current && !isSettingScroll.current) {
      if (scrollTimeout.current) {
        clearTimeout(scrollTimeout.current);
      }

      scrollTimeout.current = setTimeout(() => {
        const currentPos = containerRef.current?.scrollTop;
        if (currentPos === undefined) return;

        const pageKey =
          sectionId === 'clips'
            ? 'clips'
            : sectionId === 'highlights'
              ? 'highlights'
              : sectionId === 'replayBuffer'
                ? 'replayBuffer'
                : sectionId === 'sessions'
                  ? 'sessions'
                  : null;

        if (pageKey) {
          setScrollPosition(pageKey, currentPos);
        }
      }, 500);
    }
  };

  const { handleCardClick, handleMarqueeMouseDown, marqueeRect, isSelectionMode } =
    useGallerySelection({
      containerRef,
      visibleIds,
      selectedItems,
      setSelectedItems,
      shortcutsEnabled: !isModalOpen,
      onDelete: handleDeleteSelected,
    });

  // Keep the same keyed card and DOM input when its finished file enters a different sort position.
  const [editingClip, setEditingClip] = useState<{ key: string; index: number } | null>(null);
  const cards: { key: string; video?: Content; pending?: PendingClip }[] = [];
  for (const clip of pendingClips ?? []) {
    if (matchesGameFilter({ game: clip.segment.game ?? null, isImported: false }, selectedGame)) {
      cards.push({ key: clip.key, pending: clip });
    }
  }
  for (const video of filteredItems) {
    if (!pendingContentIds.has(video.id))
      cards.push({ key: completedClipKeys?.[video.id] ?? video.id, video });
  }
  if (editingClip) {
    const index = cards.findIndex((card) => card.key === editingClip.key);
    if (index >= 0 && index !== editingClip.index)
      cards.splice(editingClip.index, 0, ...cards.splice(index, 1));
  }

  const progressValues = Object.values(progressItems);
  const hasProgress = progressValues.length > 0;

  return (
    <div
      ref={containerRef}
      className="relative p-5 space-y-6 overflow-y-scroll h-full bg-base-200 overflow-x-hidden"
      onScroll={handleScroll}
      onMouseDown={handleMarqueeMouseDown}
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-[1.75rem] font-bold">{title}</h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <LibraryFolderActions
            sectionId={sectionId}
            filter={gameOptions.find((game) => game.key === selectedGame)}
            showImport={showImport}
          />
          <ContentFilters
            games={gameOptions}
            totalCount={gameItems.length}
            onGameFilterChange={handleGameFilterChange}
            onSortChange={handleSortChange}
            sectionId={sectionId}
            selectedGame={selectedGame}
            sortOption={sortOption}
          />
        </div>
      </div>

      {gameItems.length > 0 || hasProgress ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 min-[90rem]:grid-cols-4 min-[112.5rem]:grid-cols-5 gap-4">
          {isProgressVisible && progressCardElement}

          {cards.map(({ key, video, pending }, index) => (
            <ContentCard
              key={key}
              pendingClip={pending}
              onPendingEditChange={(editing) => setEditingClip(editing ? { key, index } : null)}
              content={video}
              gameIcon={gamesByName.get(video?.game ?? pending?.segment.game ?? '')?.icon}
              onClick={(video, event) =>
                handleCardClick(video.id, event, () => setSelectedVideo(video, visibleIds))
              }
              type={contentType}
              isSelected={!!video && selectedItems.has(video.id)}
              isSelectionMode={isSelectionMode}
              isHighlighted={video?.id === highlightedContentId}
            />
          ))}
        </div>
      ) : (
        <EmptyLibraryState contentType={contentType} Icon={Icon} />
      )}

      {marqueeRect && (
        <div
          className="absolute z-40 pointer-events-none border border-primary bg-primary/10 rounded-sm"
          style={{
            left: marqueeRect.left,
            top: marqueeRect.top,
            width: marqueeRect.width,
            height: marqueeRect.height,
            margin: 0,
          }}
        />
      )}

      <GallerySelectionBar
        count={selectedItems.size}
        deleting={deleting}
        retry={
          selectedItems.size > 0 && [...selectedItems].every((id) => failedDeletes.includes(id))
        }
        dragging={marqueeRect !== null}
        onDelete={handleDeleteSelected}
        onCancel={() => setSelectedItems(new Set())}
      >
        <span
          className={`inline-flex ${mergeHint ? 'tooltip tooltip-top tooltip-primary [&::before]:delay-200 [&::after]:delay-200' : ''}`}
          data-tip={mergeHint}
        >
          <Button
            variant="primary"
            size="sm"
            className="h-8"
            disabled={isMergeDisabled}
            onClick={handleMergeSelected}
          >
            <Merge size={16} />
            {mergeIsFast === false && !isSessionPage ? 'Merge (slow)' : 'Merge'}
          </Button>
        </span>
      </GallerySelectionBar>
    </div>
  );
}
