'use client';

/**
 * The birdseye view: every contestant as a tile showing what they are
 * building, with their dev server live where it is up. A tile opens a closer
 * look at that one contestant.
 */
import { useEffect, useMemo, useState } from 'react';
import { Search, Users } from 'lucide-react';
import { EmptyState } from '@/components/ui/empty-state';
import { TextInput } from '@/components/ui/field';
import { Switch } from '@/components/ui/switch';
import { Tabs } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { formatJoinCode } from '@/lib/hackathon/shared';
import type { AdminTabProps } from './dashboard';
import { BoardLoading, freshest, useServerClock } from './parts';
import { BOARD_FILTERS, compareForBoard, matchesFilter, type BoardFilter } from './board-model';
import { BoardTile } from './board-tile';
import { ParticipantPanel } from './board-panel';

type TileSize = 'compact' | 'large';
const PREFS_KEY = 'botflow:hackathon-admin:board';

/** The admin's view settings, kept on this computer between visits. */
function useBoardPrefs() {
  const [size, setSize] = useState<TileSize>('compact');
  const [livePreviews, setLivePreviews] = useState(true);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? 'null') as { size?: unknown; live?: unknown } | null;
      if (saved?.size === 'large' || saved?.size === 'compact') setSize(saved.size);
      if (typeof saved?.live === 'boolean') setLivePreviews(saved.live);
    } catch {
      // Private browsing or a mangled value: the defaults are fine.
    }
    setLoaded(true);
  }, []);
  useEffect(() => {
    if (!loaded) return;
    try {
      window.localStorage.setItem(PREFS_KEY, JSON.stringify({ size, live: livePreviews }));
    } catch {
      // Nothing to do: the setting lasts for this visit.
    }
  }, [loaded, size, livePreviews]);
  return { size, setSize, livePreviews, setLivePreviews };
}

