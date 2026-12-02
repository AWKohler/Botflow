'use client';

/**
 * Agent threads: the list hook and the sheet that shows it.
 *
 * The sheet slides over the agent column (it never pushes the panel — the
 * column is narrow), with a dimmed backdrop; clicking outside or pressing
 * Escape closes it. Threads are shared by every project member
 * (docs/features/multi-agent-threads.md).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArchiveRestore, ChevronDown, MoreHorizontal, Pencil, Plus, Trash2, X as IconX } from 'lucide-react';
import type { ThreadStatus, ThreadSummary } from '@/lib/agent/threads';
import type { QueueItemSummary } from '@/lib/agent/thread-queue';
import type { ThreadPerson } from '@/lib/agent/thread-presence';
import { MODEL_CONFIGS, type ModelId } from '@/lib/agent/models';
import { cn } from '@/lib/utils';
import { useToast } from '@/components/ui/toast';
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/menu';

export type { ThreadSummary, QueueItemSummary, ThreadPerson };

/** What the dot on the threads button reports about the OTHER threads. */
export type ThreadAttention = 'needs_input' | 'error' | 'unread' | 'running';

export const ATTENTION_DOT_CLASS: Record<ThreadAttention, string> = {
  needs_input: 'bg-warning-solid',
  error: 'bg-danger-solid',
  unread: 'bg-accent',
  running: 'bg-accent animate-pulse',
};

const POLL_MS = 4000;
/** While something is about to change (a message was just sent or queued,
 *  a turn was stopped or undone), poll faster so the panel follows it within
 *  a second or two instead of up to four. */
const FAST_POLL_MS = 1200;
const FAST_POLL_FOR_MS = 20_000;

/** A rewind of the viewed thread that can still be redone. */
export interface ThreadUndo {
  undoId: string;
  userId: string;
  at: number;
  promptText: string;
}

/** Most urgent state among `threads`: blocked on the user > failed > unread > running. */
export function threadAttention(threads: ThreadSummary[]): ThreadAttention | null {
  const open = threads.filter((t) => !t.archived);
  if (open.some((t) => t.status === 'needs_input')) return 'needs_input';
  if (open.some((t) => t.status === 'error')) return 'error';
  if (open.some((t) => t.unread)) return 'unread';
  if (open.some((t) => t.status === 'running')) return 'running';
  return null;
}

/** A thread nobody has used yet — "New chat" reuses it instead of piling up empties. */
export function isBlankThread(t: ThreadSummary): boolean {
  return !t.title && !t.lastTurnEndedAt && t.status === 'idle';
}

// ============================================================================
// useThreads — list + live status, polled while the tab is visible
// ============================================================================
interface ThreadsPoll {
  threads: ThreadSummary[];
  /** threadId → user ids viewing it right now. */
  viewers: Record<string, string[]>;
  people: Record<string, ThreadPerson>;
  me: string;
  /** The viewed thread's waiting messages. */
  queue: QueueItemSummary[];
  /** The viewed thread's pending undo, if it can still be redone. */
  undo?: ThreadUndo | null;
}

/** Thread list + live status, presence, and the viewed thread's queue —
 *  one poll. `viewing` is the thread on screen (recorded as presence). */
