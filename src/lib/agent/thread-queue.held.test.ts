/**
 * Held messages: "resume when my usage limit resets". A held message waits
 * in the thread's queue until its time and is skipped by every drain before
 * then.
 */
import { describe, expect, test } from 'vitest';
import { setupTestDb } from '@/test/db';
import { createProject } from '@/test/factories';
import { claimNext, enqueueMessage, listDueHeldThreads, listQueue } from './thread-queue';
import { createThread } from './threads';

setupTestDb();

const text = (id: string, body: string) => ({ id, role: 'user' as const, parts: [{ type: 'text' as const, text: body }] });

describe('held queue messages', () => {
  test('a held message is listed with its time and is not started early', async () => {
    const project = await createProject({ userId: 'user_owner' });
    const thread = await createThread(project, 'user_owner');
    const later = new Date(Date.now() + 60 * 60 * 1000);
    await enqueueMessage({ projectId: project.id, threadId: thread.id, userId: 'user_owner', message: text('m1', 'continue'), notBefore: later });

    const [item] = await listQueue(thread.id);
    expect(item).toMatchObject({ text: 'continue', status: 'queued', notBefore: later.toISOString() });
    expect(await claimNext(thread.id)).toBeNull();
    expect(await listDueHeldThreads()).toEqual([]);
  });

  test('a later ordinary message starts ahead of a held one', async () => {
    const project = await createProject({ userId: 'user_owner' });
    const thread = await createThread(project, 'user_owner');
    await enqueueMessage({ projectId: project.id, threadId: thread.id, userId: 'user_owner', message: text('held', 'continue'), notBefore: new Date(Date.now() + 3_600_000) });
    await enqueueMessage({ projectId: project.id, threadId: thread.id, userId: 'user_owner', message: text('now', 'do this now') });

    const claimed = await claimNext(thread.id);
    expect((claimed?.message as { id: string }).id).toBe('now');
    expect(await claimNext(thread.id)).toBeNull();
  });

  test('once its time has passed it is due, and the sweep finds its thread', async () => {
    const project = await createProject({ userId: 'user_owner' });
    const thread = await createThread(project, 'user_owner');
    await enqueueMessage({ projectId: project.id, threadId: thread.id, userId: 'user_owner', message: text('m1', 'continue'), notBefore: new Date(Date.now() - 1000) });

    expect(await listDueHeldThreads()).toEqual([{ projectId: project.id, threadId: thread.id }]);
    // Its time has passed, so the panel no longer shows it as held.
    expect((await listQueue(thread.id))[0].notBefore).toBeNull();
    expect((await claimNext(thread.id))?.status).toBe('claimed');
  });
});