export function BoardTab({ hackathonId, detail, live, refresh }: AdminTabProps) {
  const source = freshest(detail, live);
  const now = useServerClock(source.serverNow);
  const { size, setSize, livePreviews, setLivePreviews } = useBoardPrefs();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<BoardFilter>('all');
  const [openId, setOpenId] = useState<string | null>(null);

  const everyone = live?.participants;
  const { active, removed } = useMemo(() => {
    const all = everyone ?? [];
    return {
      active: all.filter((p) => p.status !== 'removed').sort(compareForBoard),
      removed: all.filter((p) => p.status === 'removed').sort(compareForBoard),
    };
  }, [everyone]);

  const counts = useMemo(() => {
    const out = {} as Record<BoardFilter, number>;
    for (const f of BOARD_FILTERS) out[f.id] = active.filter((p) => matchesFilter(p, f.id)).length;
    return out;
  }, [active]);

  if (!live) return <BoardLoading what="the board" />;

  const needle = query.trim().toLowerCase();
  const matchesQuery = (name: string | null | undefined, email: string | null | undefined) =>
    !needle || (name ?? '').toLowerCase().includes(needle) || (email ?? '').toLowerCase().includes(needle);
  const shown = active.filter((p) => matchesFilter(p, filter) && matchesQuery(p.name, p.email));
  const shownRemoved = removed.filter((p) => matchesQuery(p.name, p.email));
  const opened = openId ? ((everyone ?? []).find((p) => p.id === openId) ?? null) : null;
  const large = size === 'large';
  const gridClass = cn(
    'grid gap-3',
    large
      ? 'grid-cols-[repeat(auto-fill,minmax(min(100%,360px),1fr))] sm:gap-4'
      : // Two across on a phone, so "compact" is still a birdseye view there.
        'grid-cols-[repeat(auto-fill,minmax(min(100%,150px),1fr))] sm:grid-cols-[repeat(auto-fill,minmax(230px,1fr))]',
  );

  if (active.length === 0 && removed.length === 0) {
    const hackathon = source.hackathon;
    return (
      <div className="rounded-xl border border-dashed border-border-strong">
        <EmptyState
          icon={Users}
          title="No contestants yet"
          description={
            hackathon.status === 'draft'
              ? `Open the lobby on the Control tab, then share the join code ${formatJoinCode(hackathon.joinCode ?? '')}. Everyone who joins shows up here.`
              : `Share the join code ${formatJoinCode(hackathon.joinCode ?? '')}. Contestants enter it under Hackathon in the navbar and show up here as they join.`
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <div className="relative min-w-0 flex-1 basis-56 sm:max-w-xs">
            <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" strokeWidth={1.75} />
            <TextInput
              type="search"
              aria-label="Search contestants by name"
              placeholder="Search contestants"
              value={query}
              className="pl-9"
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 sm:ml-auto">
            <label className="flex cursor-pointer items-center gap-2 text-[13px] text-fg">
              <Switch checked={livePreviews} onChange={setLivePreviews} aria-label="Live previews" />
              Live previews
            </label>
            <Tabs<TileSize>
              size="sm"
              selected={size}
              onSelect={setSize}
              options={[
                { value: 'compact', text: 'Compact' },
                { value: 'large', text: 'Large' },
              ]}
            />
          </div>
        </div>

        <div role="group" aria-label="Show" className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {BOARD_FILTERS.map((f) => {
            const selected = filter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                aria-pressed={selected}
                onClick={() => setFilter(f.id)}
                className={cn(
                  'inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-[13px] font-medium transition-colors pointer-coarse:h-10 pointer-coarse:px-3.5',
                  selected ? 'border-accent bg-accent-soft text-accent' : 'border-border text-muted hover:border-border-strong hover:text-fg',
                )}
              >
                {f.label}
                <span className={cn('tabular-nums', selected ? 'text-accent' : 'text-subtle')}>{counts[f.id] ?? 0}</span>
              </button>
            );
          })}
        </div>
      </div>

      {active.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-6 py-10 text-center text-sm text-muted">
          Everyone who joined has been removed.
        </p>
      ) : shown.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center">
          <p className="text-sm font-medium text-fg">Nobody matches</p>
          <p className="mt-1 text-[13px] text-muted">
            {needle ? `No contestant here is called “${query.trim()}”.` : 'No contestant is in this group right now.'}
          </p>
          <button
            type="button"
            className="mt-3 text-[13px] font-medium text-accent hover:underline"
            onClick={() => {
              setQuery('');
              setFilter('all');
            }}
          >
            Show everyone
          </button>
        </div>
      ) : (
        <ul className={gridClass}>
          {shown.map((p) => (
            <li key={p.id} className="min-w-0">
              <BoardTile participant={p} now={now} large={large} livePreviews={livePreviews} onOpen={setOpenId} />
            </li>
          ))}
        </ul>
      )}

      <p className="text-xs leading-relaxed text-muted">
        {shown.length === active.length ? `${active.length} ${active.length === 1 ? 'contestant' : 'contestants'}` : `${shown.length} of ${active.length} contestants`}
        {livePreviews ? '. Live previews run only for tiles on screen.' : '. Live previews are off; tiles show the last screenshot.'}{' '}
        Contestants are not notified when you look.
      </p>

      {removed.length > 0 && (
        <details className="group rounded-xl border border-border bg-surface">
          <summary className="flex cursor-pointer select-none items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm font-medium text-fg outline-none focus-visible:ring-3 focus-visible:ring-accent/25">
            <span>
              Removed <span className="tabular-nums text-muted">{removed.length}</span>
            </span>
            <span className="text-xs font-normal text-muted group-open:hidden">Show</span>
            <span className="hidden text-xs font-normal text-muted group-open:inline">Hide</span>
          </summary>
          <div className="border-t border-border p-3 sm:p-4">
            {shownRemoved.length === 0 ? (
              <p className="text-[13px] text-muted">No removed contestant matches the search.</p>
            ) : (
              <ul className={gridClass}>
                {shownRemoved.map((p) => (
                  <li key={p.id} className="min-w-0">
                    {/* Removed contestants keep a still picture: nothing of theirs is run for the board. */}
                    <BoardTile participant={p} now={now} large={large} livePreviews={false} onOpen={setOpenId} />
                  </li>
                ))}
              </ul>
            )}
          </div>
        </details>
      )}

      {opened && (
        <ParticipantPanel
          key={opened.id}
          hackathonId={hackathonId}
          snapshot={opened}
          defaultBudgetUsd={source.hackathon.settings?.perUserBudgetUsd ?? null}
          now={now}
          onClose={() => setOpenId(null)}
          refresh={refresh}
        />
      )}
    </div>
  );
}
