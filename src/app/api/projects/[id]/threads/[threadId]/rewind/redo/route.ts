/**
 * POST /api/projects/:id/threads/:threadId/rewind/redo
 *
 * Take back the thread's last undo: restore the files the undo replaced,
 * show the hidden messages again, and put the agent's session pointers back.
 * Available until the thread's next turn starts.
 */
import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { requireProjectAccess } from '@/lib/project-access';
import { enforce, identifierFor } from '@/lib/rate-limit';
import { redoRewind } from '@/lib/agent/checkpoints/rewind';
import { getThread } from '@/lib/agent/threads';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; threadId: string }> },
) {
  const { id, threadId } = await params;
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const blocked = await enforce(identifierFor(userId, req), 'expensive');
    if (blocked) return blocked;
    const access = await requireProjectAccess(id, userId);
    if (!access) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const thread = await getThread(id, threadId);
    if (!thread) return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const result = await redoRewind({ project: access.project, thread });
    if (!result.ok) {
      return NextResponse.json({ error: result.error, reason: result.reason }, { status: result.reason === 'restore_failed' ? 502 : 409 });
    }
    return NextResponse.json(result);
  } catch (err) {
    console.error('POST /api/projects/[id]/threads/[threadId]/rewind/redo failed:', err);
    return NextResponse.json({ error: 'Failed to redo' }, { status: 500 });
  }
}
