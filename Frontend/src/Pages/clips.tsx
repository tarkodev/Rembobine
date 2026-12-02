import { Clapperboard } from 'lucide-react';
import { pendingClipKey, useClipping, type PendingClip } from '../Context/ClippingContext';
import ContentPage from '../Components/ContentPage';

export default function Clips() {
  const { clippingProgress, completedClipKeys, renamePendingClip, cancelClip } = useClipping();
  const pendingClips: PendingClip[] = Object.values(clippingProgress)
    .filter((job) => job.outputType !== 'Session' && job.progress >= 0)
    .flatMap((job) => {
      const outputs = job.separate ? job.segments : job.segments.slice(0, 1);
      return outputs.map((segment) => ({
        key: pendingClipKey(job.id, segment.id),
        segment,
        title: job.titles?.[segment.id] ?? '',
        progress: job.progress,
        batchSize: outputs.length,
        rename: (title: string) => renamePendingClip(job.id, segment.id, title),
        cancel: () => cancelClip(job.id),
        contentId: job.outputs?.find((output) => output.segmentId === segment.id)?.contentId,
      }));
    });

  return (
    <ContentPage
      contentType="Clip"
      sectionId="clips"
      title="Clips"
      Icon={Clapperboard}
      pendingClips={pendingClips}
      completedClipKeys={completedClipKeys}
    />
  );
}
