import { notFound } from 'next/navigation';
import { HackathonDashboard } from '@/components/hackathon/admin/dashboard';
import { isUuid } from '@/lib/hackathon/shared';

export default async function HackathonAdminDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isUuid(id)) notFound();
  return <HackathonDashboard hackathonId={id} />;
}
