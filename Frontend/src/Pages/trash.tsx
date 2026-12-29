import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCheck, RefreshCw, RotateCcw, Search, Trash2, X } from 'lucide-react';
import Button from '../Components/Button';
import ContentFilters, {
  ALL_GAMES,
  matchesGameFilter,
  type SortOption,
} from '../Components/ContentFilters';
import { GallerySelectionBar } from '../Components/GallerySelection';
import TrashCard, { mediaSize, trashTypes } from '../Components/TrashCard';
import { useSettings } from '../Context/SettingsContext';
import { useSelectedMenu } from '../Context/SelectedMenuContext';
import { requestSettingsSection } from '../Utils/SettingsNavigation';
import { useModal } from '../Context/ModalContext';
import { useGallerySelection } from '../Hooks/useGallerySelection';
import { useLibraryGames } from '../Hooks/useLibraryGames';
import { useTrash, type TrashItem } from '../Hooks/useTrash';

const noItems: TrashItem[] = [];
const sizeOf = (items: TrashItem[]) => mediaSize(items.reduce((sum, item) => sum + item.bytes, 0));
const countOf = (items: TrashItem[]) => `${items.length} ${items.length === 1 ? 'item' : 'items'}`;

function savedSort(): SortOption {
  try {
    const value = JSON.parse(localStorage.getItem('trash-sort') ?? 'null');
    if (['newest', 'oldest', 'size', 'game', 'duration'].includes(value)) return value;
  } catch {
    /* Storage is optional. */
  }
  return 'newest';
}

function EmptyTrash({ filtered, unreadable }: { filtered: boolean; unreadable: boolean }) {
  const { manualDeleteMode, trashRetentionDays: days } = useSettings();
  const { setSelectedMenu } = useSelectedMenu();
  function description() {
    if (filtered) return 'Try another search or clear the filters.';
    if (unreadable) return 'Check the library folder, then refresh Trash.';
    if (manualDeleteMode === 'Windows') return 'New deletions go to the Windows Recycle Bin.';
    if (manualDeleteMode === 'Permanent')
      return 'New deletions are permanent and cannot be restored here.';
    return days
      ? `You can restore videos and screenshots here for ${days} ${days === 1 ? 'day' : 'days'} after moving them to Trash.`
      : 'Videos and screenshots stay here until you restore or permanently delete them.';
  }
  return (
    <div className="flex flex-col items-center pt-16 text-center">
      <Trash2 size={40} strokeWidth={1.5} className="mb-4 text-gray-500" aria-hidden="true" />
      <h2 className="text-lg font-semibold text-gray-200">
        {filtered ? 'No matching items' : unreadable ? 'No readable items' : 'Trash is empty'}
      </h2>
      <p className="mt-2 max-w-md text-sm leading-relaxed text-balance text-gray-400">
        {description()}
      </p>
      {!filtered && (
        <Button
          size="sm"
          className="mt-5"
          onClick={() => {
            requestSettingsSection('storage');
            setSelectedMenu('Settings');
          }}
        >
          Open storage settings
        </Button>
      )}
    </div>
  );
}

