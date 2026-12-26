import { useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, Scissors, Trash2 } from 'lucide-react';
import { deletion, type DeleteMode } from '../Utils/Deletion';
import { getContentFileUrl } from '../Utils/FileUtils';
import { formatTimecode } from '../Utils/NumberUtils';
import { useWebSocketContext } from '../Context/WebSocketContext';
import Button from './Button';

export interface CutReview {
  reviewId: string;
  deleteMode?: DeleteMode;
  trashDays?: number;
  name: string;
  expiresUtc: string;
  sourceDuration: number;
  hasWebcam: boolean;
  ranges: {
    filePath: string;
    fileName: string;
    origin: number;
    firstFrame: number;
    length: number;
    offset: number;
    start: number;
    end: number;
  }[];
}

export default function CutReviewModal({
  review,
  onDecision,
}: {
  review: CutReview;
  onDecision: (remove: boolean) => void;
}) {
  const removal = deletion(review.deleteMode, review.trashDays);
  const { isConnected } = useWebSocketContext();
  const [index, setIndex] = useState(0);
  const [unavailable, setUnavailable] = useState(false);
  const expires = Date.parse(review.expiresUtc);
  const [expired, setExpired] = useState(() => !(expires > Date.now()));
  useEffect(() => {
    const timeout = setTimeout(() => setExpired(true), Math.max(0, expires - Date.now()));
    return () => clearTimeout(timeout);
  }, [expires]);

  const piece = review.ranges[index];
  const first = Math.max(0, piece.firstFrame);
  const end = Math.min(review.sourceDuration, piece.origin + piece.length);
  const lead = Math.round((piece.start - first) * 1000);
  const tail = Math.round((end - piece.end) * 1000);
  const change = (step: number) => {
    setIndex((n) => n + step);
    setUnavailable(false);
  };

  return (
    <div className="space-y-4">
      <header className="flex items-center gap-3">
        <Scissors size={22} className="shrink-0 text-accent" />
        <div className="min-w-0">
          <h2 className="text-xl font-semibold">Review the saved cut</h2>
          <p className="truncate text-sm text-base-content/70" title={review.name}>
            {review.name}
          </p>
        </div>
      </header>
      <div className="flex items-center justify-between gap-3">
        <Button
          size="sm"
          type="button"
          aria-label="Previous cut"
          disabled={!index}
          onClick={() => change(-1)}
        >
          <ArrowLeft size={16} />
        </Button>
        <div className="min-w-0 text-center">
          <p className="text-sm">
            Selection {index + 1} of {review.ranges.length}
          </p>
          <p className="truncate text-xs text-base-content/70">{piece.fileName}.mp4</p>
        </div>
        <Button
          size="sm"
          type="button"
          aria-label="Next cut"
          disabled={index === review.ranges.length - 1}
          onClick={() => change(1)}
        >
          <ArrowRight size={16} />
        </Button>
      </div>
      <div className="grid items-center gap-3 sm:grid-cols-2">
        {unavailable ? (
          <p className="text-sm text-warning">
            Preview unavailable. Check the saved session in your library.
          </p>
        ) : (
          <video
            key={index}
            className="aspect-video max-h-[28vh] w-full rounded-md bg-black object-contain"
            src={getContentFileUrl(piece.filePath)}
            muted
            controls
            playsInline
            preload="metadata"
            aria-label="Saved cut preview"
            onLoadedMetadata={(event) => {
              event.currentTarget.currentTime = Math.max(0, piece.offset + first - piece.origin);
            }}
            onError={() => setUnavailable(true)}
          />
        )}
        <div className="space-y-2 text-sm tabular-nums">
          <div>
            <p className="text-base-content/65">Selected on the original</p>
            <p>
              {formatTimecode(piece.start)} – {formatTimecode(piece.end)}
            </p>
          </div>
          <div>
            <p className="text-base-content/65">First frame to estimated end</p>
            <p>
              {formatTimecode(first)} – {formatTimecode(end)}
            </p>
          </div>
          {lead > 0 && <p className="text-warning">{lead} ms before the selection</p>}
          {tail > 0 && <p className="text-warning">About {tail} ms after the selection</p>}
          {lead < 0 && (
            <p className="text-warning">The first frame is {-lead} ms after the selected start.</p>
          )}
        </div>
      </div>
      <p className="text-sm text-base-content/85" role="status">
        {expired ? (
          'Review expired. The original was kept.'
        ) : (
          <>
            The copies are saved. This applies to the full session
            {review.hasWebcam ? ' and its webcam recording' : ''}. {removal.detail} Closing this
            window keeps the original.
          </>
        )}
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" onClick={() => onDecision(false)}>
          Keep original
        </Button>
        <Button
          type="button"
          variant="danger"
          disabled={expired || !isConnected || unavailable}
          onClick={(event) => {
            if (event.detail <= 1 && Date.now() < expires) onDecision(true);
          }}
        >
          <Trash2 size={16} /> {removal.original}
        </Button>
      </div>
    </div>
  );
}
