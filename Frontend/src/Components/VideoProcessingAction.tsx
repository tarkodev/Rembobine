import { Crown, Minimize2 } from 'lucide-react';
import { useAiHighlights } from '../Context/AiHighlightsContext';
import { useCompression } from '../Context/CompressionContext';
import { useSettings } from '../Context/SettingsContext';
import { includeInHighlight, type Content } from '../Models/types';
import { sendMessageToBackend } from '../Utils/MessageUtils';
import Button from './Button';

export default function VideoProcessingAction({
  video,
  onSelect,
}: {
  video: Content | undefined;
  onSelect?: () => void;
}) {
  const { enableAi } = useSettings();
  const { aiProgress } = useAiHighlights();
  const { isCompressing } = useCompression();
  if (video?.type === 'Session' && enableAi) {
    const eligible = video.bookmarks?.some((b) => includeInHighlight(b.type));
    const busy = Object.values(aiProgress).some(
      (p) => p.content.id === video.id && p.status === 'processing',
    );
    return (
      <Button
        variant="menuPurple"
        disabled={!eligible || busy}
        onClick={() => {
          onSelect?.();
          sendMessageToBackend('CreateAiClip', { Id: video.id });
        }}
      >
        <Crown size={20} />
        {busy ? 'Creating Highlight...' : eligible ? 'Create Highlight' : 'No Highlights'}
      </Button>
    );
  }
  if (!video || ((video.type === 'Clip' || video.type === 'Highlight') && !video.compressed)) {
    return (
      <Button
        variant="menu"
        disabled={!video || isCompressing(video.filePath)}
        onClick={() => {
          onSelect?.();
          if (!video) return;
          sendMessageToBackend('CompressVideo', { Id: video.id });
        }}
      >
        <Minimize2 size={20} /> Compress
      </Button>
    );
  }
  return null;
}