export function useThreads(projectId: string, viewing: string | null) {
  const [threads, setThreads] = useState<ThreadSummary[] | null>(null);
  const [viewers, setViewers] = useState<Record<string, string[]>>({});
  const [people, setPeople] = useState<Record<string, ThreadPerson>>({});
  const [me, setMe] = useState<string | null>(null);
  const [queue, setQueue] = useState<QueueItemSummary[]>([]);
  const [undo, setUndo] = useState<ThreadUndo | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Until this time the poll runs fast (something is about to change).
  const fastUntilRef = useRef(0);
  const queueLengthRef = useRef(0);
  const base = `/api/projects/${encodeURIComponent(projectId)}/threads`;
  const viewingRef = useRef(viewing);
  viewingRef.current = viewing;

  const refresh = useCallback(async () => {
    try {
      const v = viewingRef.current;
      const res = await fetch(v ? `${base}?viewing=${encodeURIComponent(v)}` : base);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as ThreadsPoll;
      setThreads(data.threads);
      setViewers(data.viewers ?? {});
      setPeople(data.people ?? {});
      setMe(data.me ?? null);
      // A response for a thread we've since left must not show its queue.
      if (viewingRef.current === v) {
        setQueue(data.queue ?? []);
        queueLengthRef.current = (data.queue ?? []).filter((q) => !q.notBefore).length;
        setUndo(data.undo ?? null);
      }
      setError(null);
      return data.threads;
    } catch (err) {
      console.error('Failed to load threads:', err);
      setError('Could not load chats.');
      return null;
    }
  }, [base]);

  // Poll only while visible — this endpoint never touches the sandbox and
  // must not keep anything awake. Refresh immediately on becoming visible.
  useEffect(() => {
    void refresh();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let running = false;
    const schedule = () => {
      // Fast while a change is expected or a message is waiting to start.
      const fast = Date.now() < fastUntilRef.current || queueLengthRef.current > 0;
      timer = setTimeout(async () => {
        await refresh();
        if (running) schedule();
      }, fast ? FAST_POLL_MS : POLL_MS);
    };
    const start = () => {
      if (running) return;
      running = true;
      schedule();
    };
    const stop = () => {
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
        start();
      } else {
        stop();
      }
    };
    if (document.visibilityState === 'visible') start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refresh]);

  // Switching threads: drop the old queue and fetch the new thread's state now.
  useEffect(() => {
    setQueue([]);
    setUndo(null);
    queueLengthRef.current = 0;
    if (viewing) void refresh();
  }, [viewing, refresh]);

  /** Refresh now and keep polling fast for a while: the caller just did
   *  something (sent, queued, stopped, undid) whose effect is about to show. */
  const refreshSoon = useCallback(() => {
    fastUntilRef.current = Date.now() + FAST_POLL_FOR_MS;
    return refresh();
  }, [refresh]);

  const create = useCallback(
    // A new chat starts on the model the current one runs: one of the user's
    // own, or a hackathon model ("default" or a lineup entry).
    async (model?: ModelId, hackathonModel?: string | null): Promise<ThreadSummary | null> => {
      const res = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(model ? { model } : {}), ...(hackathonModel ? { hackathonModel } : {}) }),
      });
      if (!res.ok) return null;
      const { thread } = (await res.json()) as { thread: ThreadSummary };
      setThreads((prev) => [thread, ...(prev ?? [])]);
      return thread;
    },
    [base],
  );

  const update = useCallback(
    async (threadId: string, patch: { title?: string; archived?: boolean }): Promise<boolean> => {
      const res = await fetch(`${base}/${encodeURIComponent(threadId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (res.ok) void refresh();
      return res.ok;
    },
    [base, refresh],
  );

  const remove = useCallback(
    async (threadId: string): Promise<{ ok: boolean; error?: string }> => {
      const res = await fetch(`${base}/${encodeURIComponent(threadId)}`, { method: 'DELETE' });
      if (res.ok) {
        setThreads((prev) => (prev ?? []).filter((t) => t.id !== threadId));
        return { ok: true };
      }
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: body.error };
    },
    [base],
  );

  return { threads, viewers, people, me, queue, undo, error, refresh, refreshSoon, create, update, remove };
}

// ============================================================================
// Avatars
// ============================================================================
/** Small overlapping initials chips for the people in `userIds`. */
export function PeopleChips({
  userIds,
  people,
  max = 3,
  size = 'sm',
}: {
  userIds: string[];
  people: Record<string, ThreadPerson>;
  max?: number;
  size?: 'sm' | 'xs';
}) {
  if (userIds.length === 0) return null;
  const shown = userIds.slice(0, max);
  const extra = userIds.length - shown.length;
  const names = userIds.map((id) => people[id]?.name ?? 'Member').join(', ');
  const dim = size === 'xs' ? 'size-4 text-[11px]' : 'size-5 text-[11px]';
  return (
    <span className="flex shrink-0 items-center -space-x-1.5" title={names} aria-label={`Viewing: ${names}`}>
      {shown.map((id) => (
        <span
          key={id}
          className={cn(
            'flex items-center justify-center rounded-full bg-soft font-semibold text-fg ring-2 ring-surface',
            dim,
          )}
        >
          {people[id]?.initials ?? '?'}
        </span>
      ))}
      {extra > 0 && (
        <span className={cn('flex items-center justify-center rounded-full bg-soft text-muted ring-2 ring-surface', dim)}>
          +{extra}
        </span>
      )}
    </span>
  );
}

// ============================================================================
// Sheet
// ============================================================================
function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'now';
  if (min < 60) return `${min}m`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.round(hr / 24);
  if (day < 7) return `${day}d`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const STATUS_LABEL: Partial<Record<ThreadStatus, string>> = {
  running: 'Working…',
  needs_input: 'Needs your input',
  error: 'Last run failed',
};

function StatusDot({ thread }: { thread: ThreadSummary }) {
  const cls =
    thread.status === 'running'
      ? 'bg-accent animate-pulse'
      : thread.status === 'needs_input'
        ? 'bg-warning-solid'
        : thread.status === 'error'
          ? 'bg-danger-solid'
          : thread.unread
            ? 'bg-accent'
            : null;
  if (!cls) return null;
  return (
    <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>
      <span className={cn('size-2 rounded-full', cls)} />
    </span>
  );
}

interface ThreadRowProps {
  thread: ThreadSummary;
  /** Other members looking at this thread right now. */
  viewerIds: string[];
  people: Record<string, ThreadPerson>;
  selected: boolean;
  onSelect: () => void;
  onRename: (title: string) => Promise<boolean>;
  onArchive: (archived: boolean) => void;
  onDelete: () => void;
}

function ThreadRow({ thread, viewerIds, people, selected, onSelect, onRename, onArchive, onDelete }: ThreadRowProps) {
  const [renaming, setRenaming] = useState(false);
  // Touch screens: the row's actions sit behind one "More" button until asked for.
  const [actionsOpen, setActionsOpen] = useState(false);
  // A row near the bottom of the screen opens its menu upward.
  const [menuUp, setMenuUp] = useState(false);
  const [draft, setDraft] = useState(thread.title ?? '');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (renaming) inputRef.current?.select();
  }, [renaming]);

  const label = thread.title ?? 'New chat';
  const statusText = STATUS_LABEL[thread.status];
  const modelName = thread.hackathonModel
    ? 'Hackathon model'
    : (MODEL_CONFIGS[thread.model]?.displayName ?? thread.model);

  const commitRename = async () => {
    const next = draft.trim();
    setRenaming(false);
    if (next && next !== thread.title) await onRename(next);
  };

  return (
    <div
      className={cn(
        'group/row relative flex items-center gap-2 rounded-lg px-2 py-2 transition-colors',
        selected ? 'bg-elevated' : 'hover:bg-elevated/60',
      )}
    >
      {renaming ? (
        <input
          ref={inputRef}
          value={draft}
          maxLength={80}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void commitRename()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void commitRename();
            if (e.key === 'Escape') {
              e.stopPropagation();
              setDraft(thread.title ?? '');
              setRenaming(false);
            }
          }}
          aria-label="Chat title"
          className="min-w-0 flex-1 rounded-md border border-control bg-bg px-2 py-1 text-sm text-fg outline-none focus:border-accent focus:ring-3 focus:ring-accent/20"
        />
      ) : (
        <button
          type="button"
          onClick={onSelect}
          className="min-w-0 flex-1 text-left"
          aria-current={selected ? 'true' : undefined}
        >
          {/* Up to two lines, so the end of a long title (often the telling part) is not lost. */}
          <div className={cn('line-clamp-2 text-sm leading-snug', thread.unread || selected ? 'font-medium text-fg' : 'text-fg/90')}>
            {label}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-muted">
            {statusText ? (
              <span
                className={cn(
                  thread.status === 'needs_input' && 'text-warning',
                  thread.status === 'error' && 'text-danger',
                  thread.status === 'running' && 'text-accent',
                )}
              >
                {statusText}
              </span>
            ) : (
              <span className="truncate">{modelName}</span>
            )}
            <span className="text-subtle">·</span>
            <span className="shrink-0 tabular-nums">{relativeTime(thread.updatedAt)}</span>
            {thread.queued > 0 && (
              <>
                <span className="text-subtle">·</span>
                <span className="shrink-0">{thread.queued} queued</span>
              </>
            )}
          </div>
        </button>
      )}
      {/* Status sits at the trailing edge so every title starts on the same
          left edge as the sheet's heading. */}
      {!renaming && <StatusDot thread={thread} />}
      {!renaming && viewerIds.length > 0 && (
        <span className="shrink-0 group-hover/row:hidden">
          <PeopleChips userIds={viewerIds} people={people} size="xs" />
        </span>
      )}
      {!renaming && (
        <div
          className={cn(
            // Revealed on hover or keyboard focus. Hidden rather than
            // transparent, so a resting row gives its whole width to the title.
            // A touch screen can't hover: there the row has one "More" button
            // that opens a labelled menu instead (below).
            'hidden shrink-0 items-center gap-0.5 [@media(hover:hover)]:group-hover/row:flex [@media(hover:hover)]:group-focus-within/row:flex',
          )}
        >
          <RowAction label="Rename" onClick={() => setRenaming(true)}>
            <Pencil size={13} />
          </RowAction>
          <RowAction
            label={thread.archived ? 'Unarchive' : 'Archive'}
            onClick={() => onArchive(!thread.archived)}
          >
            {thread.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
          </RowAction>
          <RowAction label="Delete" onClick={onDelete} danger>
            <Trash2 size={13} />
          </RowAction>
        </div>
      )}
      {!renaming && (
        <button
          type="button"
          onClick={(e) => {
            // Against the drawer's own bottom edge (it is shorter when the keyboard is up).
            const drawer = e.currentTarget.closest('[role="dialog"]');
            const floor = drawer ? drawer.getBoundingClientRect().bottom : window.innerHeight;
            setMenuUp(e.currentTarget.getBoundingClientRect().bottom > floor - 180);
            setActionsOpen((v) => !v);
          }}
          aria-haspopup="menu"
          aria-expanded={actionsOpen}
          aria-label="Chat actions"
          title="Actions"
          className="hidden size-9 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-soft hover:text-fg [@media(hover:none)]:flex"
        >
          <MoreHorizontal size={16} />
        </button>
      )}
      {actionsOpen && !renaming && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setActionsOpen(false)} />
          <Menu className={cn('absolute right-2 z-20 w-48', menuUp ? 'bottom-full -mb-1' : 'top-full -mt-1')}>
            <MenuItem onClick={() => { setActionsOpen(false); setRenaming(true); }}>
              <Pencil size={15} className="text-muted" />
              Rename
            </MenuItem>
            <MenuItem onClick={() => { setActionsOpen(false); onArchive(!thread.archived); }}>
              {thread.archived ? <ArchiveRestore size={15} className="text-muted" /> : <Archive size={15} className="text-muted" />}
              {thread.archived ? 'Unarchive' : 'Archive'}
            </MenuItem>
            <MenuSeparator />
            <MenuItem tone="danger" onClick={() => { setActionsOpen(false); onDelete(); }}>
              <Trash2 size={15} />
              Delete
            </MenuItem>
          </Menu>
        </>
      )}
    </div>
  );
}

function RowAction({
  label,
  onClick,
  danger,
  children,
}: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={cn(
        'flex size-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-soft pointer-coarse:size-9 pointer-coarse:[&_svg]:size-4',
        danger ? 'hover:text-danger' : 'hover:text-fg',
      )}
    >
      {children}
    </button>
  );
}

export interface ThreadsSheetProps {
  open: boolean;
  onClose: () => void;
  threads: ThreadSummary[] | null;
  viewers: Record<string, string[]>;
  people: Record<string, ThreadPerson>;
  me: string | null;
  error: string | null;
  currentThreadId: string | null;
  onSelect: (threadId: string) => void;
  onNewChat: () => void;
  onRename: (threadId: string, title: string) => Promise<boolean>;
  onArchive: (threadId: string, archived: boolean) => void;
  onDelete: (threadId: string) => void;
}

export function ThreadsSheet({
  open,
  onClose,
  threads,
  viewers,
  people,
  me,
  error,
  currentThreadId,
  onSelect,
  onNewChat,
  onRename,
  onArchive,
  onDelete,
}: ThreadsSheetProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const [showArchived, setShowArchived] = useState(false);

  // Close on Escape and on ANY click outside the sheet — the backdrop only
  // covers the agent column, so clicks in the preview/editor count too.
  useEffect(() => {
    if (!open) return;
    sheetRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (sheetRef.current && !sheetRef.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open, onClose]);

  const { active, recent, archived } = useMemo(() => {
    const all = threads ?? [];
    return {
      active: all.filter((t) => !t.archived && (t.status === 'running' || t.status === 'needs_input')),
      recent: all.filter((t) => !t.archived && t.status !== 'running' && t.status !== 'needs_input'),
      archived: all.filter((t) => t.archived),
    };
  }, [threads]);

  const renderRows = (list: ThreadSummary[]) =>
    list.map((t) => (
      <ThreadRow
        key={t.id}
        thread={t}
        viewerIds={(viewers[t.id] ?? []).filter((id) => id !== me)}
        people={people}
        selected={t.id === currentThreadId}
        onSelect={() => onSelect(t.id)}
        onRename={(title) => onRename(t.id, title)}
        onArchive={(a) => onArchive(t.id, a)}
        onDelete={() => onDelete(t.id)}
      />
    ));

  return (
    <div className={cn('absolute inset-0 z-40', open ? 'pointer-events-auto' : 'pointer-events-none')} aria-hidden={!open}>
      {/* Backdrop — dims the whole workspace, not just the chat column (clicks
          outside the sheet close it via the document listener above). */}
      <div
        className={cn(
          // Lighter in light mode, where a heavy blurred scrim turns the warm page muddy.
          'fixed inset-0 bg-black/25 backdrop-blur-[1px] transition-opacity duration-200 dark:bg-black/45 dark:backdrop-blur-[2px]',
          open ? 'opacity-100' : 'opacity-0',
        )}
      />
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label="Chats"
        tabIndex={-1}
        className={cn(
          'absolute inset-y-0 left-0 flex w-[86%] max-w-[340px] flex-col border-r border-border bg-bg outline-none',
          'transition-transform duration-200 ease-out',
          // The shadow belongs to the open drawer; closed, it would spill onto the chat's left edge.
          open ? 'translate-x-0 shadow-2xl' : '-translate-x-full',
        )}
      >
        <div className="flex items-center justify-between px-4 pb-2 pt-3.5">
          <div className="text-sm font-semibold text-fg">Chats</div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close chats"
            className="flex size-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-elevated hover:text-fg pointer-coarse:size-10"
          >
            <IconX size={15} />
          </button>
        </div>

        {/* Same 8px inset as the rows below, so the button and the cards share an edge. */}
        <div className="px-2 pb-2">
          <button
            type="button"
            onClick={onNewChat}
            className="flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-linear-to-b from-bg to-surface inset-shadow-bevel pointer-coarse:h-11 pointer-coarse:text-[15px] dark:from-elevated dark:to-surface text-[13px] font-medium text-fg shadow-xs transition-colors hover:border-border-strong hover:from-surface hover:to-elevated dark:hover:from-soft dark:hover:to-elevated"
          >
            <Plus size={15} />
            New chat
          </button>
        </div>

        <div className="modern-scrollbar flex-1 overflow-y-auto px-2 pb-3">
          {error && <p className="px-2 py-3 text-xs text-danger">{error}</p>}
          {!threads && !error && (
            <div className="space-y-2 px-2 py-2">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-10 animate-pulse rounded-lg bg-elevated" />
              ))}
            </div>
          )}
          {active.length > 0 && (
            <section className="mb-2">
              <SectionLabel>Active</SectionLabel>
              {renderRows(active)}
            </section>
          )}
          {recent.length > 0 && (
            <section className="mb-2">
              <SectionLabel>Recent</SectionLabel>
              {renderRows(recent)}
            </section>
          )}
          {threads && active.length === 0 && recent.length === 0 && (
            <p className="px-2 py-3 text-xs text-muted">No chats yet.</p>
          )}
          {archived.length > 0 && (
            <section>
              <button
                type="button"
                onClick={() => setShowArchived((v) => !v)}
                className="flex w-full items-center gap-1 px-2 pb-1 pt-2 text-[11px] font-medium text-muted hover:text-fg"
              >
                Archived ({archived.length})
                <ChevronDown size={12} className={cn('transition-transform', showArchived && 'rotate-180')} />
              </button>
              {showArchived && renderRows(archived)}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-2 pb-1 pt-2 text-[11px] font-medium text-muted">{children}</div>
  );
}

/** Toast when a thread you're NOT looking at starts needing you or fails. */
export function useBackgroundThreadAlerts(threads: ThreadSummary[] | null, currentThreadId: string | null) {
  const { toast } = useToast();
  const previous = useRef<Map<string, ThreadStatus> | null>(null);
  useEffect(() => {
    if (!threads) return;
    const prev = previous.current;
    const next = new Map(threads.map((t) => [t.id, t.status]));
    previous.current = next;
    if (!prev) return; // first load: don't announce existing states
    for (const t of threads) {
      if (t.id === currentThreadId || t.archived) continue;
      const before = prev.get(t.id);
      if (before === t.status) continue;
      const name = t.title ?? 'A chat';
      if (t.status === 'needs_input') toast({ title: `“${name}” needs your input` });
      else if (t.status === 'error') toast({ title: `“${name}” stopped with an error` });
    }
  }, [threads, currentThreadId, toast]);
}
