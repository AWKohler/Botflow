import { notFound } from 'next/navigation';
import { HACKATHON_STATUSES, type HackathonStatus } from '@/lib/hackathon/shared';
import { HackathonHarness, type HarnessView } from '../harness';

export const dynamic = 'force-dynamic';

const VIEWS: HarnessView[] = ['list', 'admin', 'stage', 'home', 'join', 'editor', 'picker', 'landing'];

/**
 * Dev-only harness for one hackathon screen with sample data:
 * /dev/hackathon/<view>?status=<status>[&tab=…]. 404s outside development.
 */
export default async function HackathonDevViewPage({
  params,
  searchParams,
}: {
  params: Promise<{ view: string }>;
  searchParams: Promise<{ status?: string }>;
}) {
  if (process.env.NODE_ENV !== 'development') notFound();
  const { view } = await params;
  const { status } = await searchParams;
  if (!VIEWS.includes(view as HarnessView)) notFound();
  const chosen = (HACKATHON_STATUSES as readonly string[]).includes(status ?? '') ? (status as HackathonStatus) : 'live';
  return <HackathonHarness view={view as HarnessView} status={chosen} joined={view !== 'join'} />;
}
