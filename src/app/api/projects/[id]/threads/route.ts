/**
 * GET  /api/projects/:id/threads?viewing=<threadId>
 *      — every thread with live status, who's viewing which thread, member
 *        identities, and the viewed thread's queue. Polled by the agent panel;
 *        DB + Redis only, never the sandbox. Records the caller's presence.
 * POST /api/projects/:id/threads  — create a thread. Body: { model? }
 *
 * Threads are shared by all project members (docs/features/multi-agent-threads.md).
 */
import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { requireProjectAccess } from '@/lib/project-access';
import { createThread, getThread, listThreadSummaries, threadModel } from '@/lib/agent/threads';
import { listQueue } from '@/lib/agent/thread-queue';
import { getUndoRecord } from '@/lib/agent/checkpoints/undo-store';
import { getProjectPeople, notePresence, threadViewers } from '@/lib/agent/thread-presence';
import { isAcceptedModelInput, isModelDisabled, resolveModelId } from '@/lib/agent/models';
import { hackathonModelOf, hackathonRefForThread } from '@/lib/hackathon/threads';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const access = await requireProjectAccess(id, userId);
    if (!access) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const requestedViewing = req.nextUrl.searchParams.get('viewing');
    const viewing = requestedViewing && (await getThread(id, requestedViewing)) ? requestedViewing : null;
    await notePresence(id, userId, viewing);
    const [threads, viewers, people, queue, undoRecord] = await Promise.all([
      listThreadSummaries(access.project, userId),
      threadViewers(id),
      getProjectPeople(access.project),
      viewing ? listQueue(viewing) : Promise.resolve([]),
      viewing ? getUndoRecord(viewing).catch(() => null) : Promise.resolve(null),
    ]);
    // A rewind of the viewed thread that can still be redone (every member sees it).
    const undo = undoRecord
      ? { undoId: undoRecord.undoId, userId: undoRecord.userId, at: undoRecord.at, promptText: undoRecord.promptText.slice(0, 200) }
      : null;
    return NextResponse.json({ threads, viewers, people, me: userId, queue, undo });
  } catch (err) {
    console.error('GET /api/projects/[id]/threads failed:', err);
    return NextResponse.json({ error: 'Failed to load threads' }, { status: 500 });
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const access = await requireProjectAccess(id, userId);
    if (!access) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const body = (await req.json().catch(() => ({}))) as { model?: string; hackathonModel?: string };
    if (body.model && (!isAcceptedModelInput(body.model) || isModelDisabled(resolveModelId(body.model)))) {
      return NextResponse.json({ error: 'Invalid model' }, { status: 400 });
    }
    // A hackathon model wins over `model` (which older code sends alongside).
    let picked: string | null = body.model ? resolveModelId(body.model) : null;
    if (body.hackathonModel !== undefined) {
      const ref = await hackathonRefForThread(id, body.hackathonModel);
      if (!ref) return NextResponse.json({ error: 'Invalid model' }, { status: 400 });
      picked = ref;
    }
    const thread = await createThread(access.project, userId, picked);
    return NextResponse.json({
      thread: {
        id: thread.id,
        title: thread.title,
        model: threadModel(thread, access.project),
        hackathonModel: hackathonModelOf(thread.model),
        status: 'idle',
        unread: false,
        createdBy: thread.createdBy,
        archived: false,
        createdAt: thread.createdAt.toISOString(),
        updatedAt: thread.updatedAt.toISOString(),
        lastTurnEndedAt: null,
        liveTurnId: null,
        liveBackend: null,
        liveTurnUserId: null,
        queued: 0,
      },
    });
  } catch (err) {
    console.error('POST /api/projects/[id]/threads failed:', err);
    return NextResponse.json({ error: 'Failed to create thread' }, { status: 500 });
  }
}
