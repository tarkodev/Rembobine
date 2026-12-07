import TimelineNavigator from '../Components/TimelineNavigator';
import React, {
  useRef,
  useState,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useCallback,
} from 'react';
import { flushSync } from 'react-dom';
import { Content, BookmarkType, Segment, Bookmark } from '../Models/types';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import { useSettings, useSettingsUpdater } from '../Context/SettingsContext';
import { useAppState, usePatchContent } from '../Context/AppStateContext';
import {
  contentTypeToFolderName,
  getContentFileUrl,
  getVideoPlaybackUrl,
  getThumbnailUrl,
  mediaOrigin,
} from '../Utils/FileUtils';
import { getScreenshotMediaId, screenshotKey } from '../Utils/ScreenshotUtils';
import {
  findSourceExcerpts,
  getBookmarkPlaybackStart,
  getExcerptBounds,
  getGameHighlightPadding,
  type BookmarkRange,
  type SourceExcerpt,
} from '../Utils/BookmarkUtils';
import { consumeEscape } from '../Utils/KeyboardUtils';
import { formatFrameTimecode, formatTime, timeStringToSeconds } from '../Utils/NumberUtils';
import { lastSegmentTime, readSegmentFrames } from '../Utils/SegmentFrames';
import { useSelectedVideo } from '../Context/SelectedVideoContext';
import type { LinkedMedia } from '../Context/SelectedVideoContext';
import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { useClipping } from '../Context/ClippingContext';
import { useSegments } from '../Context/SegmentsContext';
import { useUploads } from '../Context/UploadContext';
import { useModal } from '../Context/ModalContext';
import UploadModal from '../Components/UploadModal';
import type { LucideIcon, LucideProps } from 'lucide-react';
import { Icon } from 'lucide-react';
import { crosshair2Dot, soccerBall } from '@lucide/lab';
import {
  Trash2,
  Settings,
  SquarePlus,
  Bookmark as BookmarkIcon,
  BookmarkPlus,
  Clapperboard,
  HeartHandshake,
  Swords,
  Pause,
  Play,
  Upload,
  SkipBack,
  SkipForward,
  Skull,
  ZoomIn,
  ZoomOut,
  Headphones,
  Camera,
  History,
} from 'lucide-react';
import { Volume1, Volume2, VolumeX, Maximize, Minimize, Check } from 'lucide';
import { MorphIcon } from 'morphicons/react';
import SegmentCard from '../Components/SegmentCard';
import { useHoverIntent } from '../Hooks/useHoverIntent';
import AudioTrackMixer, { AUDIO_TRACK_MENU_CLASS } from '../Components/AudioTrackMixer';
import { hasCustomAudioMix, toggleTrackInMix } from '../Utils/AudioMixUtils';
import { useAudioTracks } from '../Hooks/useAudioTracks';
import { useNativeElementAudio } from '../Hooks/useNativeElementAudio';
import { useSpacePlayback } from '../Hooks/useSpacePlayback';
import { motion } from 'framer-motion';
import Button from '../Components/Button';
import LosslessCutButton from '../Components/LosslessCutButton';
import CopyFileButton from '../Components/CopyFileButton';
import DropdownChevron from '../Components/DropdownChevron';
import SourceMediaActions from '../Components/SourceMediaActions';
import MediaViewerActions from '../Components/MediaViewerActions';
import InlineRenameInput from '../Components/InlineRenameInput';
import MediaInfoBar from '../Components/MediaInfoBar';
import { getContentGameIcon } from '../Utils/GameIconUtils';
import BookmarkMediaMenu from '../Components/BookmarkMediaMenu';
import BookmarkTrack from '../Components/BookmarkTrack';
import TimelineJumpButton from '../Components/TimelineJumpButton';
import { useDeleteConfirmation } from '../Hooks/useDeleteConfirmation';
import HevcExtensionWarning from '../Components/HevcExtensionWarning';
import WebcamOverlay from '../Components/WebcamOverlay';
import WebcamToggle from '../Components/WebcamToggle';
import MatchTooltip from '../Components/MatchTooltip';
import { formatMatchStat, getMatchImage, matchResultTextClass } from '../Utils/MatchUtils';

const timecodeWidth = 108;
const maxTimelineZoom = 1000;
const mediaTimeUnit = 0.000001; // Media timestamps have microsecond precision.

const Crosshair2Dot = React.forwardRef<SVGSVGElement, LucideProps>((props, ref) => (
  <Icon {...props} ref={ref} iconNode={crosshair2Dot} />
)) as LucideIcon;

const SoccerBall = React.forwardRef<SVGSVGElement, LucideProps>((props, ref) => (
  <Icon {...props} ref={ref} iconNode={soccerBall} />
)) as LucideIcon;

// Render waveform bars onto a canvas for a given pixel range [regionLeft, regionLeft + canvas.width).
// peaksMax is the loudest absolute peak in the whole clip; bars are scaled against it so
// the loudest moment fills the canvas height regardless of the recording's overall level.
function renderWaveformRegion(
  canvas: HTMLCanvasElement,
  peaks: number[],
  peaksMax: number,
  totalWidth: number,
  regionLeft: number,
) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#49515b';

  const columns = Math.floor(peaks.length / 2);
  if (columns === 0) return;
  const barWidth = totalWidth / columns;
  const denom = peaksMax > 0 ? peaksMax : 128;
  const maxBarHeight = height * 0.8;

  for (let px = 0; px < width; px++) {
    const worldX = regionLeft + px;
    const colStart = Math.max(0, Math.floor(worldX / barWidth));
    const colEnd = Math.min(columns, Math.ceil((worldX + 1) / barWidth));

    let maxAmp = 0;
    for (let i = colStart; i < colEnd; i++) {
      const amp = Math.max(Math.abs(peaks[i * 2]), Math.abs(peaks[i * 2 + 1]));
      if (amp > maxAmp) maxAmp = amp;
    }

    const amplitude = Math.min(1, maxAmp / denom);
    const barHeight = Math.max(1, amplitude * maxBarHeight);
    ctx.fillRect(px, height - barHeight, 1, barHeight);
  }
}

const PLAYBACK_SPEEDS = [0.25, 0.5, 1, 1.5, 2] as const;
const formatPlaybackRateLabel = (rate: number) => `${rate}x`;
const PLAYER_BUTTON_CLASS =
  'flex items-center justify-center p-1.5 rounded-full text-white/90 cursor-pointer transition-colors hover:text-white hover:bg-white/15 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent';

const DEFAULT_ICON_MAPPING: Record<BookmarkType, LucideIcon> = {
  Manual: BookmarkIcon,
  Kill: Crosshair2Dot,
  Goal: SoccerBall,
  Assist: HeartHandshake,
  Death: Skull,
  ReplaySaved: History,
  ScreenshotSaved: Camera,
  ClipSaved: Clapperboard,
};

const bookmarkMediaNames: Partial<Record<BookmarkType, string>> = {
  [BookmarkType.ReplaySaved]: 'Replay',
  [BookmarkType.ScreenshotSaved]: 'Screenshot',
  [BookmarkType.ClipSaved]: 'Clip',
};

function bookmarkLabel(type: BookmarkType): string {
  const media = bookmarkMediaNames[type];
  return media ? `${media} Saved` : type;
}

const GAME_ICON_OVERRIDES: Record<number, Partial<Record<BookmarkType, LucideIcon>>> = {
  115: { Kill: Swords }, // League of Legends
};

function getIconMapping(igdbId?: number): Record<BookmarkType, LucideIcon> {
  if (igdbId && GAME_ICON_OVERRIDES[igdbId]) {
    return { ...DEFAULT_ICON_MAPPING, ...GAME_ICON_OVERRIDES[igdbId] };
  }
  return DEFAULT_ICON_MAPPING;
}

const thumbnailAtTimeUrl = (videoPath: string, time: number) =>
  `${getThumbnailUrl(videoPath)}&time=${time}`;

const fetchThumbnailAtTime = async (videoPath: string, timeInSeconds: number): Promise<string> => {
  const response = await fetch(thumbnailAtTimeUrl(videoPath, timeInSeconds));

  if (!response.ok) {
    throw new Error(`Failed to fetch thumbnail: ${response.statusText}`);
  }

  const blob = await response.blob();
  return URL.createObjectURL(blob);
};