export default function Trash() {
  const { snapshot, busy, error, message, disabled, refresh, apply } = useTrash();
  const { isModalOpen } = useModal();
  const gallery = useRef<HTMLDivElement>(null);
  const items = snapshot?.items ?? noItems;
  const [sort, setSort] = useState<SortOption>(savedSort);
  const [game, setGame] = useState(ALL_GAMES);
  const [kind, setKind] = useState('');
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState<TrashItem[]>([]);
  const { gameOptions, gamesByName } = useLibraryGames(items);
  const gameFilter = gameOptions.some((option) => option.key === game) ? game : ALL_GAMES;
  const term = query.trim().toLocaleLowerCase();
  const filtered = !!term || !!kind || gameFilter !== ALL_GAMES;
  const shown = useMemo(
    () =>
      items
        .filter(
          (item) =>
            (!kind || item.kind === kind) &&
            matchesGameFilter(item, gameFilter) &&
            (!term ||
              [item.title, item.fileName, item.game].some((text) =>
                text?.toLocaleLowerCase().includes(term),
              )),
        )
        .sort((a, b) => {
          const latest = Date.parse(b.deletedUtc) - Date.parse(a.deletedUtc);
          switch (sort) {
            case 'oldest':
              return -latest;
            case 'size':
              return b.bytes - a.bytes || latest;
            case 'duration':
              return (b.durationSeconds ?? 0) - (a.durationSeconds ?? 0) || latest;
            case 'game':
              return (a.game ?? a.title).localeCompare(b.game ?? b.title) || latest;
            default:
              return latest;
          }
        }),
    [items, kind, gameFilter, term, sort],
  );
  const visibleIds = useMemo(() => shown.map((item) => item.id), [shown]);
  const chosen = shown.filter((item) => selection.has(item.id));
  const purgeable = items.filter((item) => item.canPurge);
  const confirming = confirm.length > 0;
  const locked = disabled || confirming;

  function clearSelection() {
    setSelection(new Set());
  }
  function askDelete(targets: TrashItem[]) {
    if (!locked && targets.length && targets.every((item) => item.canPurge)) setConfirm(targets);
  }

  // A refresh, a library switch or a reconnect invalidates the reviewed set of files.
  useEffect(() => {
    setConfirm([]);
  }, [snapshot]);
  useEffect(() => {
    if (!confirming) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isModalOpen) setConfirm([]);
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [confirming, isModalOpen]);

  const { handleCardClick, handleMarqueeMouseDown, marqueeRect, isSelectionMode } =
    useGallerySelection({
      containerRef: gallery,
      visibleIds,
      selectedItems: selection,
      setSelectedItems: setSelection,
      shortcutsEnabled: !isModalOpen && !locked,
      onDelete: () => askDelete(chosen),
    });

  return (
    <div
      ref={gallery}
      role="region"
      aria-label="Rembobine Trash"
      className="relative h-full space-y-4 overflow-y-scroll overflow-x-hidden bg-base-200 p-5"
      onMouseDown={locked ? undefined : handleMarqueeMouseDown}
    >
      <header data-marquee-ignore inert={confirming} className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-[1.75rem] font-bold">Trash</h1>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              aria-label="Refresh Trash"
              className="no-animation h-8 gap-1"
              title="Refresh Trash"
              disabled={disabled}
              onClick={refresh}
            >
              <RefreshCw size={16} className={busy === 'list' ? 'animate-spin' : ''} />
            </Button>
            <Button
              size="sm"
              variant="danger"
              className="no-animation h-8 gap-1"
              disabled={disabled || filtered || !!chosen.length || !purgeable.length}
              title={
                chosen.length
                  ? 'Clear your selection before emptying Trash'
                  : filtered
                    ? 'Clear filters before emptying Trash'
                    : 'Permanently delete all complete items'
              }
              onClick={() => askDelete(purgeable)}
            >
              <Trash2 size={16} /> Empty Trash
            </Button>
            <ContentFilters
              sectionId="trash"
              games={gameOptions}
              totalCount={items.length}
              selectedGame={gameFilter}
              sortOption={sort}
              onGameFilterChange={(value) => {
                setGame(value);
                clearSelection();
              }}
              onSortChange={setSort}
            />
          </div>
        </div>
        {(!!items.length || filtered) && (
          <div className="flex flex-wrap items-center gap-2">
            <label className="input input-sm flex h-8 w-60 max-w-full items-center gap-2 border-base-400 bg-base-300">
              <Search size={16} className="shrink-0 text-base-content/60" />
              <input
                type="search"
                className="min-w-0 grow"
                placeholder="Search Trash"
                aria-label="Search Trash"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  clearSelection();
                }}
              />
            </label>
            <select
              className="select select-sm h-8 w-auto border-base-400 bg-base-300 text-gray-300"
              aria-label="Media type"
              value={kind}
              onChange={(event) => {
                setKind(event.target.value);
                clearSelection();
              }}
            >
              <option value="">All types</option>
              {Object.entries(trashTypes).map(([key, type]) => (
                <option key={key} value={key}>
                  {type.label}
                </option>
              ))}
            </select>
            {filtered && (
              <Button
                variant="ghost"
                className="h-8"
                size="sm"
                onClick={() => {
                  setGame(ALL_GAMES);
                  setKind('');
                  setQuery('');
                  clearSelection();
                }}
              >
                <X size={15} /> Clear filters
              </Button>
            )}
            <div className="ml-auto flex flex-wrap items-center gap-3">
              <span className="text-sm text-base-content/70" title={snapshot?.folder}>
                {filtered ? `${shown.length} of ${countOf(items)}` : countOf(items)} ·{' '}
                {sizeOf(shown)}
              </span>
              <Button
                size="sm"
                className="h-8 gap-1"
                disabled={disabled || !shown.length}
                onClick={() =>
                  setSelection(new Set(chosen.length === shown.length ? [] : visibleIds))
                }
              >
                <CheckCheck size={16} />
                {chosen.length > 0 && chosen.length === shown.length
                  ? 'Deselect all'
                  : 'Select all'}
              </Button>
            </div>
          </div>
        )}
      </header>
      {!!snapshot?.unreadable && (
        <p role="alert" className="break-words text-sm text-warning">
          {snapshot.unreadable} unreadable entries left untouched in {snapshot.folder}.
        </p>
      )}
      {confirming ? (
        <section
          data-marquee-ignore
          aria-label="Confirm permanent deletion"
          className="sticky top-0 z-30 flex flex-wrap items-center gap-3 rounded-xl border border-error/60 bg-base-300 p-4 shadow-lg"
        >
          <AlertTriangle size={22} className="text-error" />
          <div className="min-w-0 flex-1 basis-52">
            <h2 className="font-semibold">Delete forever?</h2>
            <p className="text-sm break-all">
              {confirm.length === 1 ? confirm[0].fileName : countOf(confirm)} · {sizeOf(confirm)}.
              You can’t undo this.
            </p>
            {confirm.some((item) => item.hasWebcam) && (
              <p className="text-sm">Includes linked webcam files.</p>
            )}
          </div>
          <div className="ml-auto flex flex-wrap gap-2">
            <Button size="sm" autoFocus onClick={() => setConfirm([])}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={disabled}
              onClick={() => {
                apply('purge', confirm);
                setConfirm([]);
              }}
            >
              <Trash2 size={16} /> Delete forever
            </Button>
          </div>
        </section>
      ) : (
        (error || message || busy) && (
          <div
            data-marquee-ignore
            className="sticky top-0 z-20 rounded-lg bg-base-300 px-4 py-2 text-sm"
            role={error ? 'alert' : 'status'}
          >
            {busy ? (
              busy === 'restore' ? (
                'Restoring…'
              ) : busy === 'purge' ? (
                'Deleting…'
              ) : (
                'Checking files…'
              )
            ) : (
              <span className={error ? 'text-warning' : 'text-success'}>{error || message}</span>
            )}
          </div>
        )
      )}
      {snapshot && !shown.length && (
        <EmptyTrash filtered={!!items.length} unreadable={!!snapshot.unreadable} />
      )}
      <div
        inert={confirming}
        className="grid grid-cols-1 gap-4 pb-14 md:grid-cols-2 lg:grid-cols-3 min-[90rem]:grid-cols-4 min-[112.5rem]:grid-cols-5"
      >
        {shown.map((item) => (
          <TrashCard
            key={item.id}
            item={item}
            icon={item.game ? gamesByName.get(item.game)?.icon : null}
            selected={selection.has(item.id)}
            selecting={isSelectionMode}
            disabled={locked}
            onSelect={(event) => handleCardClick(item.id, event)}
            onRestore={() => apply('restore', [item])}
            onDelete={() => askDelete([item])}
          />
        ))}
      </div>
      {marqueeRect && (
        <div
          aria-hidden="true"
          className="absolute z-40 pointer-events-none border border-primary bg-primary/10 rounded-sm"
          style={{ ...marqueeRect, margin: 0 }}
        />
      )}
      {!confirming && (
        <GallerySelectionBar
          count={chosen.length}
          dragging={marqueeRect !== null}
          deleting={busy === 'purge'}
          deleteDisabled={disabled || chosen.some((item) => !item.canPurge)}
          deleteLabel="Delete forever"
          onDelete={() => askDelete(chosen)}
          onCancel={clearSelection}
        >
          <Button
            size="sm"
            className="h-8"
            disabled={disabled}
            onClick={() => apply('restore', chosen)}
          >
            <RotateCcw size={16} /> Restore
          </Button>
        </GallerySelectionBar>
      )}
    </div>
  );
}
