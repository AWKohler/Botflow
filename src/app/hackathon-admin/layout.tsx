import { redirect } from 'next/navigation';
import { auth } from '@/lib/auth/server';
import { isPanelAdmin } from '@/lib/panel/auth';

export const metadata = { title: 'Hackathon admin' };

/**
 * Hackathon admin area. Middleware already requires a signed-in user; this
 * adds the platform-admin check (every /api/hackathon-admin route re-checks on
 * its own). Anyone else is sent to their projects with no hint this exists.
 */
export default async function HackathonAdminLayout({ children }: { children: React.ReactNode }) {
  const { userId, actor } = await auth();
  if (!userId || actor || !isPanelAdmin(userId)) redirect('/projects');
  return <div className="min-h-screen bg-bg text-fg antialiased">{children}</div>;
}
