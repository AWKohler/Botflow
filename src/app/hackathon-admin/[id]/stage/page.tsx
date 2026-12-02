import { notFound } from 'next/navigation';
import { HackathonStage } from '@/components/hackathon/stage/stage';
import { isUuid } from '@/lib/hackathon/shared';

export const metadata = { title: 'Hackathon stage' };

/** The projected display: lobby, live clock, submissions, and the winner reveal. */
export default async function HackathonStagePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isUuid(id)) notFound();
  return <HackathonStage hackathonId={id} />;
}