export default function VideoComponent({ video }: { video: Content }) {
  // Context hooks
  const settings = useSettings();
  const appState = useAppState();
  const patchContent = usePatchContent();
  const [renaming, setRenaming] = useState(false);
  const gameIcon = useMemo(
    () => getContentGameIcon(video, appState.gameList, settings.games, settings.loadGameArtwork),
    [video.game, video.igdbId, appState.gameList, settings.games, settings.loadGameArtwork],
  );
  const updateSettings = useSettingsUpdater();
  const { uploads } = useUploads();
  const { openModal, closeModal, isModalOpen } = useModal();
  const { videoRef, setSelectedVideo, playlist, resumePlayback, openLinkedMedia, goBack } =
    useSelectedVideo();

  // Skip items deleted since the list was opened
  const siblings = useMemo(() => {
    const byId = new Map(appState.content.map((c) => [c.id, c]));
    return playlist.map((id) => byId.get(id)).filter((c): c is Content => !!c);
  }, [playlist, appState.content]);
  const index = siblings.findIndex((c) => c.id === video.id);
  const prev = index > 0 ? siblings[index - 1] : null;
  const next = index >= 0 && index < siblings.length - 1 ? siblings[index + 1] : null;
  const hasPlaylist = settings.showVideoNavigation && siblings.length > 1 && index >= 0;

  // Shift+P / Shift+N, like YouTube playlists
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
        return;
      if (isModalOpen || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
      const key = e.key.toLowerCase();
      const goTo = key === 'p' ? prev : key === 'n' ? next : null;
      if (!goTo) return;
      e.preventDefault();
      setSelectedVideo(goTo);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [prev, next, isModalOpen, setSelectedVideo]);
  const confirmDelete = useDeleteConfirmation();
  const {
    segments,
    activeSegmentId,
    setActiveSegmentId,
    addSegment,
    updateSegment,
    setSegmentThumbnail,
    removeSegment,
    updateSegmentsArray,
    clearAllSegments,
  } = useSegments();
  const { clippingProgress } = useClipping();
  const cuttingThisSession = Object.values(clippingProgress).some(
    (job) =>
      job.operation === 'losslessCut' &&
      job.progress >= 0 &&
      job.segments[0]?.contentId === video.id,
  );
  const adjustedCut = segments.find(
    (seg) => seg.id === activeSegmentId && seg.contentId === video.id && seg.adjustedFrom,
  );
  const showClipTools =
    settings.showClipToolsOnClips ||
    video.type === 'Session' ||
    video.type === 'Buffer' ||
    !!adjustedCut;

  // Refs
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const playerContainerRef = useRef<HTMLDivElement>(null);
  const latestDraggedSegmentRef = useRef<Segment | null>(null);
  const pendingScrollRef = useRef<number | null>(null);
  const [timelineScroll, setTimelineScroll] = useState(0);
  const speedButtonRef = useRef<HTMLButtonElement | null>(null);
  const speedDropdownRef = useRef<HTMLDivElement | null>(null);
  const audioTracksDropdownRef = useRef<HTMLDivElement | null>(null);
  const waveformCanvasRef = useRef<HTMLCanvasElement>(null);
  const peaksRef = useRef<number[] | null>(null);
  const peaksMaxRef = useRef<number>(128);
  const waveformStateRef = useRef({ pixelsPerSecond: 0, duration: 0 });
  const waveformBufferRef = useRef({ regionLeft: 0, regionRight: 0 });
  const [waveformPercent, setWaveformPercent] = useState<number | null>(null);
  const [waveformVersion, setWaveformVersion] = useState(0);

  // Audio tracks
  const audioTracks = useAudioTracks(videoRef, video);
  // Single-track content (clips, default recordings): route the video element's own audio
  // through the native sink so Discord/OBS app-audio capture includes it.
  useNativeElementAudio(videoRef, video);
  const [showAudioTracks, setShowAudioTracks] = useState(false);
  const [timelineAudioMenu, setTimelineAudioMenu] = useState<{
    segId: number;
    x: number;
    y: number;
    flipUp: boolean;
    visible: boolean;
  } | null>(null);

  // Video state
  // Seed duration from content metadata so the timeline and waveform render
  // immediately; the video element refines it on loadedmetadata.
  const metadataDuration = useMemo(() => {
    const seconds = timeStringToSeconds(video.duration);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  }, [video.duration]);
  const [duration, setDuration] = useState(metadataDuration);
  const requestedTime = Math.max(0, resumePlayback?.time || 0);
  const [currentTime, setCurrentTime] = useState(() =>
    Math.min(requestedTime, metadataDuration || Infinity),
  );
  useEffect(() => {
    setDuration(metadataDuration);
  }, [video.id, metadataDuration]);
  const timelineFrameRate = settings.frameRate || 60;
  const [zoom, setZoom] = useState(1);
  const wheelZoomRef = useRef(1);

  // Scale and pan state for zooming into the video element itself
  const [videoScale, setVideoScale] = useState(1);
  const [videoTranslate, setVideoTranslate] = useState({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState(false);
  const [videoUndecodable, setVideoUndecodable] = useState(false);
  useEffect(() => setVideoUndecodable(false), [video.filePath]);
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const videoPanStartRef = useRef<{ x: number; y: number } | null>(null);
  const panMovedRef = useRef(false);
  const videoScaleRef = useRef<number>(videoScale);

  useEffect(() => {
    videoScaleRef.current = videoScale;
  }, [videoScale]);

  // Close speed menu when clicking outside or pressing Escape
  useEffect(() => {
    if (!showSpeedMenu) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (!speedDropdownRef.current?.contains(event.target as Node)) {
        // A click on the video dismisses the menu before it reaches the playback handler.
        if (event.target === videoRef.current) event.stopPropagation();
        setShowSpeedMenu(false);
        speedButtonRef.current?.blur();
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (consumeEscape(event)) {
        setShowSpeedMenu(false);
        speedButtonRef.current?.blur();
      }
    };

    document.addEventListener('click', handleClickOutside, true);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('click', handleClickOutside, true);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [showSpeedMenu]);

  // Close audio track menu when clicking outside or pressing Escape
  useEffect(() => {
    if (!showAudioTracks) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (!audioTracksDropdownRef.current?.contains(event.target as Node)) {
        setShowAudioTracks(false);
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (consumeEscape(event)) setShowAudioTracks(false);
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [showAudioTracks]);

  // Close timeline audio menu when clicking outside
  useEffect(() => {
    if (!timelineAudioMenu?.visible) return;
    const handleClickOutside = () =>
      setTimelineAudioMenu((prev) => (prev ? { ...prev, visible: false } : null));
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [timelineAudioMenu?.visible]);

  // Clamp translation so the video remains at least partially visible
  const clampTranslate = (t: { x: number; y: number }) => {
    const el = playerContainerRef.current;
    const vid = videoRef.current;
    if (!el || !vid) return t;
    const vw = el.clientWidth;
    const vh = el.clientHeight;
    const sw = vid.clientWidth * videoScaleRef.current;
    const sh = vid.clientHeight * videoScaleRef.current;

    // Horizontal clamp: if video wider than container, allow panning between left and right edges.
    // Otherwise center horizontally.
    let minX: number;
    let maxX: number;
    if (sw > vw) {
      minX = vw - sw; // video right edge aligns with container right
      maxX = 0; // video left edge aligns with container left
    } else {
      // center
      minX = maxX = (vw - sw) / 2;
    }

    // Vertical clamp: enforce the requested rules.
    // - when panning down, if top of video moves below top of parent, clip to top (y <= 0)
    // - when panning up, if bottom of video moves above bottom of parent, clip to bottom (y >= vh - sh)
    let minY: number;
    let maxY: number;
    if (sh > vh) {
      minY = vh - sh; // bottom of video aligned with bottom of parent
      maxY = 0; // top of video aligned with top of parent
    } else {
      // center vertically
      minY = maxY = (vh - sh) / 2;
    }

    return {
      x: Math.max(minX, Math.min(maxX, t.x)),
      y: Math.max(minY, Math.min(maxY, t.y)),
    };
  };

  const clampVideoScale = (s: number) => Math.min(Math.max(s, 1), 4);

  // Change video scale, optionally focusing on a specific point, otherwise center
  const applyVideoScale = (desiredScale: number, focusPoint?: { x: number; y: number }) => {
    const videoEl = videoRef.current;
    if (!videoEl) return;

    const previousScale = videoScaleRef.current || 1;
    const nextScale = clampVideoScale(desiredScale);
    if (previousScale === nextScale) return;

    const cx = focusPoint?.x ?? videoEl.clientWidth / 2;
    const cy = focusPoint?.y ?? videoEl.clientHeight / 2;
    const ratio = nextScale / previousScale;

    videoScaleRef.current = nextScale;
    setVideoScale(nextScale);
    setVideoTranslate((prev) => {
      if (nextScale === 1) {
        return { x: 0, y: 0 };
      }

      const x = prev.x - (cx - prev.x) * (ratio - 1);
      const y = prev.y - (cy - prev.y) * (ratio - 1);
      return clampTranslate({ x, y });
    });
  };

  // Wheel zooms toward the pointer; the focus point is in player container coordinates
  const onVideoWheel = (e: React.WheelEvent) => {
    const container = playerContainerRef.current;
    if (!container || e.deltaY === 0) return;
    const rect = container.getBoundingClientRect();
    const currentScale = videoScaleRef.current || 1;
    // Exponential so trackpads (many small deltas) and wheels (large steps) both feel smooth
    const factor = Math.exp(-e.deltaY * 0.0015);
    applyVideoScale(currentScale * factor, { x: e.clientX - rect.left, y: e.clientY - rect.top });
  };

  // Container state
  const [containerWidth, setContainerWidth] = useState(0);
  const [isPlaying, setIsPlaying] = useState(resumePlayback ? !resumePlayback.paused : true);
  const initialSeekStarted = useRef(false);
  const [waitingForFrame, setWaitingForFrame] = useState(!!resumePlayback);
  const revealResumeFrame = (player: HTMLVideoElement) => {
    if (
      waitingForFrame &&
      initialSeekStarted.current &&
      !player.seeking &&
      player.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
    ) {
      setWaitingForFrame(false);
    }
  };
  const [selectedBookmarkId, setSelectedBookmarkId] = useState<number>();
  const [bookmarkMenu, setBookmarkMenu] = useState<{
    bookmark: Bookmark;
    trigger: HTMLElement;
  } | null>(null);
  const closeBookmarkMenu = useCallback(() => setBookmarkMenu(null), []);
  const [screenshotStatus, setScreenshotStatus] = useState<'saving' | 'saved' | 'error' | null>(
    null,
  );

  useEffect(() => {
    if (screenshotStatus !== 'saved' && screenshotStatus !== 'error') return;
    const timeout = window.setTimeout(() => setScreenshotStatus(null), 3200);
    return () => window.clearTimeout(timeout);
  }, [screenshotStatus]);
  const resumeAfterScrubRef = useRef(false);
  const scrubCandidateRef = useRef<number | null>(null);
  const [showNoSegmentsIndicator, setShowNoSegmentsIndicator] = useState(false);
  const [preparingClip, setPreparingClip] = useState(false);
  const [clipOutputMode, setClipOutputMode] = useState<'combined' | 'separate'>(() => {
    const saved = localStorage.getItem('segra-clip-output-mode');
    return saved === 'combined' ? 'combined' : 'separate';
  });
  const [volume, setVolume] = useState(() => {
    // Initialize volume from localStorage or default to 1
    const savedVolume = localStorage.getItem('segra-volume');
    return savedVolume ? parseFloat(savedVolume) : 1;
  });
  const [isMuted, setIsMuted] = useState(() => {
    // Initialize muted state from localStorage or default to false
    return localStorage.getItem('segra-muted') === 'true';
  });
  useEffect(() => {
    localStorage.setItem('segra-clip-output-mode', clipOutputMode);
  }, [clipOutputMode]);
  const [playbackRate, setPlaybackRate] = useState(() => {
    const saved = localStorage.getItem('segra-playbackRate');
    return saved ? parseFloat(saved) : 1;
  });
  // Byte ranges from before a bookmark edit may refer to a different MP4 index.
  const [fileRevision, setFileRevision] = useState(0);
  const pendingReload = useRef<{ time: number; paused: boolean } | null>(null);
  const reloadRewrittenVideo = useEffectEvent((event: Event) => {
    const { method, content } = (event as CustomEvent).detail;
    const player = videoRef.current;
    if (method !== 'VideoFileRewritten' || content.id !== video.id || !player) return;
    pendingReload.current ??= {
      time: player.readyState ? player.currentTime : currentTime,
      paused: player.readyState ? player.paused : !isPlaying,
    };
    setFileRevision((previous) => Math.max(Date.now(), previous + 1));
  });
  useEffect(() => {
    const onRewrite = (event: Event) => reloadRewrittenVideo(event);
    window.addEventListener('websocket-message', onRewrite);
    return () => window.removeEventListener('websocket-message', onRewrite);
  }, []);

  const handlePlayPause = useCallback(() => {
    const player = videoRef.current;
    if (!player) return;
    if (pendingReload.current) {
      pendingReload.current.paused = !pendingReload.current.paused;
      if (player.error) setFileRevision((previous) => Math.max(Date.now(), previous + 1));
      return;
    }
    if (player.paused) void player.play().catch(() => setIsPlaying(false));
    else player.pause();
  }, [videoRef]);
  const spaceBoosted = useSpacePlayback(videoRef, isModalOpen, handlePlayPause);

  useLayoutEffect(() => {
    const player = videoRef.current;
    if (!player) return;
    player.defaultPlaybackRate = playbackRate;
    player.playbackRate = spaceBoosted ? 2 : playbackRate;

    // Native rate changes update the preference. The temporary 2× never does.
    const onRateChange = () => {
      if (spaceBoosted || player.playbackRate === playbackRate) return;
      setPlaybackRate(player.playbackRate);
      localStorage.setItem('segra-playbackRate', player.playbackRate.toString());
    };
    player.addEventListener('ratechange', onRateChange);
    return () => player.removeEventListener('ratechange', onRateChange);
  }, [videoRef, spaceBoosted, playbackRate]);

  const [controlsVisible, setControlsVisible] = useState(false);
  // The player controls get out of the way while the webcam is dragged or resized
  const [webcamDragging, setWebcamDragging] = useState(false);
  const controlsVisibleRef = useRef(false);
  const cursorHiddenRef = useRef(false);
  const controlsHideTimeoutRef = useRef<number | null>(null);
  const isPointerOverControlsRef = useRef(false);
  const isMenuOpenRef = useRef(false);
  // Pointer moved off the controls onto the video, so the user is likely done with them
  const leftControlsRef = useRef(false);
  // Pointer has shown intent to use the player since it entered (stopped or reached the right controls)
  const pointerSettledRef = useRef(false);
  const settleAnchorRef = useRef<{ x: number; y: number } | null>(null);
  const settleTimeoutRef = useRef<number | null>(null);
  const pointerEntryRef = useRef<{ x: number; y: number } | null>(null);
  const hiddenMouseAnchorRef = useRef<{ x: number; y: number } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    controlsVisibleRef.current = controlsVisible;
    if (!controlsVisible) {
      leftControlsRef.current = false;
      setShowSpeedMenu(false);
      setShowAudioTracks(false);
      speedButtonRef.current?.blur();
    }
  }, [controlsVisible]);

  // Interaction state
  const [isDragging, setIsDragging] = useState(false);
  const [isInteracting, setIsInteracting] = useState(false);
  const [hoveredSegmentId, setHoveredSegmentId] = useState<number | null>(null);
  const segmentHover = useHoverIntent<number>(setHoveredSegmentId);
  const [dragState, setDragState] = useState<{ id: number | null; offset: number }>({
    id: null,
    offset: 0,
  });
  const dragCandidateRef = useRef<{ id: number; startClientX: number; offset: number } | null>(
    null,
  );
  const [resizingSegmentId, setResizingSegmentId] = useState<number | null>(null);
  const [resizeDirection, setResizeDirection] = useState<'start' | 'end' | null>(null);
  // Read at resize-end (the mouseup handler's effect doesn't depend on the state).
  const resizeDirectionRef = useRef<'start' | 'end' | null>(null);
  const resizeCandidateRef = useRef<{
    id: number;
    direction: 'start' | 'end';
    startClientX: number;
  } | null>(null);
  const resizePlaybackRef = useRef<{ wasPlaying: boolean; cursorTime: number } | null>(null);

  const videoWrapperClassName = [
    'block relative w-full',
    isFullscreen ? 'h-full' : 'rounded-lg overflow-hidden h-full',
  ]
    .filter(Boolean)
    .join(' ');

  // Computed values
  const basePixelsPerSecond = duration > 0 ? containerWidth / duration : 0;
  const pixelsPerSecond = basePixelsPerSecond * zoom;
  useEffect(() => {
    waveformStateRef.current.pixelsPerSecond = pixelsPerSecond;
    waveformStateRef.current.duration = duration;
  }, [pixelsPerSecond, duration]);

  // Make sure bookmarks are only shown when we have valid duration and zoom
  // Prevents weird positioning on initial load
  const bookmarksReady = duration > 0 && pixelsPerSecond > 0;
  const sortedSegments = useMemo(
    () => [...segments].sort((a, b) => a.startTime - b.startTime),
    [segments],
  );
  const totalSegmentsDuration = useMemo(
    () => segments.reduce((sum, s) => sum + Math.max(0, s.endTime - s.startTime), 0),
    [segments],
  );
  const segmentsRef = useRef(segments);
  useEffect(() => {
    segmentsRef.current = segments;
  }, [segments]);

  // Track in-flight thumbnail requests to avoid stale overwrites
  const thumbnailReqTokenRef = useRef<Map<number, number>>(new Map());

  // Refreshes the thumbnail for a segment without overwriting live fields
  const refreshSegmentThumbnail = async (segment: Segment): Promise<void> => {
    const id = segment.id;

    // Bump request token for this id
    const nextToken = (thumbnailReqTokenRef.current.get(id) ?? 0) + 1;
    thumbnailReqTokenRef.current.set(id, nextToken);

    try {
      const thumbnailUrl = await fetchThumbnailAtTime(segment.filePath, segment.startTime);

      // Only apply if this is the latest request for this segment
      if (thumbnailReqTokenRef.current.get(id) === nextToken) {
        setSegmentThumbnail(id, thumbnailUrl);
      } else {
        URL.revokeObjectURL(thumbnailUrl);
      }
    } catch {
      if (thumbnailReqTokenRef.current.get(id) === nextToken) {
        setSegmentThumbnail(id);
      }
    }
  };

  useEffect(() => {
    if (
      adjustedCut &&
      !adjustedCut.thumbnailDataUrl &&
      !thumbnailReqTokenRef.current.has(adjustedCut.id)
    ) {
      void refreshSegmentThumbnail(adjustedCut);
    }
  }, [adjustedCut]);

  // Initialize video metadata and setup keyboard controls
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;

    // Apply saved volume and muted state on load
    // When multi-track is active, the hook controls muting
    if (!audioTracks.isMultiTrack) {
      vid.volume = volume;
      vid.muted = isMuted;
    }

    const onLoadedMetadata = () => {
      setDuration(vid.duration);
    };

    const onPlay = () => setIsPlaying(true);
    const onPause = () => {
      if (!resumeAfterScrubRef.current) setIsPlaying(false);
    };
    const onVolumeChange = () => {
      if (vid) {
        // When multi-track audio is active, the video is muted by the hook
        if (audioTracks.isMultiTrack) return;

        setVolume(vid.volume);
        setIsMuted(vid.muted);

        // Save to localStorage when volume changes
        localStorage.setItem('segra-volume', vid.volume.toString());
        localStorage.setItem('segra-muted', vid.muted.toString());
      }
    };

    vid.addEventListener('loadedmetadata', onLoadedMetadata);
    vid.addEventListener('play', onPlay);
    vid.addEventListener('pause', onPause);
    vid.addEventListener('volumechange', onVolumeChange);

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const isTyping =
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        (target as any).isContentEditable;

      // F to toggle fullscreen overlay (unless typing)
      if ((e.key === 'f' || e.key === 'F') && !isTyping) {
        if (e.repeat) return;
        e.preventDefault();
        toggleFullscreen();
        return;
      }

      // Ctrl+Arrow: previous/next bookmark, like YouTube chapters
      if (e.ctrlKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !isTyping) {
        e.preventDefault();
        jumpToAdjacentBookmarkRef.current(e.key === 'ArrowLeft' ? -1 : 1);
        return;
      }

      // Arrow keys: seek 5s back/forward (allow holding)
      if ((e.key === 'ArrowLeft' || e.code === 'ArrowLeft') && !isTyping) {
        e.preventDefault();
        if (isFullscreen) showControlsTemporarily();
        skipTime(-5);
        return;
      }
      if ((e.key === 'ArrowRight' || e.code === 'ArrowRight') && !isTyping) {
        e.preventDefault();
        if (isFullscreen) showControlsTemporarily();
        skipTime(5);
        return;
      }

      // Volume up/down (5% steps, allow holding)
      if ((e.key === 'ArrowUp' || e.code === 'ArrowUp') && !isTyping) {
        e.preventDefault();
        setPlayerVolume(volume + 0.05);
        showControlsTemporarily();
        return;
      }
      if ((e.key === 'ArrowDown' || e.code === 'ArrowDown') && !isTyping) {
        e.preventDefault();
        setPlayerVolume(volume - 0.05);
        showControlsTemporarily();
        return;
      }

      // Mute/unmute
      if ((e.key === 'm' || e.key === 'M') && !isTyping) {
        e.preventDefault();
        toggleMute();
        showControlsTemporarily();
        return;
      }

      // YouTube-style shortcuts
      if (!isTyping && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const key = e.key.toLowerCase();
        const vidEl = videoRef.current;

        if (key === 'k') {
          if (isModalOpen || target.closest?.('dialog')) return;
          e.preventDefault();
          if (!e.repeat) handlePlayPause();
          return;
        }
        if (key === 'j' || key === 'l') {
          e.preventDefault();
          if (isFullscreen) showControlsTemporarily();
          skipTime(key === 'j' ? -10 : 10);
          return;
        }
        if ((e.key === ',' || e.key === '.' || e.key === ';') && vidEl) {
          e.preventDefault();
          vidEl.pause();
          skipTime((e.key === ',' ? -1 : 1) / timelineFrameRate);
          return;
        }
        if (e.key === '<' || e.key === '>') {
          e.preventDefault();
          const index = PLAYBACK_SPEEDS.findIndex((s) => s >= playbackRate);
          const next = index + (e.key === '<' ? -1 : 1);
          if (next >= 0 && next < PLAYBACK_SPEEDS.length) {
            setPlaybackRateForPlayer(PLAYBACK_SPEEDS[next]);
          }
          showControlsTemporarily();
          return;
        }
        if (/^[0-9]$/.test(e.key) && vidEl && vidEl.duration) {
          e.preventDefault();
          skipTime(vidEl.duration * (Number(e.key) / 10) - vidEl.currentTime);
          if (isFullscreen) showControlsTemporarily();
          return;
        }
        if ((e.key === 'Home' || e.key === 'End') && vidEl && vidEl.duration) {
          e.preventDefault();
          skipTime(e.key === 'Home' ? -vidEl.currentTime : vidEl.duration);
          if (isFullscreen) showControlsTemporarily();
          return;
        }
      }
    };

    const keyOptions: AddEventListenerOptions & EventListenerOptions = { capture: true };
    window.addEventListener('keydown', handleKeyDown, keyOptions);

    return () => {
      vid.removeEventListener('loadedmetadata', onLoadedMetadata);
      vid.removeEventListener('play', onPlay);
      vid.removeEventListener('pause', onPause);
      vid.removeEventListener('volumechange', onVolumeChange);
      window.removeEventListener('keydown', handleKeyDown, keyOptions as any);
    };
  }, [
    volume,
    isMuted,
    isFullscreen,
    audioTracks.isMultiTrack,
    playbackRate,
    timelineFrameRate,
    isModalOpen,
    videoRef,
  ]);

  // Per-segment audio override state, kept in refs for the rAF loop below.
  // `segmentsDirtyRef` is separate from the id ref because `null` is already
  // the valid "no active segment" id, so id comparison alone can't detect a
  // segment deletion when the deleted one was active.
  const activeSegmentIdRef = useRef<number | null>(null);
  const segmentsDirtyRef = useRef<boolean>(true);
  const audioTracksRef = useRef(audioTracks);
  useLayoutEffect(() => {
    audioTracksRef.current = audioTracks;
  });

  useEffect(() => {
    segmentsDirtyRef.current = true;
  }, [segments]);

  // Clean up overrides when multi-track is deactivated
  useEffect(() => {
    if (audioTracks.isMultiTrack) {
      // Sync master mute/volume from saved state when entering multi-track
      audioTracks.setMasterMuted(localStorage.getItem('segra-muted') === 'true');
      const savedVol = localStorage.getItem('segra-volume');
      audioTracks.setMasterVolume(savedVol ? parseFloat(savedVol) : 1);
    } else {
      audioTracks.setMuteOverride(null);
      audioTracks.setVolumeOverride(null);
    }
  }, [
    audioTracks.isMultiTrack,
    audioTracks.setMasterMuted,
    audioTracks.setMuteOverride,
    audioTracks.setVolumeOverride,
  ]);

  const playbackSegmentId = useRef<number | null>(null);
  const trackSegmentAtPlayhead = useEffectEvent((player: HTMLVideoElement) => {
    playbackSegmentId.current = null;
    if (!settings.pauseAtSegmentEnd || player.paused) return;

    const time = player.currentTime;
    const containing = segments.filter(
      (s) =>
        s.contentId === video.id &&
        s.startTime <= time &&
        // A new play from the parked frame must be able to cross the cut.
        time < s.endTime - 2 * mediaTimeUnit,
    );
    const segment = containing.find((s) => s.id === activeSegmentId) ?? containing[0];
    playbackSegmentId.current = segment?.id ?? null;
  });

  const checkSegmentEnd = useEffectEvent((player: HTMLVideoElement) => {
    if (playbackSegmentId.current === null || player.seeking) return;
    const segment = segments.find((s) => s.id === playbackSegmentId.current);
    if (!segment || !settings.pauseAtSegmentEnd) {
      playbackSegmentId.current = null;
      return;
    }
    if (player.currentTime < segment.endTime || (player.paused && !player.ended)) return;
    playbackSegmentId.current = null;
    player.pause();
    // Seek just inside the exclusive cut, independent of the recording's frame rate.
    player.currentTime = lastSegmentTime(segment);
  });

  // Handle video playback time updates using requestAnimationFrame for smooth updates.
  // Also checks per-segment audio overrides each frame (cheap: one find + early return).
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;
    let rafId = 0;
    const tick = () => {
      checkSegmentEnd(vid);
      // While resizing a segment the video previews the dragged edge; the
      // playhead must not follow it.
      if (resizeDirectionRef.current == null && (!resumePlayback || initialSeekStarted.current)) {
        setCurrentTime(vid.currentTime);
      }

      // Per-segment audio mute/volume override
      const at = audioTracksRef.current;
      if (at.isMultiTrack) {
        const t = vid.currentTime;
        const segs = segmentsRef.current;
        const activeSeg = segs.find(
          (s) => s.contentId === video.id && t >= s.startTime && t <= s.endTime,
        );
        const activeId = activeSeg?.id ?? null;

        if (activeId !== activeSegmentIdRef.current || segmentsDirtyRef.current) {
          activeSegmentIdRef.current = activeId;
          segmentsDirtyRef.current = false;
          if (activeSeg) {
            at.setMuteOverride(activeSeg.mutedAudioTracks ?? []);
            at.setVolumeOverride(activeSeg.audioTrackVolumes ?? null);
          } else {
            at.setMuteOverride(null);
            at.setVolumeOverride(null);
          }
        }
      }

      if (!vid.paused && !vid.ended) {
        rafId = requestAnimationFrame(tick);
      }
    };
    const onPlay = () => {
      trackSegmentAtPlayhead(vid);
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(tick);
    };
    const onPause = () => {
      cancelAnimationFrame(rafId);
    };
    const onSeeking = () => trackSegmentAtPlayhead(vid);
    // Also catch the natural media end and playback while the window is hidden.
    const onTimeUpdate = () => checkSegmentEnd(vid);
    vid.addEventListener('play', onPlay);
    vid.addEventListener('pause', onPause);
    vid.addEventListener('seeking', onSeeking);
    vid.addEventListener('timeupdate', onTimeUpdate);
    if (!vid.paused) onPlay();
    return () => {
      vid.removeEventListener('play', onPlay);
      vid.removeEventListener('pause', onPause);
      vid.removeEventListener('seeking', onSeeking);
      vid.removeEventListener('timeupdate', onTimeUpdate);
      cancelAnimationFrame(rafId);
    };
  }, []);

  // The sidebar and segment controls can resize the ruler without resizing the window.
  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current!;
    const measure = () => setContainerWidth(scroller.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);

    const preventPageZoom = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
      }
    };

    window.addEventListener('wheel', preventPageZoom, { passive: false });

    return () => {
      observer.disconnect();
      window.removeEventListener('wheel', preventPageZoom);
    };
  }, []);

  const hideCursor = () => {
    cursorHiddenRef.current = true;
    if (playerContainerRef.current) {
      playerContainerRef.current.dataset.cursorHidden = '';
    }
  };

  const showCursor = () => {
    if (!cursorHiddenRef.current) return;
    cursorHiddenRef.current = false;
    if (playerContainerRef.current) {
      delete playerContainerRef.current.dataset.cursorHidden;
    }
  };

  const scheduleControlsHide = () => {
    if (controlsHideTimeoutRef.current) {
      clearTimeout(controlsHideTimeoutRef.current);
      controlsHideTimeoutRef.current = null;
    }
    if (isPointerOverControlsRef.current) return;
    controlsHideTimeoutRef.current = window.setTimeout(
      () => {
        controlsHideTimeoutRef.current = null;
        // Like native players, stay visible while paused
        if (isPointerOverControlsRef.current || videoRef.current?.paused) return;
        setControlsVisible(false);
        hideCursor();
      },
      isMenuOpenRef.current ? 6000 : leftControlsRef.current ? 500 : 1750,
    );
  };

  const showControlsTemporarily = () => {
    showCursor();
    setControlsVisible(true);
    scheduleControlsHide();
  };

  const clearSettleTimeout = () => {
    if (settleTimeoutRef.current) {
      clearTimeout(settleTimeoutRef.current);
      settleTimeoutRef.current = null;
    }
  };

  const settlePointer = () => {
    clearSettleTimeout();
    settleAnchorRef.current = null;
    pointerEntryRef.current = null;
    pointerSettledRef.current = true;
    hiddenMouseAnchorRef.current = null;
    showControlsTemporarily();
  };

  const handlePlayerMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    // Fullscreen has nothing to pass through to, and the resize fires a spurious mouseleave
    if (pointerSettledRef.current || isFullscreen) {
      // Ignore small jitter while the controls are hidden
      if (!controlsVisibleRef.current) {
        const anchor = hiddenMouseAnchorRef.current;
        if (!anchor) {
          hiddenMouseAnchorRef.current = { x: e.clientX, y: e.clientY };
          return;
        }
        if (Math.hypot(e.clientX - anchor.x, e.clientY - anchor.y) < 10) return;
      }
      hiddenMouseAnchorRef.current = null;
      showControlsTemporarily();
      return;
    }

    // Passing through (e.g. sidebar to timeline) should not reveal the controls
    const rect = e.currentTarget.getBoundingClientRect();
    if (e.clientY > rect.bottom - 56 && e.clientX > rect.right - rect.width * 0.4) {
      settlePointer();
      return;
    }

    // Entering low and heading flat to the right means the user is going for the right controls,
    // a steeper climb is more likely headed for the segment list
    const entry = pointerEntryRef.current;
    const lowBand = rect.bottom - rect.height * 0.25;
    if (!entry) {
      pointerEntryRef.current = { x: e.clientX, y: e.clientY };
    } else if (entry.y > lowBand && e.clientY > lowBand) {
      const dx = e.clientX - entry.x;
      const dy = e.clientY - entry.y;
      if (dx > 40 && dy <= 10 && -dy < dx * 0.35) {
        settlePointer();
        return;
      }
    }

    const anchor = settleAnchorRef.current;
    if (anchor && Math.hypot(e.clientX - anchor.x, e.clientY - anchor.y) < 6) return;
    settleAnchorRef.current = { x: e.clientX, y: e.clientY };
    clearSettleTimeout();
    settleTimeoutRef.current = window.setTimeout(settlePointer, 150);
  };

  const handlePlayerMouseLeave = () => {
    hiddenMouseAnchorRef.current = null;
    settleAnchorRef.current = null;
    pointerEntryRef.current = null;
    isPointerOverControlsRef.current = false;
    clearSettleTimeout();
    showCursor();
    if (controlsHideTimeoutRef.current) clearTimeout(controlsHideTimeoutRef.current);
    // Short grace so overshooting the edge and coming back does not flicker, longer with a menu open
    controlsHideTimeoutRef.current = window.setTimeout(
      () => {
        controlsHideTimeoutRef.current = null;
        pointerSettledRef.current = false;
        if (!videoRef.current?.paused) setControlsVisible(false);
      },
      isMenuOpenRef.current ? 1500 : 250,
    );
  };

  const handleControlsMouseEnter = () => {
    isPointerOverControlsRef.current = true;
    leftControlsRef.current = false;
    pointerSettledRef.current = true;
    clearSettleTimeout();
    if (controlsHideTimeoutRef.current) {
      clearTimeout(controlsHideTimeoutRef.current);
      controlsHideTimeoutRef.current = null;
    }

    showCursor();
    setControlsVisible(true);
  };

  const handleControlsMouseLeave = () => {
    isPointerOverControlsRef.current = false;
    leftControlsRef.current = true;
    showControlsTemporarily();
  };

  // Handle timeline zooming with mouse wheel
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const handleWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      if (duration <= 0 || containerWidth <= 0 || e.deltaY === 0) return;

      // Get container dimensions
      const rect = container.getBoundingClientRect();
      const cursorX = e.clientX - rect.left;
      const scrollLeft = pendingScrollRef.current ?? container.scrollLeft;

      // Calculate base pixels per second for time conversion
      const basePixelsPerSecond = containerWidth / duration;
      const oldPixelsPerSecond = basePixelsPerSecond * wheelZoomRef.current;

      // Calculate time at cursor position
      const timeAtCursor = (cursorX + scrollLeft) / oldPixelsPerSecond;

      // Calculate new zoom level
      const zoomFactor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
      const newZoom = Math.min(Math.max(wheelZoomRef.current * zoomFactor, 1), maxTimelineZoom);
      if (newZoom === wheelZoomRef.current) return;

      // Update zoom ref immediately
      wheelZoomRef.current = newZoom;

      // Calculate new scroll position based on cursor time point
      const newPixelsPerSecond = basePixelsPerSecond * newZoom;
      const newCursorPosition = timeAtCursor * newPixelsPerSecond;
      const newScrollLeft = newCursorPosition - cursorX;

      // Store scroll target — useLayoutEffect applies after React commits DOM
      pendingScrollRef.current = Math.max(
        0,
        Math.min(containerWidth * (newZoom - 1), newScrollLeft),
      );
      setZoom(newZoom);
    };

    const wheelEventOptions: AddEventListenerOptions = { passive: false };
    container.addEventListener('wheel', handleWheel, wheelEventOptions);

    return () => {
      container.removeEventListener('wheel', handleWheel, wheelEventOptions);
    };
  }, [duration, containerWidth]);

  const changeTimelineWindow = (start: number, scale: number) => {
    const container = scrollContainerRef.current;
    if (!container || !containerWidth || duration <= 0) return;
    const nextZoom = Math.max(1, Math.min(maxTimelineZoom, scale));
    const offset = start * containerWidth * nextZoom;
    wheelZoomRef.current = nextZoom;
    if (nextZoom === zoom) {
      pendingScrollRef.current = null;
      container.scrollLeft = offset;
      // Paint the pinned bookmarks at the same offset as the moving ruler.
      // Waiting for the scroll event exposes their old positions for a frame.
      flushSync(() => setTimelineScroll(container.scrollLeft));
      return;
    }
    pendingScrollRef.current = offset;
    setZoom(nextZoom);
  };

  // Apply pending scroll synchronously before browser paint
  useLayoutEffect(() => {
    if (pendingScrollRef.current !== null && scrollContainerRef.current) {
      scrollContainerRef.current.scrollLeft = pendingScrollRef.current;
      setTimelineScroll(scrollContainerRef.current.scrollLeft);
      pendingScrollRef.current = null;
    }
  }, [zoom]);

  // Video control functions
  const skipTime = (seconds: number) => {
    if (videoRef.current) {
      const newTime = videoRef.current.currentTime + seconds;
      const clamped = Math.max(0, Math.min(newTime, videoRef.current.duration));
      videoRef.current.currentTime = clamped;
      setCurrentTime(clamped);
    }
  };

  const setPlayerVolume = (vol: number) => {
    const target = Math.max(0, Math.min(1, vol));
    const el = videoRef.current;
    if (!el) {
      setVolume(target);
      return;
    }
    // Track the intended muted state locally; audioTracks.masterMuted is React state that
    // still holds the pre-update value within this synchronous call, so it can't be read back.
    let nextMuted: boolean;
    if (audioTracks.isMultiTrack) {
      // Route to master volume -- purely a preview control
      audioTracks.setMasterVolume(target);
      if (target === 0) {
        audioTracks.setMasterMuted(true);
        setIsMuted(true);
        nextMuted = true;
      } else {
        if (audioTracks.masterMuted) {
          audioTracks.setMasterMuted(false);
          setIsMuted(false);
        }
        nextMuted = false;
      }
    } else {
      el.volume = target;
      if (target === 0) {
        el.muted = true;
        setIsMuted(true);
      } else if (el.muted) {
        el.muted = false;
        setIsMuted(false);
      }
      nextMuted = el.muted;
    }
    setVolume(target);
    localStorage.setItem('segra-volume', target.toString());
    localStorage.setItem('segra-muted', nextMuted.toString());
  };

  // Pointer handlers for panning the video when zoomed
  const onVideoPointerDown = (e: React.PointerEvent) => {
    if (videoScaleRef.current <= 1) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    setIsPanning(true);
    // Reset pan-moved flag for this gesture
    panMovedRef.current = false;
    videoPanStartRef.current = { x: e.clientX - videoTranslate.x, y: e.clientY - videoTranslate.y };
  };

  const onVideoPointerMove = (e: React.PointerEvent) => {
    if (!isPanning || !videoPanStartRef.current) return;
    const start = videoPanStartRef.current;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    // If movement exceeds a small threshold, mark this gesture as a pan so we can suppress click
    if (Math.hypot(dx, dy) > 4) panMovedRef.current = true;
    setVideoTranslate((_prev) => clampTranslate({ x: dx, y: dy }));
  };

  const onVideoPointerUp = (e: React.PointerEvent) => {
    try {
      (e.target as Element).releasePointerCapture?.(e.pointerId);
    } catch {
      // ignore pointer release errors
    }
    setIsPanning(false);
    videoPanStartRef.current = null;
  };

  // Click handler for the video element which suppresses clicks that are actually pans
  const onVideoClick = (e: React.MouseEvent) => {
    if (panMovedRef.current) {
      // This click is the end of a pan gesture — ignore it and reset the flag
      panMovedRef.current = false;
      e.stopPropagation();
      return;
    }
    if (e.detail <= 1) handlePlayPause();
  };

  // Fullscreen controls: request browser fullscreen and ask backend for OS-level fullscreen
  const enterFullscreen = () => {
    setIsFullscreen(true);
    sendMessageToBackend('ToggleFullscreen', { enabled: true });
    pointerSettledRef.current = true;
    scheduleControlsHide();
  };

  const exitFullscreen = useCallback(() => {
    setIsFullscreen(false);
    sendMessageToBackend('ToggleFullscreen', { enabled: false });
  }, []);

  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (!consumeEscape(event)) return;
      // The copy and segment dropdowns can also be opened solely by keyboard focus.
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused.closest('.dropdown:focus-within')) {
        focused.blur();
        return;
      }
      if (isFullscreen) exitFullscreen();
      else goBack();
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [exitFullscreen, goBack, isFullscreen]);

  const toggleFullscreen = () => {
    if (isFullscreen) exitFullscreen();
    else enterFullscreen();
  };

  // Hide the cursor whenever the controls hide under it, not only after the hide timer
  useEffect(() => {
    if (!controlsVisible && playerContainerRef.current?.matches(':hover')) hideCursor();
  }, [controlsVisible, isFullscreen]);

  useEffect(() => {
    if (!isPlaying) showControlsTemporarily();
    else if (controlsVisibleRef.current) scheduleControlsHide();
  }, [isPlaying]);

  useEffect(() => {
    isMenuOpenRef.current = showSpeedMenu || showAudioTracks;
    if (controlsVisibleRef.current) scheduleControlsHide();
  }, [showSpeedMenu, showAudioTracks]);

  // Prevent page scrollbars while our overlay is active
  useEffect(() => {
    const el = document.documentElement;
    const body = document.body;
    if (isFullscreen) {
      el.style.overflow = 'hidden';
      body.style.overflow = 'hidden';
    } else {
      el.style.overflow = '';
      body.style.overflow = '';
    }
    setVideoTranslate({ x: 0, y: 0 });
    applyVideoScale(1);
    return () => {
      el.style.overflow = '';
      body.style.overflow = '';
    };
  }, [isFullscreen]);

  // Leave OS fullscreen when switching videos while fullscreen
  useEffect(() => {
    if (!isFullscreen) return;
    return () => sendMessageToBackend('ToggleFullscreen', { enabled: false });
  }, [isFullscreen]);

  // Handle clicks on the timeline to seek video
  const handleTimelineClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (isInteracting || !scrollContainerRef.current) return;
    const rect = scrollContainerRef.current.getBoundingClientRect();
    const clickPos = e.clientX - rect.left + scrollContainerRef.current.scrollLeft;
    const newTime = clickPos / pixelsPerSecond;
    const clampedTime = Math.max(0, Math.min(newTime, duration));
    setCurrentTime(clampedTime);
    if (videoRef.current) {
      videoRef.current.currentTime = clampedTime;
    }
  };

  // Handle timeline marker drag interactions
  const handleMarkerDragStart = (e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const vid = videoRef.current;
    if (vid && !vid.paused) {
      resumeAfterScrubRef.current = true;
      vid.pause();
    }
    setIsDragging(true);
    setIsInteracting(true);
  };

  const handleMarkerDrag = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isDragging || !scrollContainerRef.current) return;
    const rect = scrollContainerRef.current.getBoundingClientRect();
    const dragPos = e.clientX - rect.left + scrollContainerRef.current.scrollLeft;
    const newTime = dragPos / pixelsPerSecond;
    setCurrentTime(Math.max(0, Math.min(newTime, duration)));
    if (videoRef.current) {
      videoRef.current.currentTime = newTime;
    }
  };

  // Start scrubbing from empty timeline space once the press moves past the threshold
  const handleScrubCandidateMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const startX = scrubCandidateRef.current;
    if (startX === null || Math.abs(e.clientX - startX) <= 3) return;
    scrubCandidateRef.current = null;
    handleTimelineClick(e);
    handleMarkerDragStart(e);
  };

  const handleMarkerDragEnd = () => {
    scrubCandidateRef.current = null;
    if (resumeAfterScrubRef.current) {
      resumeAfterScrubRef.current = false;
      void videoRef.current?.play();
    }
    setIsDragging(false);
    setTimeout(() => setIsInteracting(false), 0);
  };

  useEffect(() => {
    document.body.classList.toggle('dragging-playhead', isDragging);
    return () => document.body.classList.remove('dragging-playhead');
  }, [isDragging]);

  // Generate major and minor tick marks for the timeline based on zoom level
  const { majorTicks, minorTicks } = useMemo(() => {
    const maxTicks = 10;
    const minTickSpacing = 50;
    const totalPixels = duration * pixelsPerSecond;
    let majorTickInterval = Math.ceil(duration / maxTicks);
    let approxTickSpacing = totalPixels / (duration / majorTickInterval);
    while (approxTickSpacing < minTickSpacing) {
      majorTickInterval *= 2;
      approxTickSpacing = totalPixels / (duration / majorTickInterval);
    }
    const majorTicks: number[] = [];
    for (let t = majorTickInterval; t < duration; t += majorTickInterval) {
      majorTicks.push(t);
    }
    const minorTicks: number[] = [];
    const minorTicksPerMajor = 9;
    const minorInterval = majorTickInterval / minorTicksPerMajor;
    for (let t = minorInterval; t < duration; t += minorInterval) {
      if (Math.abs(t % majorTickInterval) < 0.0001) continue;
      minorTicks.push(t);
    }
    return { majorTicks, minorTicks };
  }, [duration, pixelsPerSecond]);

  const drawCurrentFrame = (width?: number) => {
    const v = videoRef.current;
    if (!v || !v.videoWidth || !v.videoHeight || v.readyState < HTMLMediaElement.HAVE_CURRENT_DATA)
      return;

    const scale = Math.min(1, (width ?? v.videoWidth) / v.videoWidth);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(v.videoWidth * scale);
    canvas.height = Math.round(v.videoHeight * scale);
    const context = canvas.getContext('2d');
    if (!context) return;
    context.drawImage(v, 0, 0, canvas.width, canvas.height);
    return canvas;
  };

  // Grab a small copy of the current frame as an instant thumbnail.
  const captureCurrentFrame = (): string | undefined => {
    try {
      return drawCurrentFrame(480)?.toDataURL('image/jpeg', 0.7);
    } catch {
      return undefined;
    }
  };

  const saveFrameAsScreenshot = async () => {
    const v = videoRef.current;
    if (!v?.paused || v.seeking || screenshotStatus === 'saving') return;

    setScreenshotStatus('saving');
    try {
      const canvas = drawCurrentFrame();
      if (!canvas) throw new Error('No video frame available');
      const url = new URL('/api/screenshots', mediaOrigin);
      url.searchParams.set('game', video.game);
      url.searchParams.set('sourceVideoId', video.id);
      url.searchParams.set('frameTime', String(v.currentTime));
      const liveSnapshot = video.id.startsWith('live-');
      if (liveSnapshot) url.searchParams.set('livePath', video.filePath);
      const image = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/png'),
      );
      if (!image) throw new Error('Could not create PNG');

      const response = await fetch(url, { method: 'POST', body: image });
      if (!response.ok) throw new Error(`Screenshot save failed (${response.status})`);
      if (liveSnapshot) {
        // The back stack retains this snapshot even after its recording finishes or splits.
        const bookmark: Bookmark | null = await response.json();
        if (bookmark) video.bookmarks = [...video.bookmarks, bookmark];
      }
      setScreenshotStatus('saved');
    } catch (error) {
      console.error('Could not save screenshot:', error);
      setScreenshotStatus('error');
    }
  };

  // Add a new segment at the current video position
  const handleAddSegment = async () => {
    if (!videoRef.current || !Number.isFinite(duration) || duration <= 0) return;
    // Keep a new segment one tenth of the visible ruler, down to a single frame.
    const segmentDuration = Math.min(
      duration,
      Math.max(1 / timelineFrameRate, duration / zoom / 10),
    );
    const start = Math.min(currentTime, duration - segmentDuration);
    const end = Math.min(start + segmentDuration, duration);
    const instantThumbnail = start === currentTime ? captureCurrentFrame() : undefined;
    const previousSegment = [...segments].reverse().find((s) => s.contentId === video.id);

    const newSegment: Segment = {
      id: Date.now(),
      contentId: video.id,
      type: video.type,
      startTime: start,
      endTime: end,
      thumbnailDataUrl: instantThumbnail,
      isLoading: !instantThumbnail,
      fileName: video.fileName,
      filePath: video.filePath,
      game: video.game,
      title: video.title,
      igdbId: video.igdbId,
      mutedAudioTracks: previousSegment
        ? previousSegment.mutedAudioTracks
        : audioTracks.isMultiTrack
          ? [...audioTracks.mutedTracks]
          : undefined,
    };
    addSegment(newSegment);
    // The instant frame capture is good enough for the initial thumbnail, so
    // only fall back to ffmpeg generation if the capture failed. Later moves
    // and resizes regenerate via ffmpeg as usual.
    if (!instantThumbnail) {
      refreshSegmentThumbnail(newSegment);
    }
  };

  // Create a clip from current segments
  const handleCreateClip = async () => {
    if (preparingClip) return;
    if (segments.length === 0) {
      setShowNoSegmentsIndicator(true);
      setTimeout(() => setShowNoSegmentsIndicator(false), 1300);
      return;
    }

    // A cut reopened from its source saves on its own, including when other videos have drafts.
    const exporting = adjustedCut ? [adjustedCut] : segments;
    setPreparingClip(true);
    try {
      const frames = await readSegmentFrames(exporting);
      const params = {
        OutputMode: exporting.length === 1 ? 'combined' : clipOutputMode,
        Segments: exporting.map((s) => ({
          id: s.id,
          contentId: s.contentId,
          startTime: s.startTime,
          endTime: s.endTime,
          ...frames.get(s.id),
          mutedAudioTracks: s.mutedAudioTracks,
          audioTrackVolumes: s.audioTrackVolumes,
        })),
      };
      sendMessageToBackend('CreateClip', params);
    } finally {
      setPreparingClip(false);
    }
  };

  const handleLosslessCut = (deleteOriginal: boolean) => {
    const selected = segments.filter((s) => s.contentId === video.id);
    if (!selected.length) {
      setShowNoSegmentsIndicator(true);
      setTimeout(() => setShowNoSegmentsIndicator(false), 1300);
      return;
    }
    sendMessageToBackend('LosslessCut', {
      sourceId: video.id,
      ranges: selected.map((s) => ({
        id: s.id,
        start: s.startTime,
        end: Math.min(duration, s.endTime),
      })),
      deleteOriginal,
      separate: clipOutputMode === 'separate',
    });
  };

  const handleSegmentDrag = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!scrollContainerRef.current) return;
    // Grabbing a resize handle bubbles into the segment body and arms the drag
    // candidate too; don't let a resize turn into a drag.
    if (resizingSegmentId != null || resizeCandidateRef.current != null) return;
    if ((e.buttons & 1) !== 1 && dragState.id == null) return;
    const rect = scrollContainerRef.current.getBoundingClientRect();
    const dragPos = e.clientX - rect.left + scrollContainerRef.current.scrollLeft;
    const cursorTime = dragPos / pixelsPerSecond;

    // If no active drag, see if we should start due to threshold
    if (dragState.id == null) {
      const cand = dragCandidateRef.current;
      if (!cand) return;
      const delta = Math.abs(e.clientX - cand.startClientX);
      if (delta <= 3) return; // not enough movement yet
      setDragState({ id: cand.id, offset: cand.offset });
      setIsInteracting(true);
    }

    const activeId = dragState.id ?? dragCandidateRef.current?.id;
    const activeOffset =
      dragState.id != null ? dragState.offset : (dragCandidateRef.current?.offset ?? 0);
    if (activeId == null) return;
    const seg = segments.find((s) => s.id === activeId);
    if (seg) {
      const segLength = seg.endTime - seg.startTime;
      let newStart = cursorTime - activeOffset;
      newStart = Math.max(0, Math.min(newStart, duration - segLength));
      const updatedSegment = { ...seg, startTime: newStart, endTime: newStart + segLength };
      updateSegment(updatedSegment);
      latestDraggedSegmentRef.current = updatedSegment;
    }
  };

  const handleSegmentDragEnd = () => {
    const draggedId = dragState.id;
    setDragState({ id: null, offset: 0 });
    dragCandidateRef.current = null;
    setTimeout(() => setIsInteracting(false), 0);
    if (draggedId != null && latestDraggedSegmentRef.current) {
      const seg = latestDraggedSegmentRef.current;
      latestDraggedSegmentRef.current = null;
      void refreshSegmentThumbnail(seg);
    }
  };

  // Handle global mouse up events for drag operations
  useEffect(() => {
    const handleGlobalMouseUp = () => {
      handleMarkerDragEnd();
      if (dragState.id !== null) {
        handleSegmentDragEnd();
      }
      if (
        resizingSegmentId !== null ||
        resizeDirectionRef.current != null ||
        resizePlaybackRef.current != null
      ) {
        handleSegmentResizeEnd();
      }
      dragCandidateRef.current = null;
      resizeCandidateRef.current = null;
    };
    window.addEventListener('mouseup', handleGlobalMouseUp);
    return () => {
      window.removeEventListener('mouseup', handleGlobalMouseUp);
    };
  }, [dragState.id, resizingSegmentId]);

  // Start a potential drag on mousedown without blocking click-through
  const handleSegmentMouseDown = (e: React.MouseEvent<HTMLDivElement>, id: number) => {
    if (!scrollContainerRef.current) return;
    const rect = scrollContainerRef.current.getBoundingClientRect();
    const dragPos = e.clientX - rect.left + scrollContainerRef.current.scrollLeft;
    const cursorTime = dragPos / pixelsPerSecond;
    const seg = segments.find((s) => s.id === id);
    if (seg) {
      setActiveSegmentId(id);
      dragCandidateRef.current = {
        id,
        startClientX: e.clientX,
        offset: cursorTime - seg.startTime,
      };
    }
  };

  // Render a 3x-viewport buffer and position it; scrolling just moves the canvas
  const renderWaveformBuffer = useCallback(() => {
    const canvas = waveformCanvasRef.current;
    const peaks = peaksRef.current;
    const scroller = scrollContainerRef.current;
    if (!canvas || !peaks || peaks.length === 0 || !scroller) return;
    const { pixelsPerSecond: pps, duration: dur } = waveformStateRef.current;
    const totalWidth = dur * pps;
    const viewportWidth = scroller.clientWidth;
    const scrollLeft = scroller.scrollLeft;

    // Buffer: 3x viewport centered on current scroll, clamped to timeline bounds
    const bufferWidth = Math.min(viewportWidth * 3, Math.ceil(totalWidth));
    const regionLeft = Math.max(0, Math.floor(scrollLeft - viewportWidth));
    const regionRight = regionLeft + bufferWidth;

    if (canvas.width !== bufferWidth) canvas.width = bufferWidth;
    if (canvas.height !== 49) canvas.height = 49;

    canvas.style.left = `${regionLeft}px`;
    renderWaveformRegion(canvas, peaks, peaksMaxRef.current, totalWidth, regionLeft);
    waveformBufferRef.current = { regionLeft, regionRight };
  }, []);

  // Reposition canvas on scroll; only re-render if scrolled past buffer edges
  const updateWaveformScroll = useCallback(() => {
    const canvas = waveformCanvasRef.current;
    const scroller = scrollContainerRef.current;
    if (!canvas || !peaksRef.current?.length || !scroller) return;
    const scrollLeft = scroller.scrollLeft;
    const viewportWidth = scroller.clientWidth;
    const { regionLeft, regionRight } = waveformBufferRef.current;

    // If viewport is fully within the buffer, no redraw needed
    if (scrollLeft >= regionLeft && scrollLeft + viewportWidth <= regionRight) return;

    // Scrolled past buffer — re-render a new buffer region
    renderWaveformBuffer();
  }, [renderWaveformBuffer]);

  // Fetch waveform peaks data
  useEffect(() => {
    if (!settings.showAudioWaveformInTimeline) {
      peaksRef.current = null;
      return;
    }

    // A live session's waveform is still being generated; WaveformCreated triggers the fetch
    if (video.id.startsWith('live-') && waveformVersion === 0) return;

    let cancelled = false;
    const peaksUrl = getWaveformPath();
    fetch(peaksUrl)
      .then((response) => (response.ok ? response.json() : null))
      .then((peaksData) => {
        if (cancelled || !peaksData) return;
        const data: number[] = Array.isArray(peaksData?.data) ? peaksData.data : [];
        peaksRef.current = data;
        let maxAbs = 0;
        for (let i = 0; i < data.length; i++) {
          const v = data[i] < 0 ? -data[i] : data[i];
          if (v > maxAbs) maxAbs = v;
        }
        peaksMaxRef.current = maxAbs > 0 ? maxAbs : 128;
        const canvas = waveformCanvasRef.current;
        if (canvas) {
          requestAnimationFrame(renderWaveformBuffer);
        }
      })
      .catch((error: Error) => {
        console.error('Error loading audio peaks:', error);
      });

    return () => {
      cancelled = true;
      peaksRef.current = null;
    };
  }, [settings.showAudioWaveformInTimeline, renderWaveformBuffer, waveformVersion, video.id]);

  useEffect(() => {
    const handleMessage = (event: CustomEvent) => {
      const { method, content } = event.detail ?? {};
      if (content?.id !== video.id || content.type?.toLowerCase() !== video.type.toLowerCase())
        return;
      if (method === 'WaveformProgress') setWaveformPercent(content.percent ?? null);
      if (method === 'WaveformCreated') {
        setWaveformPercent(null);
        setWaveformVersion((v) => v + 1);
      }
    };

    setWaveformPercent(null);
    window.addEventListener('websocket-message', handleMessage as EventListener);
    sendMessageToBackend('GetWaveformProgress');
    return () => window.removeEventListener('websocket-message', handleMessage as EventListener);
  }, [video.id, video.type]);

  // Re-render waveform buffer when zoom changes
  useEffect(() => {
    if (!peaksRef.current?.length || pixelsPerSecond <= 0) return;
    waveformBufferRef.current = { regionLeft: 0, regionRight: 0 };
    const id = requestAnimationFrame(renderWaveformBuffer);
    return () => cancelAnimationFrame(id);
  }, [pixelsPerSecond, duration, renderWaveformBuffer]);

  // On scroll: check if buffer needs re-rendering (most scrolls are free)
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller || !settings.showAudioWaveformInTimeline) return;
    let rafId = 0;
    const onScroll = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(updateWaveformScroll);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(rafId);
    };
  }, [settings.showAudioWaveformInTimeline, updateWaveformScroll]);

  // Prepare to resize on drag (click-through on simple click)
  const handleResizeMouseDown = (
    e: React.MouseEvent<HTMLDivElement>,
    id: number,
    direction: 'start' | 'end',
  ) => {
    // Do not stop propagation so timeline click can still happen
    resizeCandidateRef.current = { id, direction, startClientX: e.clientX };
    // Freeze playback at the grab point so the cursor restore isn't drifted
    // by playback continuing before the drag threshold is crossed
    if (!resizePlaybackRef.current && videoRef.current) {
      const wasPlaying = !videoRef.current.paused;
      resizePlaybackRef.current = { wasPlaying, cursorTime: videoRef.current.currentTime };
      if (wasPlaying) videoRef.current.pause();
    }
  };

  const handleSegmentResize = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!scrollContainerRef.current) return;
    if ((e.buttons & 1) !== 1 && resizingSegmentId == null) return;
    const rect = scrollContainerRef.current.getBoundingClientRect();
    const pos = e.clientX - rect.left + scrollContainerRef.current.scrollLeft;
    const t = pos / pixelsPerSecond;
    // If no active resize yet, check if we should start (threshold)
    if (resizingSegmentId == null || !resizeDirection) {
      const cand = resizeCandidateRef.current;
      if (!cand) return;
      const delta = Math.abs(e.clientX - cand.startClientX);
      if (delta <= 3) return; // not enough movement
      setResizingSegmentId(cand.id);
      setResizeDirection(cand.direction);
      resizeDirectionRef.current = cand.direction;
      setIsInteracting(true);
    }

    const activeId = resizingSegmentId ?? resizeCandidateRef.current?.id ?? null;
    const activeDir = resizeDirection ?? resizeCandidateRef.current?.direction ?? null;
    if (activeId == null || !activeDir) return;
    const seg = segments.find((s) => s.id === activeId);
    if (!seg) return;

    let updatedSegment;
    if (activeDir === 'start') {
      const newStart = Math.max(0, Math.min(t, seg.endTime - 0.1));
      updatedSegment = { ...seg, startTime: newStart };
    } else {
      const newEnd = Math.min(duration, Math.max(t, seg.startTime + 0.1));
      updatedSegment = { ...seg, endTime: newEnd };
    }
    latestDraggedSegmentRef.current = updatedSegment;
    updateSegment(updatedSegment);

    // While resizing, preview the frame at the active edge; the playhead stays put
    const edgeTime = activeDir === 'start' ? updatedSegment.startTime : updatedSegment.endTime;
    if (videoRef.current) {
      videoRef.current.currentTime = Math.max(0, Math.min(edgeTime, duration));
    }
  };

  const handleSegmentResizeEnd = () => {
    const direction = resizeDirectionRef.current;
    resizeDirectionRef.current = null;
    setResizingSegmentId(null);
    setResizeDirection(null);
    resizeCandidateRef.current = null;
    setTimeout(() => setIsInteracting(false), 0);
    const seg = latestDraggedSegmentRef.current;
    latestDraggedSegmentRef.current = null;
    const playback = resizePlaybackRef.current;
    resizePlaybackRef.current = null;
    if (playback && videoRef.current) {
      if (direction === 'start' && seg) {
        // Moving the start edge lands the playhead on the new start
        const t = Math.max(0, Math.min(seg.startTime, duration));
        videoRef.current.currentTime = t;
        setCurrentTime(t);
      } else if (direction != null) {
        // Moving the end edge leaves the playhead where it was
        videoRef.current.currentTime = playback.cursorTime;
      }
      // No direction: simple click on a handle; the click-through seek decides
      if (playback.wasPlaying) {
        void videoRef.current.play();
      }
    }
    // Thumbnail is the start frame, so only refresh when the start edge moved.
    if (seg && direction === 'start') {
      void refreshSegmentThumbnail(seg);
    }
  };

  // Move segment card in the sidebar
  const moveCard = (dragIndex: number, hoverIndex: number) => {
    const newSegments = [...segments];
    const [removed] = newSegments.splice(dragIndex, 1);
    newSegments.splice(hoverIndex, 0, removed);
    updateSegmentsArray(newSegments);
  };

  // Get video source URL - use the filePath from metadata
  const getVideoPath = (): string => {
    // Start decoding at the linked position so a paused player never presents frame zero first.
    const start = requestedTime > 0 && Number.isFinite(requestedTime) ? `#t=${requestedTime}` : '';
    const url = getVideoPlaybackUrl(video.filePath, video.type, video.id);
    return fileRevision ? url + '&revision=' + fileRevision : url + start;
  };

  // Get audio waveform URL - waveforms are stored in AppData
  const getWaveformPath = (): string => {
    const waveformPath = `${appState.cacheFolder}/waveforms/${contentTypeToFolderName(video.type)}/${video.id}.peaks.json`;
    return `${getContentFileUrl(waveformPath)}&type=${video.type.toLowerCase()}`;
  };

  // Handle video upload operation
  const handleUpload = () => {
    // Ensure video is paused before opening upload modal
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
    }

    openModal(
      <UploadModal
        key={`${Math.random()}`}
        video={video}
        onClose={closeModal}
        onUpload={(title, description, visibility) => {
          const parameters = {
            Id: video.id,
            Title: title,
            Description: description,
            Visibility: visibility,
          };

          sendMessageToBackend('UploadContent', parameters);
        }}
      />,
    );
  };

  const [compressedFileCopied, setCompressedFileCopied] = useState(false);
  const [compressCopyProgress, setCompressCopyProgress] = useState<number | null>(null);

  const [copyMenuOpen, setCopyMenuOpen] = useState(false);
  const copyMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!copyMenuOpen) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (!copyMenuRef.current?.contains(e.target as Node)) setCopyMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (consumeEscape(e)) {
        setCopyMenuOpen(false);
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && copyMenuRef.current?.contains(focused))
          focused.blur();
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [copyMenuOpen]);

  const [segmentOptionsOpen, setSegmentOptionsOpen] = useState(false);
  const segmentOptionsRef = useRef<HTMLDivElement>(null);

  // The dropdown also stays visible via :focus-within, so closing drops focus too
  const closeSegmentOptions = () => {
    setSegmentOptionsOpen(false);
    (document.activeElement as HTMLElement | null)?.blur();
  };

  useEffect(() => {
    if (!segmentOptionsOpen) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (!segmentOptionsRef.current?.contains(e.target as Node)) setSegmentOptionsOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (consumeEscape(e)) closeSegmentOptions();
    };
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [segmentOptionsOpen]);

  // Last backend progress update plus its estimated speed (% per ms), used to
  // extrapolate between the sparse ffmpeg updates
  const compressRateRef = useRef<{ progress: number; time: number; rate: number } | null>(null);

  const handleCopyCompressed = (maxSizeMb: number) => {
    setCopyMenuOpen(false);
    // The dropdown also stays visible via :focus-within, so drop focus too
    (document.activeElement as HTMLElement | null)?.blur();
    if (compressCopyProgress !== null) return;
    // time 0 is fine: extrapolation contributes nothing while rate is 0
    compressRateRef.current = { progress: 0, time: 0, rate: 0 };
    setCompressCopyProgress(0);
    sendMessageToBackend('CopyCompressedFileToClipboard', {
      FilePath: video.filePath,
      MaxSizeMb: maxSizeMb,
    });
  };

  useEffect(() => {
    const handler = (event: CustomEvent<{ method: string; content: any }>) => {
      const { method, content } = event.detail;
      if (method !== 'ClipboardCompressionProgress' || content?.filePath !== video.filePath) return;
      if (content.status === 'compressing') {
        const progress = content.progress ?? 0;
        const now = performance.now();
        const prev = compressRateRef.current;
        const rate =
          prev && prev.time > 0 && progress > prev.progress && now > prev.time
            ? (progress - prev.progress) / (now - prev.time)
            : (prev?.rate ?? 0);
        compressRateRef.current = { progress, time: now, rate };
        setCompressCopyProgress(progress);
      } else {
        compressRateRef.current = null;
        setCompressCopyProgress(null);
        if (content.status === 'done') {
          setCompressedFileCopied(true);
          setTimeout(() => setCompressedFileCopied(false), 1500);
        }
      }
    };
    window.addEventListener('websocket-message', handler as EventListener);
    return () => window.removeEventListener('websocket-message', handler as EventListener);
  }, [video.filePath]);

  // Ease the shown percent toward the extrapolated progress: catches up fast
  // when far behind, keeps crawling between updates, never passes 99 early
  const [displayedCopyProgress, setDisplayedCopyProgress] = useState(0);
  useEffect(() => {
    if (compressCopyProgress === null) {
      setDisplayedCopyProgress(0);
      return;
    }
    let rafId = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = now - last;
      last = now;
      const known = compressRateRef.current;
      const target = known
        ? Math.min(99, known.progress + known.rate * (now - known.time))
        : compressCopyProgress;
      setDisplayedCopyProgress((shown) => {
        const gap = target - shown;
        if (gap <= 0) return shown;
        return Math.min(target, shown + Math.max(gap * (dt / 300), dt / 200));
      });
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [compressCopyProgress]);

  const copySizeOptions = [...(settings.copyCompressSizesMb ?? [])]
    .sort((a, b) => a - b)
    .filter((mb) => mb > 0 && mb * 1024 < video.fileSizeKb);

  const copyButtons = (
    <div className="join relative z-30">
      <CopyFileButton
        filePath={video.filePath}
        className="join-item"
        copied={compressedFileCopied}
      />
      {copySizeOptions.length > 0 && (
        <div
          ref={copyMenuRef}
          className={`dropdown dropdown-bottom dropdown-end ${copyMenuOpen ? 'dropdown-open' : ''}`}
        >
          <Button
            variant="primary"
            size="sm"
            className={`h-10 hover:text-accent join-item px-2 ${compressCopyProgress !== null ? 'pointer-events-none' : ''}`}
            aria-label="Copy as compressed file"
            aria-expanded={copyMenuOpen}
            onMouseDown={(e) => {
              e.preventDefault();
              if (compressCopyProgress !== null) return;
              setCopyMenuOpen((open) => !open);
            }}
          >
            <motion.span
              className="inline-flex items-center justify-center overflow-hidden"
              animate={{ width: compressCopyProgress !== null ? 30 : 16 }}
              transition={{ type: 'spring', stiffness: 300, damping: 25 }}
            >
              {compressCopyProgress !== null ? (
                <span className="text-xs tabular-nums whitespace-nowrap">
                  {String(Math.floor(displayedCopyProgress)).padStart(2, '0')}%
                </span>
              ) : (
                <DropdownChevron open={copyMenuOpen} />
              )}
            </motion.span>
          </Button>
          <ul
            tabIndex={0}
            className="dropdown-content menu bg-base-300 border border-base-400 rounded-lg z-[100] w-28 p-1 mt-1 shadow"
          >
            {copySizeOptions.map((mb) => (
              <li key={mb}>
                <button
                  className="text-gray-300 text-sm hover:text-primary"
                  onClick={() => handleCopyCompressed(mb)}
                >
                  {mb} MB
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );

  // Hidden types are stored so new bookmark types show by default
  const [selectedBookmarkTypes, setSelectedBookmarkTypes] = useState<Set<BookmarkType>>(() => {
    let hidden: string[] = [];
    try {
      hidden = JSON.parse(localStorage.getItem('segra-hidden-bookmark-types') ?? '[]');
    } catch {
      // ignore
    }
    return new Set(Object.values(BookmarkType).filter((type) => !hidden.includes(type)));
  });

  useEffect(() => {
    const hidden = Object.values(BookmarkType).filter((type) => !selectedBookmarkTypes.has(type));
    localStorage.setItem('segra-hidden-bookmark-types', JSON.stringify(hidden));
  }, [selectedBookmarkTypes]);

  const getBookmarkMedia = useMemo(() => {
    const media = new Map<string, LinkedMedia>();
    for (const video of appState.content) {
      if (video.type === 'Buffer' || video.type === 'Clip' || video.type === 'Highlight') {
        const type = video.type === 'Buffer' ? BookmarkType.ReplaySaved : BookmarkType.ClipSaved;
        media.set(`${type}:${video.id}`, { type: 'video', video });
      }
    }
    for (const screenshot of appState.screenshots) {
      const mediaId = getScreenshotMediaId(screenshot);
      if (mediaId) {
        media.set(`${BookmarkType.ScreenshotSaved}:${mediaId}`, {
          type: 'screenshot',
          screenshot,
        });
      }
    }
    return (bookmark: Bookmark) =>
      bookmark.mediaId ? media.get(`${bookmark.type}:${bookmark.mediaId}`) : undefined;
  }, [appState.content, appState.screenshots]);

  const screenshotPreviewUrl = useCallback(
    (bookmark: Bookmark) => {
      const media = getBookmarkMedia(bookmark);
      if (media?.type === 'screenshot') return getContentFileUrl(media.screenshot.filePath);
      return thumbnailAtTimeUrl(video.filePath, timeStringToSeconds(bookmark.time)) + '&width=320';
    },
    [getBookmarkMedia, video.filePath],
  );

  const timelineBookmarks = useMemo(() => {
    // Older releases wrote reverse links to highlights as ClipSaved bookmarks.
    const isTimelineBookmark = (b: Bookmark) => {
      const media = b.type === BookmarkType.ClipSaved ? getBookmarkMedia(b) : undefined;
      return !(media?.type === 'video' && media.video.type === 'Highlight');
    };
    const bookmarks = video.bookmarks.filter(isTimelineBookmark);
    if (!video.id.startsWith('live-')) return bookmarks;
    const recording = appState.recording;
    // The live snapshot on the Back stack can outlast the media it linked to.
    const snapshot = bookmarks.filter(
      (b) => !bookmarkMediaNames[b.type] || !b.mediaId || getBookmarkMedia(b),
    );
    const source =
      recording?.filePath === video.filePath
        ? recording
        : appState.content.find((c) => c.type === 'Session' && c.filePath === video.filePath);
    const ids = new Set(snapshot.map((b) => b.id));
    const added = source?.bookmarks?.filter(
      (b) =>
        (b.type === BookmarkType.ClipSaved ||
          b.type === BookmarkType.ScreenshotSaved ||
          b.type === BookmarkType.ReplaySaved) &&
        !ids.has(b.id) &&
        isTimelineBookmark(b) &&
        getBookmarkMedia(b) &&
        timeStringToSeconds(b.time) <= duration,
    );
    return added?.length ? [...snapshot, ...added] : snapshot;
  }, [
    video.id,
    video.filePath,
    video.bookmarks,
    appState.recording,
    appState.content,
    getBookmarkMedia,
    duration,
  ]);

  const availableBookmarkTypes = useMemo(() => {
    const order = [
      BookmarkType.Kill,
      BookmarkType.Goal,
      BookmarkType.Assist,
      BookmarkType.Death,
      BookmarkType.Manual,
      BookmarkType.ReplaySaved,
      BookmarkType.ScreenshotSaved,
      BookmarkType.ClipSaved,
    ];
    return order.filter((type) => timelineBookmarks.some((b) => b.type === type));
  }, [timelineBookmarks]);

  const filteredBookmarks = useMemo(() => {
    return timelineBookmarks.filter((bookmark) => selectedBookmarkTypes.has(bookmark.type));
  }, [timelineBookmarks, selectedBookmarkTypes]);

  const bookmarkRanges = useMemo(() => {
    const ranges = new Map<number, BookmarkRange>();
    const fallback = getGameHighlightPadding(video, settings);
    let cuts: SourceExcerpt[] | undefined = video.sourceExcerpts;
    const cutAt = (time: number) => {
      if (video.type === 'Session' && cuts) return getExcerptBounds(cuts, time);
      if (video.type !== 'Clip' && video.type !== 'Highlight') return;
      cuts ??= findSourceExcerpts(
        video.id,
        BookmarkType.ClipSaved,
        appState.content,
        appState.recording,
      );
      return getExcerptBounds(cuts, time);
    };
    for (const bookmark of filteredBookmarks) {
      const sourceTime = timeStringToSeconds(bookmark.time);
      if (!Number.isFinite(sourceTime) || sourceTime < 0) continue;
      const time = Math.min(sourceTime, duration);
      if (bookmark.type === BookmarkType.Kill || bookmark.type === BookmarkType.Goal) {
        const padding = bookmark.highlightPadding ?? fallback;
        const cut = cutAt(time);
        ranges.set(bookmark.id, {
          start: Math.max(cut?.start ?? 0, time - Math.max(0, padding.before)),
          end: Math.min(duration, cut?.end ?? duration, time + Math.max(0, padding.after)),
        });
        continue;
      }
      if (bookmark.type === BookmarkType.ClipSaved && bookmark.clipStart) {
        const start = timeStringToSeconds(bookmark.clipStart);
        if (start >= 0 && start <= time) ranges.set(bookmark.id, { start, end: time });
      }
      if (bookmark.type !== BookmarkType.ReplaySaved) continue;
      const media = getBookmarkMedia(bookmark);
      if (media?.type !== 'video' || !media.video.duration) continue;
      const length = timeStringToSeconds(media.video.duration);
      if (!Number.isFinite(length) || length <= 0) continue;
      let start = bookmark.clipStart
        ? timeStringToSeconds(bookmark.clipStart)
        : Math.max(0, sourceTime - length);
      if (bookmark.inherited) {
        const cut = cutAt(sourceTime);
        if (!cut) continue;
        start = Math.max(start, cut.start);
      }
      if (start <= time) ranges.set(bookmark.id, { start, end: time });
    }
    return ranges;
  }, [
    filteredBookmarks,
    getBookmarkMedia,
    video,
    settings,
    duration,
    appState.content,
    appState.recording,
  ]);

  const bookmarkIcons = useMemo(() => getIconMapping(video.igdbId), [video.igdbId]);
  const bookmarkStartTime = useCallback(
    (bookmark: Bookmark) => {
      const end = timeStringToSeconds(bookmark.time);
      return (
        bookmarkRanges.get(bookmark.id)?.start ??
        getBookmarkPlaybackStart(end, bookmark.type, video, settings)
      );
    },
    [bookmarkRanges, video, settings],
  );

  const seekToBookmark = useCallback(
    (bookmark: Bookmark) => {
      const seekTo = bookmarkStartTime(bookmark);
      const player = videoRef.current;
      if (player) player.currentTime = seekTo;
      setCurrentTime(seekTo);
    },
    [bookmarkStartTime, videoRef],
  );

  const selectBookmark = useCallback(
    (bookmark: Bookmark, trigger: HTMLElement) => {
      setSelectedBookmarkId(bookmark.id);
      seekToBookmark(bookmark);
      if (bookmarkMediaNames[bookmark.type]) {
        setBookmarkMenu({ bookmark, trigger });
      }
    },
    [seekToBookmark],
  );

  const linkedBookmarkMedia = bookmarkMenu && getBookmarkMedia(bookmarkMenu.bookmark);

  const openMedia = (media: LinkedMedia, startTime?: number) => {
    const player = videoRef.current;
    if (!player) return;

    if (media.type === 'screenshot' && video.type === 'Session') {
      const orderedKeys = timelineBookmarks
        .filter((b) => b.type === BookmarkType.ScreenshotSaved)
        .sort((a, b) => timeStringToSeconds(a.time) - timeStringToSeconds(b.time))
        .flatMap((b) => {
          const item = getBookmarkMedia(b);
          return item?.type === 'screenshot' ? [screenshotKey(item.screenshot)] : [];
        });
      media = { ...media, playlist: [...new Set(orderedKeys)] };
    }
    openLinkedMedia(media, { time: player.currentTime, paused: player.paused }, startTime);
    closeBookmarkMenu();
  };

  // Lets the backend keep a split session's original until the player leaves it
  useEffect(() => {
    sendMessageToBackend('VideoViewState', { FilePath: video.filePath, Open: true });
    return () => sendMessageToBackend('VideoViewState', { FilePath: video.filePath, Open: false });
  }, [video.filePath]);

  const matchRanges = useMemo(() => {
    const ranges = (video.matches ?? [])
      .map((match) => ({
        match,
        start: Math.max(0, timeStringToSeconds(match.startTime)),
        end: Math.min(duration, timeStringToSeconds(match.endTime)),
      }))
      .filter((range) => range.end > range.start);
    // A single match already shows on the video's card
    return ranges.length > 1 ? ranges : [];
  }, [video.matches, duration]);

  const seekToTime = useCallback(
    (time: number) => {
      setCurrentTime(time);
      if (videoRef.current) videoRef.current.currentTime = time;
    },
    [videoRef],
  );

  // Kept in a ref so the keyboard handler always sees the current bookmarks and filter
  const jumpToAdjacentBookmarkRef = useRef<(direction: 1 | -1) => void>(() => {});
  useLayoutEffect(() => {
    jumpToAdjacentBookmarkRef.current = (direction) => {
      const vid = videoRef.current;
      if (!vid) return;
      const starts = filteredBookmarks
        .map((bookmark) => ({ bookmark, start: bookmarkStartTime(bookmark) }))
        .sort((a, b) => a.start - b.start);
      // Previous treats the last second after a start as still being at that bookmark
      const target =
        direction === 1
          ? starts.find((s) => s.start > vid.currentTime + 0.25)
          : [...starts].reverse().find((s) => s.start < vid.currentTime - 1);
      if (!target) return;
      seekToBookmark(target.bookmark);
      if (isFullscreen) showControlsTemporarily();
    };
  });

  const toggleBookmarkType = (type: BookmarkType) => {
    setSelectedBookmarkTypes((prev) => {
      const newSet = new Set(prev);
      if (newSet.has(type)) {
        newSet.delete(type);
      } else {
        newSet.add(type);
      }
      return newSet;
    });
  };

  const handleAddBookmark = () => {
    if (!videoRef.current) return;

    const currentTimeInSeconds = videoRef.current.currentTime;
    // Format time as HH:MM:SS.mmm for consistency with backend
    const hours = Math.floor(currentTimeInSeconds / 3600);
    const minutes = Math.floor((currentTimeInSeconds % 3600) / 60);
    const seconds = Math.floor(currentTimeInSeconds % 60);
    const milliseconds = Math.floor((currentTimeInSeconds % 1) * 1000);

    const formattedTime = `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}.${milliseconds.toString().padStart(3, '0')}`;

    // Default to Manual bookmark type if not specified
    const bookmarkType = BookmarkType.Manual;

    // Generate a random ID between 1 and MAX_INT
    const bookmarkId = Math.floor(Math.random() * 2147483647) + 1;

    // Create a new bookmark object
    const newBookmark: Bookmark = {
      id: bookmarkId,
      type: bookmarkType,
      time: formattedTime,
    };

    // Add the bookmark to the video's bookmarks array
    video.bookmarks.push(newBookmark);

    // Force a re-render to show the new bookmark
    const bookmarks = [...video.bookmarks];
    video.bookmarks = bookmarks;

    // Send message to backend to add bookmark
    sendMessageToBackend('AddBookmark', {
      ContentId: video.id,
      Type: bookmarkType,
      Time: formattedTime,
      Id: bookmarkId,
    });
  };

  const handleDeleteBookmark = useCallback(
    (bookmarkId: number) => {
      closeBookmarkMenu();
      // Find the bookmark in the video's bookmarks array
      const bookmarkIndex = video.bookmarks.findIndex((b) => b.id === bookmarkId);

      if (bookmarkIndex !== -1) {
        const bookmark = video.bookmarks[bookmarkIndex];
        confirmDelete({
          title: 'Delete bookmark?',
          description: `Delete the ${bookmark.type.toLowerCase()} bookmark at ${bookmark.time}? This action cannot be undone.`,
          onConfirm: () => {
            video.bookmarks.splice(bookmarkIndex, 1);

            const bookmarks = [...video.bookmarks];
            video.bookmarks = bookmarks;

            sendMessageToBackend('DeleteBookmark', {
              ContentId: video.id,
              Id: bookmarkId,
            });
          },
        });
      }
    },
    [video, confirmDelete, closeBookmarkMenu],
  );

  const handleDeleteSegment = (segmentId: number) => {
    confirmDelete({
      title: 'Delete segment?',
      description: 'Remove this segment from the clip? This action cannot be undone.',
      onConfirm: () => removeSegment(segmentId),
    });
  };

  const handleClearSegments = () => {
    if (segments.length === 0) return;

    confirmDelete({
      title: 'Delete all segments?',
      description: `Remove all ${segments.length} ${segments.length === 1 ? 'segment' : 'segments'} from the clip? This action cannot be undone.`,
      confirmText: 'Delete all',
      onConfirm: clearAllSegments,
    });
  };

  // Handle volume change
  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newVolume = parseFloat(e.target.value);
    setPlayerVolume(newVolume);
  };

  // Toggle mute state
  const toggleMute = () => {
    if (videoRef.current) {
      if (audioTracks.isMultiTrack) {
        // Master mute for multi-track: silences all audio elements
        const newMuted = !audioTracks.masterMuted;
        audioTracks.setMasterMuted(newMuted);
        setIsMuted(newMuted);
        localStorage.setItem('segra-muted', newMuted.toString());
        return;
      }

      const newMutedState = !videoRef.current.muted;
      videoRef.current.muted = newMutedState;
      setIsMuted(newMutedState);
      localStorage.setItem('segra-muted', newMutedState.toString());
    }
  };

  const setPlaybackRateForPlayer = (rate: number) => {
    const r = Math.max(0.25, Math.min(2, rate));
    setPlaybackRate(r);
    localStorage.setItem('segra-playbackRate', r.toString());
  };

  return (
    <DndProvider backend={HTML5Backend}>
      {bookmarkMenu && (
        <BookmarkMediaMenu
          trigger={bookmarkMenu.trigger}
          openLabel={`Open ${bookmarkMediaNames[bookmarkMenu.bookmark.type]}`}
          canOpen={Boolean(linkedBookmarkMedia)}
          onOpen={() =>
            linkedBookmarkMedia && openMedia(linkedBookmarkMedia, bookmarkMenu.bookmark.clipOffset)
          }
          onClose={closeBookmarkMenu}
        />
      )}
      <div className="flex w-full h-full overflow-hidden bg-base-200" ref={containerRef}>
        <div className="@container flex flex-col flex-1 w-full h-full p-4 pb-3 overflow-hidden lg:w-3/4">
          <MediaInfoBar
            titleEditor={
              renaming ? (
                <InlineRenameInput
                  label={`Rename ${video.type.toLowerCase()}`}
                  initialValue={video.title || ''}
                  placeholder={video.game || 'Untitled'}
                  onSave={(title) => {
                    sendMessageToBackend('RenameContent', { Id: video.id, Title: title });
                    patchContent(video.id, { title });
                  }}
                  onClose={() => setRenaming(false)}
                />
              ) : undefined
            }
            title={video.title || video.game || 'Untitled'}
            createdAt={video.createdAt}
            recordedEnd={video.type === 'Clip' && !!video.exportedAt}
            fileSize={video.fileSize}
            filePath={video.filePath}
            game={video.game}
            gameIcon={gameIcon}
            onBack={goBack}
          >
            {!video.id.startsWith('live-') && (
              <MediaViewerActions
                media={video}
                onRename={() => setRenaming(true)}
                copyButton={copyButtons}
              >
                {video.type !== 'Session' && (
                  <SourceMediaActions
                    bookmarkType={
                      video.type === 'Buffer' ? BookmarkType.ReplaySaved : BookmarkType.ClipSaved
                    }
                    mediaId={video.id}
                    videoRef={videoRef}
                    clipTime={currentTime}
                    duration={duration}
                  />
                )}
              </MediaViewerActions>
            )}
          </MediaInfoBar>
          <div className="flex justify-center w-full mb-px aspect-video shrink min-h-0">
            <div
              className={`${isFullscreen ? 'fixed inset-0 z-50 w-screen h-screen overflow-hidden bg-black' : 'relative h-full max-w-full aspect-video overflow-hidden rounded-lg'}`}
              ref={playerContainerRef}
              data-bookmark-surface
              onMouseMove={handlePlayerMouseMove}
              onMouseDown={settlePointer}
              onMouseLeave={handlePlayerMouseLeave}
            >
              <div className={videoWrapperClassName}>
                <video
                  autoPlay={!fileRevision && !resumePlayback}
                  preload={fileRevision || resumePlayback ? 'auto' : undefined}
                  crossOrigin="anonymous"
                  className="w-full h-full object-contain"
                  src={getVideoPath()}
                  ref={videoRef}
                  onError={(e) => {
                    setWaitingForFrame(false);
                    setVideoUndecodable(
                      e.currentTarget.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
                    );
                  }}
                  onLoadedMetadata={(e) => {
                    const player = e.currentTarget;
                    setVideoUndecodable(player.videoWidth === 0);
                    const reload = pendingReload.current;
                    if (reload) {
                      pendingReload.current = null;
                      initialSeekStarted.current = true;
                      player.currentTime = Math.min(reload.time, player.duration);
                      player.playbackRate = spaceBoosted ? 2 : playbackRate;
                      if (!reload.paused) void player.play().catch(() => setIsPlaying(false));
                      else setIsPlaying(false);
                      revealResumeFrame(player);
                      return;
                    }
                    if (!resumePlayback || initialSeekStarted.current || !player.videoWidth) return;

                    const target = Math.min(requestedTime, player.duration);
                    initialSeekStarted.current = true;
                    if (player.currentTime !== target) player.currentTime = target;
                    setCurrentTime(target);
                    revealResumeFrame(player);
                    if (!resumePlayback.paused) {
                      void player.play().catch(() => setIsPlaying(false));
                    }
                  }}
                  onLoadedData={(e) => revealResumeFrame(e.currentTarget)}
                  onPlay={(e) => videoUndecodable && e.currentTarget.pause()}
                  onSeeked={(e) => {
                    revealResumeFrame(e.currentTarget);
                    if (e.currentTarget.paused && resizeDirectionRef.current == null) {
                      setCurrentTime(e.currentTarget.currentTime);
                    }
                  }}
                  onClick={onVideoClick}
                  onDoubleClick={(e) => e.preventDefault()}
                  onPointerDown={onVideoPointerDown}
                  onPointerMove={onVideoPointerMove}
                  onPointerUp={onVideoPointerUp}
                  onWheel={onVideoWheel}
                  style={{
                    backgroundColor: 'black',
                    objectFit: 'contain' as const,
                    transform: `translate(${videoTranslate.x}px, ${videoTranslate.y}px) scale(${videoScale})`,
                    transformOrigin: '0 0',
                    touchAction: videoScale > 1 ? 'none' : undefined,
                    cursor: videoScale > 1 ? (isPanning ? 'grabbing' : 'grab') : undefined,
                  }}
                />
                {video.webcam && !videoUndecodable && (
                  <WebcamOverlay
                    videoRef={videoRef}
                    videoId={video.id}
                    onDraggingChange={setWebcamDragging}
                    // One global layout for every video, the same one clips use
                    layer={{
                      ...video.webcam,
                      x: settings.webcamX,
                      y: settings.webcamY,
                      size: settings.webcamSize,
                    }}
                    transform={`translate(${videoTranslate.x}px, ${videoTranslate.y}px) scale(${videoScale})`}
                    scale={videoScale}
                    onChange={(x, y, size) =>
                      updateSettings({ webcamX: x, webcamY: y, webcamSize: size })
                    }
                  />
                )}
                {waitingForFrame && !videoUndecodable && (
                  <div
                    className="absolute inset-0 grid place-items-center bg-base-300"
                    role="status"
                    aria-label="Loading video"
                  >
                    <span className="loading loading-spinner" />
                    {resumePlayback?.previewUrl && (
                      <img
                        src={resumePlayback.previewUrl}
                        alt=""
                        className="absolute inset-0 h-full w-full object-contain"
                      />
                    )}
                  </div>
                )}
                {videoUndecodable && (
                  <HevcExtensionWarning variant="player" className="absolute inset-0 z-10 p-4" />
                )}
              </div>

              {spaceBoosted && (
                <span className="pointer-events-none absolute top-3 left-1/2 z-10 -translate-x-1/2 rounded-full bg-black/75 px-3 py-1 text-sm font-semibold text-white">
                  2×
                </span>
              )}

              <div
                className={`absolute inset-x-0 bottom-0 isolate flex flex-col px-3 pb-2 select-none transition-opacity duration-200 ${controlsVisible && !webcamDragging ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
                onMouseEnter={handleControlsMouseEnter}
                onMouseLeave={handleControlsMouseLeave}
              >
                <div
                  className={`absolute inset-x-0 bottom-0 h-28 -z-10 pointer-events-none bg-linear-to-t from-black/80 via-black/35 to-transparent ${isFullscreen ? '' : 'rounded-b-lg'}`}
                />
                <div className="relative">
                  <input
                    type="range"
                    min={0}
                    max={Math.max(0.01, duration)}
                    step={0.01}
                    value={Math.min(currentTime, duration)}
                    onChange={(e) => {
                      const t = parseFloat(e.target.value);
                      setCurrentTime(t);
                      if (videoRef.current) videoRef.current.currentTime = t;
                    }}
                    onPointerUp={(e) => (e.currentTarget as HTMLInputElement).blur()}
                    onMouseUp={(e) => (e.currentTarget as HTMLInputElement).blur()}
                    onTouchEnd={(e) => (e.currentTarget as HTMLInputElement).blur()}
                    className="player-seek relative z-10 w-full h-4 bg-center bg-no-repeat bg-[length:100%_3px] hover:bg-[length:100%_5px] transition-[background-size] duration-150 cursor-pointer"
                    style={{
                      backgroundImage: `linear-gradient(to right, var(--color-accent) calc(6px + ${Math.min(currentTime, duration) / Math.max(0.01, duration)} * (100% - 12px)), rgb(255 255 255 / 0.3) 0)`,
                    }}
                  />
                  {isFullscreen && settings.showBookmarksInFullscreen && duration > 0 && (
                    <BookmarkTrack
                      bookmarks={filteredBookmarks}
                      ranges={bookmarkRanges}
                      selectedBookmarkId={selectedBookmarkId}
                      duration={duration}
                      icons={bookmarkIcons}
                      label={bookmarkLabel}
                      screenshotPreviewUrl={screenshotPreviewUrl}
                      onSelect={selectBookmark}
                      onJump={controlsVisible && !webcamDragging ? seekToTime : undefined}
                      fullscreen
                    />
                  )}
                </div>

                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1">
                    <button
                      onClick={handlePlayPause}
                      className={PLAYER_BUTTON_CLASS}
                      aria-label={isPlaying ? 'Pause' : 'Play'}
                    >
                      {isPlaying ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5" />}
                    </button>

                    {hasPlaylist && (
                      <>
                        <button
                          type="button"
                          className={PLAYER_BUTTON_CLASS}
                          aria-label="Previous video"
                          title="Previous video (Shift+P)"
                          disabled={!prev}
                          onClick={() => prev && setSelectedVideo(prev)}
                        >
                          <SkipBack className="w-5 h-5" />
                        </button>
                        <button
                          type="button"
                          className={PLAYER_BUTTON_CLASS}
                          aria-label="Next video"
                          title="Next video (Shift+N)"
                          disabled={!next}
                          onClick={() => next && setSelectedVideo(next)}
                        >
                          <SkipForward className="w-5 h-5" />
                        </button>
                      </>
                    )}

                    <div className="flex items-center group">
                      <button
                        onClick={toggleMute}
                        className={PLAYER_BUTTON_CLASS}
                        aria-label={isMuted ? 'Unmute' : 'Mute'}
                      >
                        <MorphIcon
                          icon={
                            isMuted || volume === 0 ? VolumeX : volume < 0.3 ? Volume1 : Volume2
                          }
                          size={20}
                          spring="snappy"
                        />
                      </button>
                      <input
                        type="range"
                        min="0"
                        max="1"
                        step="0.02"
                        value={volume}
                        onChange={handleVolumeChange}
                        onPointerUp={(e) => (e.currentTarget as HTMLInputElement).blur()}
                        onMouseUp={(e) => (e.currentTarget as HTMLInputElement).blur()}
                        onTouchEnd={(e) => (e.currentTarget as HTMLInputElement).blur()}
                        className="w-0 ml-0 opacity-0 group-hover:w-20 group-hover:ml-2 group-hover:opacity-100 group-focus-within:w-20 group-focus-within:ml-2 group-focus-within:opacity-100 h-1 rounded-lg appearance-none cursor-pointer transition-all duration-200 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-2 [&::-webkit-slider-thumb]:h-2 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white [&::-moz-range-thumb]:w-2 [&::-moz-range-thumb]:h-2 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:bg-white [&::-moz-range-thumb]:border-0"
                        style={{
                          backgroundImage: `linear-gradient(to right, var(--color-accent) ${(isMuted ? 0 : volume) * 100}%, #4b5563 ${(isMuted ? 0 : volume) * 100}%)`,
                        }}
                      />
                    </div>

                    <span className="ml-2 text-xs tabular-nums text-white/90">
                      {formatTime(currentTime)} / {formatTime(duration)}
                    </span>
                  </div>

                  <div className="relative flex items-center gap-1">
                    <button
                      type="button"
                      className={PLAYER_BUTTON_CLASS}
                      aria-label="Save Frame as Screenshot"
                      title="Save Frame as Screenshot"
                      disabled={isPlaying || videoUndecodable || screenshotStatus === 'saving'}
                      onClick={saveFrameAsScreenshot}
                    >
                      {screenshotStatus === 'saved' ? (
                        <MorphIcon icon={Check} size={19} />
                      ) : (
                        <Camera size={19} />
                      )}
                    </button>
                    {screenshotStatus && (
                      <div
                        role="status"
                        className="pointer-events-none absolute right-0 bottom-full mb-2 whitespace-nowrap rounded-md bg-black/85 px-2 py-1 text-sm text-white"
                      >
                        {screenshotStatus === 'saving'
                          ? 'Saving screenshot…'
                          : screenshotStatus === 'saved'
                            ? 'Screenshot saved'
                            : 'Could not save screenshot'}
                      </div>
                    )}
                    {isFullscreen &&
                      settings.showBookmarksInFullscreen &&
                      availableBookmarkTypes.length > 0 && (
                        <div className="flex items-center pr-1 mr-1 border-r border-white/15">
                          {availableBookmarkTypes.map((type) => {
                            const isShown = selectedBookmarkTypes.has(type);
                            return (
                              <button
                                key={type}
                                onClick={() => toggleBookmarkType(type)}
                                className={`flex items-center justify-center p-1.5 rounded-full cursor-pointer transition-colors hover:bg-white/15 ${isShown ? 'text-accent' : 'text-white/40 hover:text-white/70'}`}
                                aria-label={`${bookmarkLabel(type)} bookmarks`}
                                aria-pressed={isShown}
                              >
                                {React.createElement(getIconMapping(video.igdbId)[type] || Skull, {
                                  className: 'w-5 h-5',
                                })}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    {video.webcam && (
                      <WebcamToggle
                        videoId={video.id}
                        savedHidden={video.webcam.hidden}
                        className={PLAYER_BUTTON_CLASS}
                      />
                    )}
                    {audioTracks.isMultiTrack && (
                      <div ref={audioTracksDropdownRef}>
                        <button
                          onClick={() => setShowAudioTracks(!showAudioTracks)}
                          className={`${PLAYER_BUTTON_CLASS} ${showAudioTracks ? 'text-white bg-white/15' : ''}`}
                          aria-label="Audio tracks"
                        >
                          <Headphones className="w-5 h-5" />
                        </button>
                        <div
                          className={`absolute bottom-full right-0 mb-7 z-50 transition-all duration-200 origin-bottom-right ${AUDIO_TRACK_MENU_CLASS} ${showAudioTracks ? 'opacity-100 translate-y-0 pointer-events-auto' : 'opacity-0 translate-y-2 pointer-events-none'}`}
                        >
                          <AudioTrackMixer
                            tracks={audioTracks.tracks.map((track) => ({
                              ...track,
                              type: video.audioTrackTypes?.[track.index],
                            }))}
                            mutedTracks={audioTracks.mutedTracks}
                            volumes={audioTracks.volumes}
                            onToggleMute={audioTracks.toggleTrackMute}
                            onVolumeChange={(index, volume, unmute) => {
                              audioTracks.setTrackVolume(index, volume);
                              if (unmute) audioTracks.toggleTrackMute(index);
                            }}
                          />
                        </div>
                      </div>
                    )}

                    <button
                      onClick={() => {
                        const current = videoScaleRef.current || 1;
                        applyVideoScale(current - 0.5);
                      }}
                      disabled={videoScale <= 1}
                      className={PLAYER_BUTTON_CLASS}
                      aria-label="Zoom out"
                    >
                      <ZoomOut className="w-5 h-5" />
                    </button>
                    <button
                      onClick={() => {
                        const current = videoScaleRef.current || 1;
                        applyVideoScale(current + 0.5);
                      }}
                      disabled={videoScale >= 4}
                      className={PLAYER_BUTTON_CLASS}
                      aria-label="Zoom in"
                    >
                      <ZoomIn className="w-5 h-5" />
                    </button>
                    <div className="relative" ref={speedDropdownRef}>
                      <button
                        ref={speedButtonRef}
                        type="button"
                        className="flex items-center justify-center w-8 h-8 text-[13px] font-semibold tracking-tight whitespace-nowrap rounded-full text-white/90 cursor-pointer transition-colors hover:text-white hover:bg-white/15"
                        aria-label="Change playback speed"
                        aria-haspopup="menu"
                        aria-expanded={showSpeedMenu}
                        onClick={() => {
                          if (showSpeedMenu) {
                            setShowSpeedMenu(false);
                            speedButtonRef.current?.blur();
                          } else {
                            setShowSpeedMenu(true);
                          }
                        }}
                      >
                        <span>{formatPlaybackRateLabel(playbackRate)}</span>
                      </button>
                      <div
                        className={`absolute right-0 bottom-full z-50 mb-2 p-1.5 rounded-xl border border-white/10 bg-black/80 backdrop-blur-md shadow-xl transition-all duration-200 ${showSpeedMenu ? 'opacity-100 translate-y-0 pointer-events-auto' : 'opacity-0 translate-y-2 pointer-events-none'}`}
                      >
                        <div className="flex flex-col">
                          {PLAYBACK_SPEEDS.map((speed) => {
                            const isActive = speed === playbackRate;
                            return (
                              <button
                                key={speed}
                                role="menuitemradio"
                                aria-checked={isActive}
                                onClick={() => {
                                  setPlaybackRateForPlayer(speed);
                                  setShowSpeedMenu(false);
                                  speedButtonRef.current?.blur();
                                }}
                                className={`flex w-full items-center justify-center px-4 py-1 rounded-lg cursor-pointer text-sm transition-colors ${isActive ? 'text-white font-semibold bg-white/15' : 'text-white/80 hover:text-white hover:bg-white/10'}`}
                              >
                                <span>{formatPlaybackRateLabel(speed)}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    <button
                      onClick={toggleFullscreen}
                      onPointerUp={(e) => e.currentTarget.blur()}
                      onMouseUp={(e) => e.currentTarget.blur()}
                      onTouchEnd={(e) => e.currentTarget.blur()}
                      className={PLAYER_BUTTON_CLASS}
                      aria-label={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
                    >
                      <MorphIcon
                        icon={isFullscreen ? Minimize : Maximize}
                        size={20}
                        spring="snappy"
                      />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
          {settings.showAudioWaveformInTimeline && waveformPercent !== null && (
            <div className="flex shrink-0 items-center gap-2 px-2 text-xs tabular-nums">
              <span>Preparing audio waveform {waveformPercent}%</span>
              <progress
                aria-label="Preparing audio waveform"
                className="progress progress-primary w-24"
                value={waveformPercent}
                max={100}
              />
            </div>
          )}
          <div
            className="relative mt-auto w-full pt-1 overflow-x-auto [scrollbar-width:none] overflow-y-hidden select-none shrink-0 timeline-wrapper"
            ref={scrollContainerRef}
            data-bookmark-surface
            onScroll={(e) => {
              const left = e.currentTarget.scrollLeft;
              if (left !== timelineScroll) flushSync(() => setTimelineScroll(left));
            }}
            onMouseMove={(e) => {
              handleSegmentDrag(e);
              handleSegmentResize(e);
              handleScrubCandidateMove(e);
              handleMarkerDrag(e);
            }}
          >
            <div
              className="ticks-container relative min-h-[42px]"
              onClick={handleTimelineClick}
              style={{
                width: `${duration * pixelsPerSecond}px`,
                minWidth: '100%',
                overflow: 'clip',
              }}
            >
              {bookmarksReady && (
                <BookmarkTrack
                  bookmarks={filteredBookmarks}
                  ranges={bookmarkRanges}
                  selectedBookmarkId={selectedBookmarkId}
                  timecodeLeft={timelineScroll}
                  timecodeWidth={timecodeWidth}
                  rulerWidth={duration * pixelsPerSecond}
                  viewportWidth={containerWidth}
                  duration={duration}
                  icons={bookmarkIcons}
                  label={bookmarkLabel}
                  screenshotPreviewUrl={screenshotPreviewUrl}
                  onSelect={selectBookmark}
                  onJump={isFullscreen || isInteracting ? undefined : seekToTime}
                  onDelete={handleDeleteBookmark}
                />
              )}
              {minorTicks.map((tickTime) => {
                if (tickTime >= duration) return null;
                const leftPos = tickTime * pixelsPerSecond;
                return (
                  <div
                    key={`minor-${tickTime}`}
                    className="absolute bottom-0 h-[6px] border-l border-white/20"
                    style={{
                      left: `${leftPos}px`,
                    }}
                  />
                );
              })}
              {majorTicks.map((tickTime) => {
                if (tickTime > duration) return null;
                const leftPos = tickTime * pixelsPerSecond;
                return (
                  <div
                    key={`major-${tickTime}`}
                    className="absolute inset-y-0 flex flex-col justify-end text-center text-white -translate-x-1/2 select-none whitespace-nowrap"
                    style={{
                      left: `${leftPos}px`,
                    }}
                  >
                    <span
                      style={{
                        visibility:
                          !filteredBookmarks.length && leftPos - timelineScroll < timecodeWidth + 16
                            ? 'hidden'
                            : undefined,
                      }}
                      className={`absolute left-1/2 -translate-x-1/2 text-xs ${bookmarksReady && filteredBookmarks.length ? 'top-0' : 'bottom-[13px]'}`}
                    >
                      {formatTime(tickTime)}
                    </span>
                    <div className="w-[2px] h-[10px] bg-white mx-auto" />
                  </div>
                );
              })}
              <div
                className={`pointer-events-none absolute inset-x-0 z-30 ${bookmarksReady && filteredBookmarks.length ? 'bottom-[12px]' : 'bottom-[10px]'}`}
              >
                <span
                  aria-label="Timeline timecode"
                  className="sticky left-0 block px-[7px] font-[Roboto,sans-serif] text-[16px] leading-[22px] font-medium tabular-nums text-[#2d8ceb]"
                  style={{ width: timecodeWidth }}
                >
                  {formatFrameTimecode(currentTime, timelineFrameRate)}
                </span>
              </div>
            </div>
            <div
              className="relative"
              style={{
                width: `${duration * pixelsPerSecond}px`,
                minWidth: '100%',
              }}
            >
              <div
                className="timeline-container bg-base-300 border border-base-400 rounded-lg relative h-[50px] w-full overflow-x-clip"
                onClick={handleTimelineClick}
                onMouseDown={(e) => {
                  if (e.button !== 0 || e.target !== e.currentTarget) return;
                  scrubCandidateRef.current = e.clientX;
                }}
              >
                {settings.showAudioWaveformInTimeline && (
                  <canvas
                    ref={waveformCanvasRef}
                    height={49}
                    className="absolute top-0 pointer-events-none"
                    style={{
                      height: '49px',
                      opacity: 0.6,
                    }}
                  />
                )}
                {sortedSegments.map((seg) => {
                  const left = seg.startTime * pixelsPerSecond;
                  const width = (seg.endTime - seg.startTime) * pixelsPerSecond;
                  const hidden = seg.contentId !== video.id;
                  const audioMenuOpen =
                    timelineAudioMenu?.segId === seg.id && timelineAudioMenu.visible;
                  const customMix = hasCustomAudioMix(seg.mutedAudioTracks, seg.audioTrackVolumes);
                  return (
                    <div
                      key={seg.id}
                      className={`absolute top-0 left-0 h-full cursor-move ${hidden ? 'hidden' : ''} transition-colors rounded-r-sm rounded-l-sm shadow-md
                                                bg-primary/20 border border-primary/20`}
                      style={{ left: `${left}px`, width: `${width}px` }}
                      onMouseEnter={(e) => segmentHover.enter(seg.id, e)}
                      onMouseMove={segmentHover.move}
                      onMouseLeave={segmentHover.leave}
                      onMouseDown={(e) => {
                        segmentHover.commit();
                        handleSegmentMouseDown(e, seg.id);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        handleDeleteSegment(seg.id);
                      }}
                    >
                      <div className="absolute left-0 top-0 h-full w-[3px] bg-accent/80 rounded-l-sm pointer-events-none" />
                      <div className="absolute right-0 top-0 h-full w-[3px] bg-accent/80 rounded-r-sm pointer-events-none" />

                      {audioTracks.isMultiTrack &&
                        video.audioTrackNames &&
                        video.audioTrackNames.length > 1 &&
                        width >= 36 && (
                          <button
                            className={`absolute top-[4px] right-[8px] flex items-center justify-center w-5 h-5 rounded-full z-10 pointer-events-auto cursor-pointer transition-[opacity,color,background-color] bg-black/60 backdrop-blur-sm hover:bg-black/80 ${audioMenuOpen || customMix ? 'text-accent' : 'text-white/80 hover:text-white'} ${hoveredSegmentId === seg.id || audioMenuOpen || customMix ? 'opacity-100' : 'opacity-0'}`}
                            aria-label="Segment audio"
                            onMouseDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (
                                timelineAudioMenu?.segId === seg.id &&
                                timelineAudioMenu.visible
                              ) {
                                setTimelineAudioMenu((prev) =>
                                  prev ? { ...prev, visible: false } : null,
                                );
                                return;
                              }
                              const rect = e.currentTarget.getBoundingClientRect();
                              const trackCount = video.audioTrackNames?.length ?? 0;
                              const estimatedHeight = 24 + trackCount * 32;
                              const fitsBelow =
                                rect.bottom + 4 + estimatedHeight <= window.innerHeight;
                              const top = fitsBelow
                                ? rect.bottom + 4
                                : Math.max(8, rect.top - 4 - estimatedHeight);
                              const next = {
                                segId: seg.id,
                                x: rect.left,
                                y: top,
                                flipUp: !fitsBelow,
                                visible: false,
                              };
                              setTimelineAudioMenu(next);
                              requestAnimationFrame(() =>
                                setTimelineAudioMenu((prev) =>
                                  prev ? { ...prev, visible: true } : null,
                                ),
                              );
                            }}
                          >
                            <Headphones className="w-3 h-3" />
                          </button>
                        )}

                      {(['start', 'end'] as const).map((edge) => {
                        const atStart = edge === 'start';
                        const time = atStart ? seg.startTime : seg.endTime;
                        const viewportX = time * pixelsPerSecond - timelineScroll;
                        const narrow = width < 25;
                        // Narrow segments share the space above the cut at the midpoint between their tips.
                        const halfGap = Math.max(0, (width - 1) / 2);
                        const directHit = narrow
                          ? 'pointer-events-none before:pointer-events-auto before:absolute before:inset-y-0 before:w-full before:left-[calc(var(--tip)+var(--hit-offset))] group-hover/edge:pointer-events-auto'
                          : '';
                        const side = atStart
                          ? narrow
                            ? '-left-[12px]'
                            : '-left-[8.5px]'
                          : narrow
                            ? '-right-[9px]'
                            : '-right-[8.5px]';
                        // Give both handles a target even when the segment is only a few pixels wide.
                        const vertical = narrow
                          ? atStart
                            ? 'top-0 h-1/2'
                            : 'bottom-0 h-1/2'
                          : 'inset-y-0';
                        // Bridge the lower grip to its button above the track on very short segments.
                        const aboveGrip =
                          narrow && !atStart
                            ? 'bottom-[200%] after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-6 group-hover/edge:after:pointer-events-auto'
                            : 'bottom-full';
                        return (
                          <div
                            key={edge}
                            data-segment-grip
                            className={`group/edge absolute z-20 w-5 cursor-col-resize hover:z-30 has-focus-visible:outline ${vertical} ${side}`}
                            onMouseDown={(e) => handleResizeMouseDown(e, seg.id, edge)}
                            aria-label={`Resize segment ${edge}`}
                          >
                            {!isInteracting && (
                              <TimelineJumpButton
                                label={`Go to segment ${edge}`}
                                viewportX={viewportX}
                                viewportWidth={containerWidth}
                                style={
                                  narrow
                                    ? ({
                                        '--hit-offset': `${atStart ? halfGap - 20 : -halfGap}px`,
                                      } as React.CSSProperties)
                                    : undefined
                                }
                                className={`left-1/2 h-4 opacity-0 group-hover/edge:opacity-100 ${directHit} ${aboveGrip}`}
                                onJump={() => {
                                  setActiveSegmentId(seg.id);
                                  seekToTime(time);
                                }}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
                {bookmarksReady && (
                  <div
                    className="absolute top-0 left-0 z-10 w-1 h-full -translate-x-1/2 rounded-sm shadow cursor-pointer marker bg-accent"
                    style={{ left: `${currentTime * pixelsPerSecond}px` }}
                    onMouseDown={handleMarkerDragStart}
                  />
                )}
              </div>
              {/* Drawn over the timeline from its outer edges, so the outlines sit on its border at any display scale */}
              {bookmarksReady && matchRanges.length > 0 && (
                <div className="absolute inset-0 pointer-events-none">
                  {matchRanges.map(({ match, start, end }, index) => {
                    const width = (end - start) * pixelsPerSecond;
                    const tone =
                      match.result === 'Win'
                        ? 'bg-success/[0.03] border-success/60'
                        : match.result === 'Loss'
                          ? 'bg-error/[0.03] border-error/60'
                          : 'bg-white/[0.02] border-white/25';
                    const score = formatMatchStat(match);
                    // Without a result the match is named by its position instead
                    const lead = match.result
                      ? score
                      : [`Match ${index + 1}`, score].filter(Boolean).join(' ');
                    const matchImage = getMatchImage(video.igdbId, match);
                    return (
                      <div
                        key={`match-${index}`}
                        className={`absolute top-0 h-full border rounded-md pointer-events-none ${tone}`}
                        style={{ left: `${start * pixelsPerSecond}px`, width: `${width}px` }}
                      >
                        {width >= 40 && (
                          <MatchTooltip
                            match={match}
                            image={matchImage}
                            className={`absolute top-1 left-1 flex items-center gap-1.5 h-5 max-w-[calc(100%-8px)] ${matchImage ? 'pl-0.5' : 'pl-1.5'} pr-1.5 rounded-sm bg-base-300/85 text-[10px] leading-none text-white/85 cursor-pointer pointer-events-auto hover:text-white`}
                            onClick={(e) => {
                              e.stopPropagation();
                              seekToTime(start);
                            }}
                          >
                            {matchImage && (
                              <img
                                src={matchImage.src}
                                alt=""
                                className={`h-4 ${matchImage.square ? 'w-4' : 'w-7'} shrink-0 rounded-[2px] object-cover`}
                                draggable={false}
                              />
                            )}
                            <span className="truncate">
                              {match.result && (
                                <span
                                  className={`font-semibold ${matchResultTextClass[match.result]}`}
                                >
                                  {match.result}
                                </span>
                              )}
                              {lead && (
                                <span className={match.result ? 'ml-1.5' : undefined}>{lead}</span>
                              )}
                            </span>
                          </MatchTooltip>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
          {timelineAudioMenu &&
            (() => {
              const menuSeg = segments.find((s) => s.id === timelineAudioMenu.segId);
              if (!menuSeg || !video.audioTrackNames) return null;
              const mutedTracks = menuSeg.mutedAudioTracks ?? [];
              const trackVolumes = menuSeg.audioTrackVolumes ?? {};
              const trackIndices = video.audioTrackNames.map((_, i) => i);
              const closeMenu = () =>
                setTimelineAudioMenu((prev) => (prev ? { ...prev, visible: false } : null));
              return (
                <div
                  className={`fixed z-[200] cursor-default transition-all duration-300 ${AUDIO_TRACK_MENU_CLASS} ${
                    timelineAudioMenu.visible
                      ? 'opacity-100 translate-y-0 pointer-events-auto'
                      : timelineAudioMenu.flipUp
                        ? 'opacity-0 translate-y-2 pointer-events-none'
                        : 'opacity-0 -translate-y-2 pointer-events-none'
                  }`}
                  style={{ left: timelineAudioMenu.x, top: timelineAudioMenu.y }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                >
                  <AudioTrackMixer
                    tracks={video.audioTrackNames.map((name, i) => ({
                      index: i,
                      name,
                      type: video.audioTrackTypes?.[i],
                    }))}
                    mutedTracks={new Set(mutedTracks)}
                    volumes={trackVolumes}
                    onToggleMute={(index) =>
                      updateSegment({
                        ...menuSeg,
                        mutedAudioTracks: toggleTrackInMix(mutedTracks, index, trackIndices),
                      })
                    }
                    onVolumeChange={(index, volume, unmute) =>
                      updateSegment({
                        ...menuSeg,
                        audioTrackVolumes: { ...trackVolumes, [index]: volume },
                        mutedAudioTracks: unmute
                          ? toggleTrackInMix(mutedTracks, index, trackIndices)
                          : mutedTracks,
                      })
                    }
                    onClose={timelineAudioMenu.visible ? closeMenu : undefined}
                  />
                </div>
              );
            })()}
          <TimelineNavigator
            start={containerWidth ? timelineScroll / (containerWidth * zoom) : 0}
            zoom={zoom}
            maxZoom={maxTimelineZoom}
            playhead={duration > 0 ? currentTime / duration : 0}
            onChange={changeTimelineWindow}
          />
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-1 shrink-0">
            <div className="flex flex-wrap items-center gap-3">
              {(video.type === 'Clip' || video.type === 'Highlight') &&
                settings.enableAccountAndSharing && (
                  <Button
                    variant="primary"
                    size="sm"
                    className="h-10 hover:text-accent"
                    onClick={handleUpload}
                    disabled={Object.values(uploads).some(
                      (upload) =>
                        upload.fileName === video.fileName + '.mp4' &&
                        (upload.status === 'uploading' || upload.status === 'processing'),
                    )}
                  >
                    <Upload className="w-5 h-5" />
                    <span>Upload</span>
                  </Button>
                )}
              {showClipTools && (
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    className={`h-10 hover:text-accent ${showNoSegmentsIndicator ? 'segment-hint-flash' : ''}`}
                    onClick={handleAddSegment}
                  >
                    <SquarePlus className="w-5 h-5" />
                    <span>Add Segment</span>
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    className="h-10 hover:text-accent"
                    onClick={handleCreateClip}
                    disabled={preparingClip}
                  >
                    <Clapperboard className="w-5 h-5" />
                    <span className="grid justify-items-start">
                      <span className="col-start-1 row-start-1 invisible" aria-hidden="true">
                        Create Clips
                      </span>
                      <span className="col-start-1 row-start-1">
                        {!adjustedCut && clipOutputMode === 'separate' && segments.length > 1
                          ? 'Create Clips'
                          : 'Create Clip'}
                      </span>
                    </span>
                  </Button>
                  {video.type === 'Session' && !video.id.startsWith('live-') && (
                    <LosslessCutButton
                      key={video.id}
                      busy={cuttingThisSession}
                      hasSegments={segments.some((s) => s.contentId === video.id)}
                      onCut={handleLosslessCut}
                    />
                  )}
                </>
              )}
            </div>

            <div className="flex items-center gap-3">
              {availableBookmarkTypes.length > 0 && (
                <div className="flex items-center h-10 gap-0 px-0 border rounded-lg bg-base-300 join border-base-400">
                  {availableBookmarkTypes.map((type) => (
                    <button
                      key={type}
                      onClick={() => toggleBookmarkType(type)}
                      aria-label={`${bookmarkLabel(type)} bookmarks`}
                      title={`${bookmarkLabel(type)} bookmarks`}
                      className={`btn btn-sm h-full btn-secondary border-none transition-colors join-item px-2 ${selectedBookmarkTypes.has(type) ? 'text-accent' : 'text-gray-300'}`}
                    >
                      {React.createElement(getIconMapping(video.igdbId)[type] || Skull, {
                        className: 'w-5 h-5',
                      })}
                    </button>
                  ))}
                </div>
              )}
              {(video.type === 'Session' || video.type === 'Buffer') && (
                <div className="flex items-center gap-2 rounded-lg bg-base-300">
                  <Button
                    variant="primary"
                    size="sm"
                    className="h-10 hover:text-accent"
                    onClick={handleAddBookmark}
                  >
                    <BookmarkPlus className="w-5 h-5" />
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
        <div className="flex flex-col h-full border-l bg-base-300 text-neutral-content w-52 2xl:w-70.25 border-base-400">
          <div className="flex-1 pt-4 pl-4 pr-0.5 overflow-y-scroll">
            {segments.map((seg, index) => (
              <SegmentCard
                key={seg.id}
                segment={seg}
                index={index}
                moveCard={moveCard}
                formatTime={formatTime}
                isHovered={hoveredSegmentId === seg.id}
                segmentHover={segmentHover}
                removeSegment={removeSegment}
                audioTrackNames={video.audioTrackNames}
                audioTrackTypes={video.audioTrackTypes}
                onAudioMixChange={(id, mix) =>
                  updateSegment({ ...segments.find((s) => s.id === id)!, ...mix })
                }
              />
            ))}
            {clipOutputMode === 'combined' && segments.length > 0 && (
              <div className="flex items-center justify-center pb-1">
                <span
                  className="text-sm font-medium text-gray-300 opacity-50 tabular-nums"
                  title="Total length of all segments"
                >
                  {formatTime(totalSegmentsDuration)}
                </span>
              </div>
            )}
          </div>
          <div className="relative flex items-center gap-2 px-4 pt-2 pb-4">
            <Button
              variant="primary"
              size="sm"
              className="flex-1 h-10 py-0 hover:text-accent transition-[color,background-color,border-color,opacity] duration-300"
              onClick={handleClearSegments}
              disabled={segments.length === 0}
            >
              <Trash2 className="w-4 h-4" />
              <span>Clear</span>
            </Button>
            <div
              ref={segmentOptionsRef}
              className={`dropdown dropdown-top dropdown-end static! ${segmentOptionsOpen ? 'dropdown-open' : ''}`}
            >
              <Button
                variant="primary"
                size="sm"
                className="h-10 px-2.5 hover:text-accent"
                aria-label="Segment options"
                aria-expanded={segmentOptionsOpen}
                onMouseDown={(e) => {
                  e.preventDefault();
                  if (segmentOptionsOpen) closeSegmentOptions();
                  else setSegmentOptionsOpen(true);
                }}
              >
                <Settings className="w-4 h-4" />
              </Button>
              <ul
                tabIndex={0}
                className="dropdown-content menu bg-base-300 border border-base-400 rounded-lg z-[100] left-4! p-1.5 mb-2 shadow"
              >
                <li>
                  <label className="flex items-center gap-2 px-2! text-sm text-gray-300 hover:bg-transparent! active:bg-transparent!">
                    <input
                      type="checkbox"
                      name="clipClearSegmentsAfterCreatingClip"
                      checked={settings.clipClearSegmentsAfterCreatingClip}
                      onChange={(e) =>
                        updateSettings({ clipClearSegmentsAfterCreatingClip: e.target.checked })
                      }
                      className="checkbox checkbox-sm checkbox-accent"
                    />
                    Clear segments after export
                  </label>
                </li>
                <li className="menu-title px-2 pt-2 pb-1 text-xs">Export mode</li>
                {(['combined', 'separate'] as const).map((mode) => (
                  <li key={mode}>
                    <label className="flex items-center gap-2 px-2! text-sm text-gray-300 hover:bg-transparent! active:bg-transparent!">
                      <input
                        type="radio"
                        name="clipOutputMode"
                        checked={clipOutputMode === mode}
                        onChange={() => setClipOutputMode(mode)}
                        className="radio radio-sm radio-accent"
                      />
                      {mode === 'combined' ? 'Combined' : 'Separate'}
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </div>
    </DndProvider>
  );
}
