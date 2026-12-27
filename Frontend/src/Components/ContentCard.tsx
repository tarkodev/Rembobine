import { useMemo, useRef, useState, useEffect, useLayoutEffect, useCallback } from 'react';
import { deletion } from '../Utils/Deletion';
import { useSettings } from '../Context/SettingsContext';
import { useAppState, usePatchContent } from '../Context/AppStateContext';
import { BookmarkType, Content } from '../Models/types';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import { formatTime, timeStringToSeconds } from '../Utils/NumberUtils';
import {
  getFileName,
  openFileLocation,
  contentTypeToFolderName,
  getThumbnailUrl,
} from '../Utils/FileUtils';
import { useModal } from '../Context/ModalContext';
import UploadModal from './UploadModal';
import {
  Upload,
  FolderOpen,
  ShieldCheck,
  ShieldOff,
  PenLine,
  Trash2,
  Ellipsis,
  Copy,
  Bookmark,
  ExternalLink,
  X,
  Skull,
} from 'lucide-react';
import { Link, Check } from 'lucide';
import { MorphIcon } from 'morphicons/react';
import VideoProcessingAction from './VideoProcessingAction';
import { useCompression } from '../Context/CompressionContext';
import { useContentMigration } from '../Context/ContentMigrationContext';
import Button from './Button';
import { GallerySelectionCheckbox } from './GallerySelection';
import InlineRenameInput from './InlineRenameInput';
import MatchTooltip from './MatchTooltip';
import type { PendingClip } from '../Context/ClippingContext';
import LibraryGameIcon from './LibraryGameIcon';
import LibraryMediaMetadata from './LibraryMediaMetadata';
import { useDeleteConfirmation } from '../Hooks/useDeleteConfirmation';
import { getKillDeathCount } from '../Utils/ContentFormat';
import { getIconMapping } from '../Utils/BookmarkIcons';
import { getLiveThumbnail } from '../Utils/LiveThumbnails';
import {
  getMatchRecord,
  formatMatchStat,
  getMatchImage,
  matchResultBgClass,
  matchResultTextClass,
} from '../Utils/MatchUtils';

type VideoType = 'Session' | 'Buffer' | 'Clip' | 'Highlight';

// Content keys (type:fileName) present at the first populated list. Anything absent afterwards
// appeared while the app was open and is the only kind whose thumbnail animates in.
const knownContentKeys = new Set<string>();
let hasSeededKnownContent = false;

// Thumbnails already loaded this session, so a remounted card shows instantly without re-animating.
const loadedThumbnailKeys = new Set<string>();

// Shared observer that collapses far off-screen cards to fixed-size placeholders.
const offscreenCallbacks = new Map<Element, (entry: IntersectionObserverEntry) => void>();
const offscreenObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) offscreenCallbacks.get(entry.target)?.(entry);
  },
  { rootMargin: '600px 0px' },
);

interface VideoCardProps {
  pendingClip?: PendingClip;
  onPendingEditChange?: (editing: boolean) => void;
  content?: Content; // Optional for skeleton cards
  gameIcon?: string | null;
  type: VideoType;
  onClick?: (video: Content, event: React.MouseEvent) => void; // Click handler for the entire card
  isLoading?: boolean; // Indicates if this is a loading (skeleton) card
  isSelected?: boolean; // Whether this card is selected in multi-select mode
  isSelectionMode?: boolean; // Whether multi-select mode is active
  isHighlighted?: boolean; // Briefly pulse the card to draw attention (e.g. after import)
}

// Same fill and border as the button's hover state, so it doesn't change size while the menu is open
const OPEN_MENU_BUTTON_CLASS =
  'bg-white/10 [--btn-border:color-mix(in_oklab,var(--color-base-200),#000_7%)] [--btn-border-style:solid]';

