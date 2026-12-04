import { Clapperboard } from 'lucide-react';
import { usePendingExports } from '../Context/ClippingContext';
import ContentPage from '../Components/ContentPage';

export default function Clips() {
  const { pendingClips, completedClipKeys } = usePendingExports('Clip');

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
