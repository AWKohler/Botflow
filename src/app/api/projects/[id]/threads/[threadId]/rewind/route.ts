/**
 * POST /api/projects/:id/threads/:threadId/rewind — { turnId }
 *
 * Undo a turn: put the project's files back to how they were before the
 * turn, hide the turn's messages (and every later one), and point the
 * agent's conversation at the same place. Returns the undone prompt so the
 * panel can put it back in the composer.
 *
 * Refused (409, nothing changed) while any agent is running in the project
 * or when the turn has no checkpoint. Can be redone until the next turn
 * starts: POST .../rewind/redo.
 */
import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { requireProjectAccess } from '@/lib/project-access';
import { enforce, identifierFor } from '@/lib/rate-limit';
import { rewindThread } from '@/lib/agent/checkpoints/rewind';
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

    const body = (await req.json().catch(() => ({}))) as { turnId?: unknown };
    if (typeof body.turnId !== 'string') return NextResponse.json({ error: 'turnId is required' }, { status: 400 });

    const result = await rewindThread({ project: access.project, thread, turnId: body.turnId, userId });
    if (!result.ok) {
      return NextResponse.json({ error: result.error, reason: result.reason }, { status: result.reason === 'restore_failed' ? 502 : 409 });
    }
    return NextResponse.json(result);
  } catch (err) {
    console.error('POST /api/projects/[id]/threads/[threadId]/rewind failed:', err);
    return NextResponse.json({ error: 'Failed to undo the turn' }, { status: 500 });
  }
}