export default function ContentCard({
  content,
  pendingClip,
  onPendingEditChange,
  gameIcon,
  type,
  onClick,
  isLoading,
  isSelected = false,
  isSelectionMode = false,
  isHighlighted = false,
}: VideoCardProps) {
  const {
    enableAi,
    showNewBadgeOnVideos,
    enableAccountAndSharing,
    manualDeleteMode,
    trashRetentionDays,
  } = useSettings();
  const removal = deletion(manualDeleteMode, trashRetentionDays);
  const { cacheFolder, content: allContent } = useAppState();
  const patchContent = usePatchContent();
  const { openModal, closeModal } = useModal();
  const { compressionProgress, isCompressing } = useCompression();
  const { getContentMigrationStatus } = useContentMigration();
  const confirmDelete = useDeleteConfirmation();

  const isBeingCompressed = content?.filePath ? isCompressing(content.filePath) : false;
  const migrationStatus = content?.id ? getContentMigrationStatus(content.id) : null;
  const isBusy = isBeingCompressed || migrationStatus !== null;
  const currentCompressionProgress = content?.filePath
    ? compressionProgress[content.filePath]
    : undefined;

  const dropdownRef = useRef<HTMLDivElement>(null);
  const dropdownTriggerRef = useRef<HTMLLabelElement>(null);
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [isRenaming, setIsRenaming] = useState(false);
  const [contextMenuPosition, setContextMenuPosition] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const uploadModalSequenceRef = useRef(0);

  const cardRef = useRef<HTMLDivElement>(null);
  // Card height while collapsed to a placeholder, or null when fully rendered.
  const [placeholderHeight, setPlaceholderHeight] = useState<number | null>(null);
  // An open menu opts the card out, so the dropdown/context menu never unmounts mid-use.
  const showPlaceholder =
    placeholderHeight !== null && !isRenaming && !isDropdownOpen && contextMenuPosition === null;

  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    offscreenCallbacks.set(el, (entry) => {
      if (entry.isIntersecting) {
        setPlaceholderHeight(null);
      } else {
        const { height } = entry.boundingClientRect;
        setPlaceholderHeight((prev) => (height > 0 ? height : prev));
      }
    });
    offscreenObserver.observe(el);
    return () => {
      offscreenObserver.unobserve(el);
      offscreenCallbacks.delete(el);
    };
  }, [isLoading, showPlaceholder]);

  const thumbnailRef = useRef<HTMLImageElement>(null);
  const thumbnailKey = `${type}:${content?.id ?? ''}`;
  const isNewContent =
    hasSeededKnownContent && content != null && !knownContentKeys.has(thumbnailKey);

  // Existing content starts "loaded" (instant); only newly appeared content crossfades from the shimmer.
  // A session saved from the live card shows the live frame until its own thumbnail is ready
  const liveThumbnail = content?.filePath ? getLiveThumbnail(content.filePath) : undefined;
  const [thumbnailLoaded, setThumbnailLoaded] = useState(
    () => !pendingClip && (!isNewContent || loadedThumbnailKeys.has(thumbnailKey)),
  );

  // Seed the known set on the first populated list; record each card on mount so it stays "known".
  useEffect(() => {
    if (!hasSeededKnownContent && allContent.length > 0) {
      for (const item of allContent) knownContentKeys.add(`${item.type}:${item.id}`);
      hasSeededKnownContent = true;
    }
    if (content?.id) knownContentKeys.add(thumbnailKey);
  }, [allContent, thumbnailKey, content?.id]);

  const markThumbnailLoaded = useCallback(() => {
    loadedThumbnailKeys.add(thumbnailKey);
    setThumbnailLoaded(true);
  }, [thumbnailKey]);

  // A cached thumbnail can already be `complete` on mount. Mark it loaded before paint so it shows
  // instantly (no crossfade) rather than briefly shimmering.
  useLayoutEffect(() => {
    const img = thumbnailRef.current;
    if (img?.complete && img.naturalWidth > 0) {
      markThumbnailLoaded();
    }
  }, [markThumbnailLoaded]);

  const updateDropdownPosition = useCallback(() => {
    if (dropdownRef.current) {
      const rect = dropdownRef.current.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      // If less than 245px below, open upward
      if (spaceBelow < 245) {
        dropdownRef.current.classList.add('dropdown-top');
      } else {
        dropdownRef.current.classList.remove('dropdown-top');
      }
    }
  }, []);

  // Update position on scroll/resize while dropdown is open
  useEffect(() => {
    if (!isDropdownOpen) return;
    const handler = () => updateDropdownPosition();
    window.addEventListener('resize', handler);
    window.addEventListener('scroll', handler, true); // Capture phase for parent scrolling
    return () => {
      window.removeEventListener('resize', handler);
      window.removeEventListener('scroll', handler, true);
    };
  }, [isDropdownOpen, updateDropdownPosition]);

  if (isLoading) {
    // Render a skeleton card
    return (
      <div
        className={
          type === 'Highlight'
            ? 'card card-compact w-full relative highlight-card'
            : 'card card-compact bg-base-300 text-gray-300 w-full'
        }
      >
        {type === 'Highlight' && (
          <div className="absolute inset-0 rounded-lg highlight-border">
            <div className="card absolute inset-px bg-base-300 z-2">
              <figure className="relative aspect-w-16 aspect-h-9">
                {/* Thumbnail Skeleton */}
                <div
                  className="skeleton w-full h-0 relative bg-base-200/75 rounded-none"
                  style={{ paddingTop: '56.25%' }}
                ></div>
                <span
                  className="absolute bottom-2 right-2 bg-opacity-75 text-white text-xs rounded skeleton w-full"
                  style={{ aspectRatio: '16/9', visibility: 'hidden' }}
                ></span>
              </figure>
              <div className="card-body text-gray-300">
                {/* Title Skeleton */}
                <div className="skeleton bg-base-300 h-5 w-3/4 mb-2 mt-1"></div>
                {/* Metadata Skeleton */}
                <div className="skeleton h-4 w-4/6"></div>
              </div>
            </div>
          </div>
        )}

        {type !== 'Highlight' && (
          <>
            {/* Mirrors the loaded card's figure/body exactly so the skeleton is the same height. */}
            <figure className="relative aspect-video box-content border border-b-0 border-[#49515b] [background:linear-gradient(#000,#000)_padding-box,linear-gradient(#49515b,#49515b)_border-box]">
              <div className="skeleton w-full h-full rounded-none bg-base-200/75"></div>
            </figure>
            <div className="card-body gap-1 pt-2 border border-t-0 border-[#49515b] rounded-b-[inherit]">
              <div className="flex justify-between items-center">
                <h2 className="card-title !block w-3/4">
                  {/* Title Skeleton */}
                  <span className="skeleton inline-block align-middle h-4 w-full rounded"></span>
                </h2>
                <span
                  aria-hidden="true"
                  className="btn btn-ghost btn-sm btn-circle invisible shrink-0"
                >
                  <Ellipsis size={24} />
                </span>
              </div>
              {/* Metadata Skeleton */}
              <div className="text-sm">
                <span className="skeleton inline-block align-middle h-3.5 w-4/6 rounded"></span>
              </div>
            </div>
          </>
        )}
      </div>
    );
  }

  const getThumbnailPath = (): string => {
    const thumbnailPath = `${cacheFolder}/thumbnails/${contentTypeToFolderName(type)}/${content?.id}.jpeg`;
    return getThumbnailUrl(thumbnailPath, content?.libraryRevision);
  };

  const thumbnailPath = getThumbnailPath();
  const formattedDuration = content
    ? formatTime(timeStringToSeconds(content.duration ?? '') || 0)
    : '';
  const game = pendingClip?.segment.game || content?.game || '';
  const title = pendingClip?.title ?? content?.title ?? '';
  const manualBookmarkCount =
    content?.bookmarks?.filter((b) => b.type === BookmarkType.Manual).length ?? 0;
  const matches = content?.matches ?? [];
  const singleMatch = matches.length === 1 ? matches[0] : null;
  const singleMatchImage = singleMatch ? getMatchImage(content?.igdbId, singleMatch) : undefined;
  const singleMatchScore = singleMatch ? formatMatchStat(singleMatch) : '';
  const singleMatchHasTeamScore = singleMatch?.score != null && singleMatch?.opponentScore != null;
  // A map picture sits above the result and a character avatar inline; the name only shows when nothing else does
  const singleMatchMapPicture =
    singleMatchImage && !singleMatchImage.square ? singleMatchImage : undefined;
  const singleMatchAvatar = singleMatchImage?.square ? singleMatchImage : undefined;
  const singleMatchName =
    singleMatchImage || singleMatch?.result || singleMatchScore
      ? undefined
      : (singleMatch?.map ?? singleMatch?.character);
  const singleMatchHasRow =
    !!singleMatchAvatar || !!singleMatch?.result || !!singleMatchScore || !!singleMatchName;
  const matchRecord = getMatchRecord(matches);
  const killDeath = content ? getKillDeathCount(content) : null;
  const bookmarkIcons = getIconMapping(content?.igdbId);
  const KillIcon = bookmarkIcons.Kill;
  const GoalIcon = bookmarkIcons.Goal;

  // Check if content was created within the last hour and hasn't been viewed yet
  const isRecent = useMemo((): boolean => {
    if (!content) return false;

    // Check if this content has been viewed already
    const viewedContent = localStorage.getItem('viewed-content') || '{}';
    const viewedContentObj = JSON.parse(viewedContent);
    if (viewedContentObj[content.id]) {
      return false;
    }

    const createdAt = new Date(content.createdAt);
    const now = new Date();
    const diffInHours = (now.getTime() - createdAt.getTime()) / (1000 * 60 * 60);
    return diffInHours <= 1;
  }, [content?.id, content?.createdAt]);

  const markAsViewed = () => {
    if (!content) return;

    const viewedContent = localStorage.getItem('viewed-content') || '{}';
    const viewedContentObj = JSON.parse(viewedContent);
    viewedContentObj[content.id] = true;
    localStorage.setItem('viewed-content', JSON.stringify(viewedContentObj));
  };

  const handleUpload = () => {
    uploadModalSequenceRef.current += 1;
    openModal(
      <UploadModal
        key={`${content!.fileName}-${uploadModalSequenceRef.current}`}
        video={content!}
        onClose={closeModal}
        onUpload={(title, description, visibility) => {
          const parameters = {
            Id: content!.id,
            Title: title,
            Description: description,
            Visibility: visibility,
          };

          sendMessageToBackend('UploadContent', parameters);
        }}
      />,
    );
  };

  const handleDelete = () => {
    const parameters = {
      ...removal.parameters,
      Id: content!.id,
    };

    const displayName = content!.title || content!.game || content!.fileName;
    confirmDelete({
      alwaysConfirm: content?.protectFromCleanup,
      title:
        manualDeleteMode === 'Permanent' ? `Delete ${type.toLowerCase()}?` : removal.action + '?',
      confirmText: removal.action,
      description: (
        <>
          {content?.protectFromCleanup && (
            <p className="text-warning mb-2">
              Protected from automatic cleanup. Manual deletion still removes this video.
            </p>
          )}
          <strong>{displayName}</strong>
          <br />
          <span className="text-sm text-gray-400">{removal.detail}</span>
        </>
      ),
      onConfirm: () => sendMessageToBackend('DeleteContent', parameters),
    });
  };

  const commitRename = (title: string) => {
    if (pendingClip) {
      pendingClip.rename(title);
      return;
    }
    sendMessageToBackend('RenameContent', {
      Id: content!.id,
      Title: title,
    });
    // Show the new title immediately; the backend's State push confirms it.
    patchContent(content!.id, { title });
  };

  const handleOpenFileLocation = () => openFileLocation(content!.filePath);

  useEffect(() => {
    if (!contextMenuPosition) return;

    const closeContextMenu = () => setContextMenuPosition(null);
    // Capture phase so this Escape doesn't also clear the page's card selection.
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeContextMenu();
      }
    };
    window.addEventListener('click', closeContextMenu);
    window.addEventListener('blur', closeContextMenu);
    window.addEventListener('resize', closeContextMenu);
    window.addEventListener('scroll', closeContextMenu, true);
    window.addEventListener('keydown', handleKeyDown, true);

    return () => {
      window.removeEventListener('click', closeContextMenu);
      window.removeEventListener('blur', closeContextMenu);
      window.removeEventListener('resize', closeContextMenu);
      window.removeEventListener('scroll', closeContextMenu, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [contextMenuPosition]);

  useEffect(() => {
    const closeContextMenu = () => setContextMenuPosition(null);
    window.addEventListener('segra:close-content-context-menus', closeContextMenu);

    return () => {
      window.removeEventListener('segra:close-content-context-menus', closeContextMenu);
    };
  }, []);

  const openContextMenu = (event: React.MouseEvent) => {
    if (migrationStatus !== null) return;

    event.preventDefault();
    event.stopPropagation();
    (document.activeElement as HTMLElement | null)?.blur();
    window.dispatchEvent(new Event('segra:close-content-context-menus'));

    const menuWidth = 232;
    const actionCount =
      3 +
      (content && !content.isImported ? 1 : 0) +
      (enableAccountAndSharing && (type === 'Clip' || type === 'Highlight') ? 1 : 0) +
      (type === 'Clip' || type === 'Highlight' || type === 'Buffer' ? 1 : 0) +
      (type === 'Session' && enableAi ? 1 : 0) +
      ((type === 'Clip' || type === 'Highlight') && !content?.compressed ? 1 : 0);
    const menuHeight = (isBeingCompressed ? 1 : actionCount) * 40 + 16;
    setContextMenuPosition({
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8)),
    });
  };

  const uploadUrl = content?.uploadUrl;

  const otherActions = (closeMenu: () => void) => (
    <>
      {enableAccountAndSharing && (type === 'Clip' || type === 'Highlight') && (
        <li>
          <Button
            variant="menuPrimary"
            disabled={!!pendingClip}
            onClick={() => {
              closeMenu();
              handleUpload();
            }}
          >
            <Upload size={20} />
            <span>Upload</span>
          </Button>
        </li>
      )}
      {(type === 'Clip' || type === 'Highlight' || type === 'Buffer') && (
        <li>
          <Button
            variant="menu"
            disabled={!!pendingClip}
            onClick={() => {
              closeMenu();
              sendMessageToBackend('CopyFileToClipboard', {
                FilePath: content!.filePath,
                ContentId: content!.id,
              });
            }}
          >
            <Copy size={20} />
            <span>Copy</span>
          </Button>
        </li>
      )}
      {content && type === 'Session' && enableAi && (
        <li>
          <VideoProcessingAction video={content} onSelect={closeMenu} />
        </li>
      )}
      {content && !content.isImported && (
        <li>
          <Button
            variant="menu"
            onClick={() => {
              closeMenu();
              sendMessageToBackend('SetCleanupProtection', {
                Id: content.id,
                Protect: !content.protectFromCleanup,
              });
            }}
          >
            {content.protectFromCleanup ? <ShieldOff size={20} /> : <ShieldCheck size={20} />}
            <span>
              {content.protectFromCleanup ? 'Allow auto-delete' : 'Protect from auto-delete'}
            </span>
          </Button>
        </li>
      )}
      <li>
        <Button
          variant="menu"
          onClick={() => {
            closeMenu();
            setIsRenaming(true);
            if (pendingClip) onPendingEditChange?.(true);
          }}
        >
          <PenLine size={20} />
          <span>Rename</span>
        </Button>
      </li>
      <li>
        <Button
          variant="menu"
          disabled={!!pendingClip}
          onClick={() => {
            closeMenu();
            handleOpenFileLocation();
          }}
        >
          <FolderOpen size={20} />
          <span>Open File Location</span>
        </Button>
      </li>
      {(type === 'Clip' || type === 'Highlight') && !content?.compressed && (
        <li>
          <VideoProcessingAction video={content} onSelect={closeMenu} />
        </li>
      )}
    </>
  );

  const renderMenuItems = (closeMenu: () => void) => (
    <>
      {!isBeingCompressed && otherActions(closeMenu)}
      <li>
        <Button
          variant="menuDanger"
          disabled={!!pendingClip && pendingClip.progress >= 96}
          onClick={() => {
            closeMenu();
            if (pendingClip) pendingClip.cancel();
            else handleDelete();
          }}
        >
          {pendingClip ? <X size={20} /> : <Trash2 size={20} />}
          <span>{pendingClip ? 'Cancel' : removal.action}</span>
        </Button>
      </li>
    </>
  );

  if (showPlaceholder) {
    return (
      <div
        ref={cardRef}
        data-content-id={content?.id}
        data-marquee-ignore={pendingClip ? true : undefined}
        className={`card card-compact bg-base-300 w-full border border-[#49515b] ${isSelected ? '!outline !outline-1 !outline-primary' : ''}`}
        style={{ height: placeholderHeight! }}
      />
    );
  }

  return (
    <div
      ref={cardRef}
      data-content-id={content?.id}
      data-marquee-ignore={pendingClip ? true : undefined}
      className={`card card-compact bg-base-300 text-gray-300 w-full ${isSelected ? '!outline !outline-1 !outline-primary' : ''} ${isHighlighted ? 'import-pulse' : ''} ${isBusy ? 'cursor-default opacity-75' : pendingClip ? 'cursor-default' : 'cursor-pointer'} ${isSelectionMode ? 'select-none' : ''}`}
      onClick={(e) => {
        if (isBusy || pendingClip) return;
        if (!isSelectionMode && !e.ctrlKey) markAsViewed();
        onClick?.(content!, e);
      }}
      onContextMenu={openContextMenu}
    >
      {/* Draws its own border over a border-colored underlay so the rounded thumbnail corners have no dark seam. */}
      <figure className="relative aspect-video box-content border border-b-0 border-[#49515b] [background:linear-gradient(#000,#000)_padding-box,linear-gradient(#49515b,#49515b)_border-box]">
        {/* Shimmer crossfades out as the image fades in, so the figure never flashes black. */}
        <div
          className={`absolute inset-0 rounded-none bg-base-200/75 transition-opacity duration-200 ${thumbnailLoaded || liveThumbnail ? 'opacity-0' : 'skeleton opacity-100'}`}
        ></div>
        {pendingClip ? (
          <span
            role="progressbar"
            aria-label={type === 'Session' ? 'Lossless Cut' : 'Creating clip'}
            aria-valuenow={Math.round(pendingClip.progress)}
            className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-gray-300"
          >
            <span className="loading loading-spinner loading-sm" />
            {Math.round(pendingClip.progress)}%
          </span>
        ) : (
          <>
            {liveThumbnail && !thumbnailLoaded && (
              <img
                src={liveThumbnail}
                alt=""
                className="absolute inset-0 w-full h-full object-contain select-none"
                draggable={false}
              />
            )}
            <img
              ref={thumbnailRef}
              src={thumbnailPath}
              alt={'thumbnail'}
              className={`w-full h-full object-contain select-none ${liveThumbnail ? '' : 'transition-opacity duration-200'} ${thumbnailLoaded ? 'opacity-100' : 'opacity-0'}`}
              loading="lazy"
              width={1600}
              height={900}
              draggable={false}
              onLoad={markThumbnailLoaded}
              onError={markThumbnailLoaded}
            />
            <span className="absolute bottom-2 right-2 bg-black/75 text-white text-xs px-2 py-1 rounded">
              {formattedDuration}
            </span>
          </>
        )}
        {singleMatch && (!!singleMatchMapPicture || singleMatchHasRow) && (
          <MatchTooltip
            match={singleMatch}
            image={singleMatchImage}
            className={`absolute bottom-2 left-2 flex ${singleMatchAvatar ? 'flex-row' : 'flex-col'} max-w-[calc(100%-6rem)] overflow-hidden bg-black/75 text-white text-[13px] leading-4 rounded-[7px] border border-[#49515b]`}
          >
            {singleMatchAvatar && (
              <img
                src={singleMatchAvatar.src}
                alt=""
                className="size-[26px] shrink-0 object-cover"
                draggable={false}
              />
            )}
            {singleMatchMapPicture && (
              <img
                src={singleMatchMapPicture.src}
                alt=""
                className="w-20 min-w-full aspect-video shrink-0 object-cover"
                draggable={false}
              />
            )}
            {singleMatchMapPicture && singleMatch.result && (
              <div className={`h-0.5 shrink-0 ${matchResultBgClass[singleMatch.result]}`} />
            )}
            {singleMatchHasRow && (
              <div
                className={`flex gap-1.5 min-w-0 px-1.5 py-1 ${singleMatchAvatar ? 'items-center' : 'items-baseline justify-center'}`}
              >
                {singleMatch.result && !singleMatchScore && (
                  <span
                    className={`shrink-0 font-bold uppercase tracking-wide ${matchResultTextClass[singleMatch.result]}`}
                  >
                    {singleMatch.result}
                  </span>
                )}
                {singleMatchHasTeamScore ? (
                  <span className="shrink-0 font-bold tabular-nums">
                    <span
                      className={singleMatch.result ? matchResultTextClass[singleMatch.result] : ''}
                    >
                      {singleMatch.score}
                    </span>
                    <span className="text-gray-400">
                      <span className="px-0.5">-</span>
                      {singleMatch.opponentScore}
                    </span>
                  </span>
                ) : (
                  singleMatchScore && (
                    <span className="shrink-0 font-bold tabular-nums">{singleMatchScore}</span>
                  )
                )}
                {singleMatchName && (
                  <span className="truncate text-gray-300">{singleMatchName}</span>
                )}
              </div>
            )}
            {!singleMatchMapPicture && singleMatch.result && (
              <div
                className={`h-0.5 shrink-0 ${singleMatchAvatar ? 'absolute inset-x-0 bottom-0' : ''} ${matchResultBgClass[singleMatch.result]}`}
              />
            )}
          </MatchTooltip>
        )}
        {matches.length > 1 && (
          <span className="absolute bottom-2 left-2 flex items-baseline gap-1.5 max-w-[calc(100%-6rem)] bg-black/75 text-white text-xs px-2 py-1 rounded">
            {matchRecord.length > 0
              ? matchRecord.map(({ result, text }) => (
                  <span key={result} className={`font-bold ${matchResultTextClass[result]}`}>
                    {text}
                  </span>
                ))
              : `${matches.length} matches`}
          </span>
        )}
        {manualBookmarkCount > 0 && (
          <span className="absolute top-2 right-2 bg-black/75 text-yellow-400 text-xs px-2 py-1 rounded">
            <Bookmark size={12} fill="currentColor" className="inline align-middle mr-1" />
            <span className="align-middle">{manualBookmarkCount}</span>
          </span>
        )}
        <GallerySelectionCheckbox visible={!pendingClip && isSelectionMode} checked={isSelected} />
        {isRecent && (type === 'Session' || type === 'Buffer') && showNewBadgeOnVideos && (
          <span
            className={`absolute top-2 left-2 badge badge-primary badge-sm text-base-300 transition-opacity duration-200 ${isSelectionMode ? 'opacity-0' : 'opacity-90'}`}
          >
            NEW
          </span>
        )}
        {migrationStatus && (
          <div className="absolute inset-0 bg-black/70 flex items-center justify-center gap-2 text-sm text-white">
            {migrationStatus === 'moving' && (
              <span className="loading loading-spinner loading-xs" />
            )}
            {migrationStatus === 'moving' ? 'Moving...' : 'Waiting to move'}
          </div>
        )}
        {currentCompressionProgress && (
          <div className="absolute inset-0 bg-black/60 flex flex-col items-center justify-center">
            <p className="text-white text-sm mb-2">
              {currentCompressionProgress.status === 'compressing'
                ? 'Compressing...'
                : currentCompressionProgress.status === 'done'
                  ? 'Done!'
                  : currentCompressionProgress.status === 'skipped'
                    ? 'Skipped'
                    : 'Error'}
            </p>
            {currentCompressionProgress.status === 'compressing' && (
              <div className="w-2/3 h-1.5 bg-white/20 rounded-full overflow-hidden">
                <div
                  className="h-full bg-white/90 rounded-full transition-all duration-1000"
                  style={{ width: `${currentCompressionProgress.progress}%` }}
                />
              </div>
            )}
            {currentCompressionProgress.message && (
              <p className="text-white/70 text-xs mt-1">{currentCompressionProgress.message}</p>
            )}
          </div>
        )}
      </figure>

      <div className="card-body gap-1 pt-2 border border-t-0 border-[#49515b] rounded-b-[inherit]">
        <div className="flex justify-between items-center">
          {isRenaming ? (
            <InlineRenameInput
              label={`Rename ${type.toLowerCase()}`}
              initialValue={title || (pendingClip ? game : '')}
              placeholder={game || 'Untitled'}
              onSave={commitRename}
              onClose={() => {
                setIsRenaming(false);
                onPendingEditChange?.(false);
              }}
            />
          ) : (
            <h2
              className="card-title !block truncate"
              title={content ? getFileName(content.filePath) : game}
            >
              {title || game || 'Untitled'}
            </h2>
          )}
          <div
            ref={dropdownRef}
            className={`dropdown dropdown-end ${migrationStatus !== null ? 'pointer-events-none opacity-50' : ''}`}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                (document.activeElement as HTMLElement | null)?.blur();
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              dropdownTriggerRef.current?.focus();
            }}
            onFocus={() => {
              window.dispatchEvent(new Event('segra:close-content-context-menus'));
              updateDropdownPosition();
              setIsDropdownOpen(true);
            }}
            onBlur={(e) => {
              // Only close if focus moved outside the dropdown
              if (!e.currentTarget.contains(e.relatedTarget)) {
                setIsDropdownOpen(false);
              }
            }}
          >
            <label
              ref={dropdownTriggerRef}
              aria-label="Video actions"
              tabIndex={migrationStatus !== null ? -1 : 0}
              className={`btn btn-ghost btn-sm btn-circle hover:bg-white/10 active:bg-white/10 ${isDropdownOpen ? OPEN_MENU_BUTTON_CLASS : ''}`}
            >
              <Ellipsis size={24} />
            </label>
            <ul
              tabIndex={0}
              className="dropdown-content menu bg-base-300 border border-base-400 rounded-box z-999 w-52 p-2"
            >
              {renderMenuItems(() => (document.activeElement as HTMLElement).blur())}
            </ul>
          </div>
        </div>
        <div className="text-sm text-gray-200 flex items-center justify-between w-full">
          {pendingClip ? (
            <LibraryGameIcon src={gameIcon} name={game || undefined} />
          ) : (
            <LibraryMediaMetadata
              game={content!.game}
              gameIcon={gameIcon}
              fileSize={content!.fileSize}
              createdAt={content!.createdAt}
            />
          )}
          {killDeath && (
            <>
              {/* Icons sit up to center on the digits rather than the line box; the skull more for its heavy top */}
              <span className="flex items-center gap-2.5 tabular-nums">
                {killDeath.kills > 0 && (
                  <span
                    className="inline-flex items-center gap-1"
                    aria-label={`${killDeath.kills} kills`}
                  >
                    <KillIcon
                      size={14}
                      strokeWidth={2.25}
                      className="text-gray-400 -translate-y-px -mr-px"
                    />
                    {killDeath.kills}
                  </span>
                )}
                {killDeath.showDeaths && (
                  <span
                    className="inline-flex items-center gap-1"
                    aria-label={`${killDeath.deaths} deaths`}
                  >
                    <Skull
                      size={14}
                      strokeWidth={2.25}
                      className="text-gray-400 -translate-y-[1.5px] -mr-0.5"
                    />
                    {killDeath.deaths}
                  </span>
                )}
                {killDeath.goals > 0 && (
                  <span
                    className="inline-flex items-center gap-1"
                    aria-label={`${killDeath.goals} goals`}
                  >
                    <GoalIcon
                      size={14}
                      strokeWidth={2.25}
                      className="text-gray-400 -translate-y-px"
                    />
                    {killDeath.goals}
                  </span>
                )}
              </span>
            </>
          )}
          {enableAccountAndSharing && uploadUrl && (
            <div className="flex h-5 shrink-0 items-center">
              <span
                className="btn btn-ghost btn-sm btn-circle size-8.5 relative group hover:bg-white/10 active:bg-white/10"
                onClick={(e) => {
                  e.stopPropagation();
                  navigator.clipboard.writeText(uploadUrl);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                <MorphIcon icon={copied ? Check : Link} size={18} spring="snappy" />
              </span>
              <span
                className="btn btn-ghost btn-sm btn-circle size-8.5 -ml-1 hover:bg-white/10 active:bg-white/10"
                onClick={(e) => {
                  e.stopPropagation();
                  sendMessageToBackend('OpenInBrowser', {
                    Url: uploadUrl,
                  });
                }}
              >
                <ExternalLink size={18} />
              </span>
            </div>
          )}
        </div>
      </div>

      {contextMenuPosition && (
        <ul
          className="menu fixed z-1000 w-52 rounded-box border border-base-400 bg-base-300 p-2 shadow-xl"
          style={{ left: contextMenuPosition.x, top: contextMenuPosition.y }}
          onClick={(event) => event.stopPropagation()}
        >
          {renderMenuItems(() => setContextMenuPosition(null))}
        </ul>
      )}
    </div>
  );
}
