import { Crown } from 'lucide-react';
import { useAiHighlights } from '../Context/AiHighlightsContext';
import ContentPage from '../Components/ContentPage';
import AiContentCard from '../Components/AiContentCard';

export default function Highlights() {
  const { aiProgress } = useAiHighlights();

  const jobs = Object.values(aiProgress);
  const preview = jobs.find((job) => job.status === 'processing')?.id;
  const progressCardElement = jobs.map((job) => (
    <AiContentCard key={job.id} progress={job} preview={job.id === preview} />
  ));

  return (
    <ContentPage
      contentType="Highlight"
      sectionId="highlights"
      title="Highlights"
      Icon={Crown}
      progressItems={aiProgress}
      isProgressVisible={jobs.length > 0}
      progressCardElement={progressCardElement}
    />
  );
}
