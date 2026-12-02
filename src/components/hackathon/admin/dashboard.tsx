'use client';

/**
 * The hackathon admin dashboard: one page, six tabs, fed by two polls (the
 * setup payload and the live board). Each tab lives in its own file and gets
 * the same props (AdminTabProps).
 */
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, MonitorPlay } from 'lucide-react';
import { BrandMark } from '@/components/site/SiteHeader';
import { UserButton } from '@/components/auth';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { buttonClass } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { cn } from '@/lib/utils';
import type { AdminDetailResponse, AdminLiveResponse } from '@/lib/hackathon/admin-types';
import { STATUS_LABEL, formatCountdown, hackathonClock, type HackathonStatus } from '@/lib/hackathon/shared';
import { useNow } from '@/components/hackathon/use-hackathon';
import { useAdminDetail, useAdminLive } from './data';
import { ControlTab } from './control-tab';
import { BoardTab } from './board-tab';
import { LineupTab } from './lineup-tab';
import { UsageTab } from './usage-tab';
import { JudgingTab } from './judging-tab';
import { SettingsTab } from './settings-tab';

export interface AdminTabProps {
  hackathonId: string;
  detail: AdminDetailResponse;
  /** The live board; null until its first answer. */
  live: AdminLiveResponse | null;
  /** Fetch setup and board again now. Call after every change. */
  refresh: () => Promise<void>;
}

const TABS = [
  { id: 'control', label: 'Control' },
  { id: 'board', label: 'Board' },
  { id: 'models', label: 'Models' },
  { id: 'usage', label: 'Usage' },
  { id: 'judging', label: 'Judging' },
  { id: 'settings', label: 'Settings' },
] as const;
type TabId = (typeof TABS)[number]['id'];

export const STATUS_TONE: Record<HackathonStatus, BadgeTone> = {
  draft: 'neutral',
  open: 'info',
  live: 'success',
  paused: 'warning',
  ended: 'warning',
  judging: 'accent',
  complete: 'neutral',
};

function tabFromLocation(): TabId {
  if (typeof window === 'undefined') return 'control';
  const tab = new URLSearchParams(window.location.search).get('tab');
  return TABS.some((t) => t.id === tab) ? (tab as TabId) : 'control';
}

export function HackathonDashboard({ hackathonId }: { hackathonId: string }) {
  const detail = useAdminDetail(hackathonId);
  const live = useAdminLive(hackathonId);
  const [tab, setTab] = useState<TabId>('control');
  useEffect(() => setTab(tabFromLocation()), []);
  // Settings is a long form: once opened it stays mounted (hidden) so text
  // typed there survives a look at another tab. The other tabs hold no drafts
  // and the board's live previews should stop when it isn't showing.
  const [settingsOpened, setSettingsOpened] = useState(false);
  useEffect(() => {
    if (tab === 'settings') setSettingsOpened(true);
  }, [tab]);

  const selectTab = (next: TabId) => {
    setTab(next);
    const url = new URL(window.location.href);
    if (next === 'control') url.searchParams.delete('tab');
    else url.searchParams.set('tab', next);
    window.history.replaceState(null, '', url);
  };

  const refreshDetail = detail.refresh;
  const refreshLive = live.refresh;
  const refresh = useCallback(async () => {
    await Promise.all([refreshDetail(), refreshLive()]);
  }, [refreshDetail, refreshLive]);

  // The clock in the header ticks from the freshest copy of the hackathon.
  const hackathon = live.data?.hackathon ?? detail.data?.hackathon ?? null;
  const serverNow = live.data?.serverNow ?? detail.data?.serverNow ?? 0;
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    if (serverNow) setOffset(serverNow - Date.now());
  }, [serverNow]);
  const now = useNow(1_000, Boolean(hackathon)) + offset;
  const clock = hackathon ? hackathonClock(hackathon, now) : null;

  if (!detail.data) {
    return (
      <div className="mx-auto max-w-7xl px-6 py-24 sm:px-10">
        {detail.loading ? (
          <p className="text-center text-sm text-muted">Loading the hackathon…</p>
        ) : (
          <EmptyState
            tone="danger"
            title="This hackathon couldn't be loaded"
            description={detail.error ?? 'It may have been deleted.'}
            action={
              <Link href="/hackathon-admin" className={buttonClass({ variant: 'outline' })}>
                All hackathons
              </Link>
            }
          />
        )}
      </div>
    );
  }

  const props: AdminTabProps = { hackathonId, detail: detail.data, live: live.data, refresh };
  const status = clock?.status ?? detail.data.hackathon.status;

  return (
    <>
      <header className="sticky top-0 z-20 border-b border-border bg-bg/85 backdrop-blur-lg">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-4 gap-y-2 px-6 py-2.5 sm:px-10">
          <Link href="/hackathon-admin" aria-label="All hackathons" className="flex shrink-0 items-center gap-2 rounded-md text-muted hover:text-fg">
            <ArrowLeft className="h-4 w-4" strokeWidth={1.75} />
            {/* On a phone the row is for the hackathon's name and its clock. */}
            <span className="max-sm:hidden">
              <BrandMark />
            </span>
          </Link>
          <div className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden">
            <h1 className="min-w-0 truncate text-[15px] font-semibold text-fg">{detail.data.hackathon.name}</h1>
            <Badge tone={STATUS_TONE[status]} className="shrink-0 whitespace-nowrap">{STATUS_LABEL[status]}</Badge>
            {clock && (status === 'live' || status === 'paused') && (
              <span className="shrink-0 font-mono text-sm tabular-nums text-fg" aria-label="Time left">
                {formatCountdown(clock.remainingMs)}
              </span>
            )}
          </div>
          <a
            href={`/hackathon-admin/${hackathonId}/stage`}
            target="_blank"
            rel="noreferrer"
            aria-label="Open stage"
            className={buttonClass({ variant: 'outline', size: 'sm' })}
          >
            <MonitorPlay className="h-3.5 w-3.5" strokeWidth={1.75} />
            {/* The icon alone on a phone, where the name and clock need the room. */}
            <span className="max-sm:hidden">Open stage</span>
          </a>
          <UserButton afterSignOutUrl="/" />
        </div>
        <nav aria-label="Hackathon admin" className="mx-auto flex max-w-7xl gap-1 overflow-x-auto px-5 pb-1.5 [scrollbar-width:none] sm:px-9 [&::-webkit-scrollbar]:hidden">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              aria-current={tab === t.id ? 'page' : undefined}
              onClick={() => selectTab(t.id)}
              className={cn(
                'shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium transition-colors pointer-coarse:py-2.5',
                tab === t.id ? 'bg-elevated text-fg' : 'text-muted hover:text-fg',
              )}
            >
              {t.label}
            </button>
          ))}
        </nav>
      </header>
      <main className="mx-auto max-w-7xl px-6 pb-24 pt-8 sm:px-10">
        {tab === 'control' && <ControlTab {...props} />}
        {tab === 'board' && <BoardTab {...props} />}
        {tab === 'models' && <LineupTab {...props} />}
        {tab === 'usage' && <UsageTab {...props} />}
        {tab === 'judging' && <JudgingTab {...props} />}
        {(settingsOpened || tab === 'settings') && (
          <div hidden={tab !== 'settings'}>
            <SettingsTab {...props} />
          </div>
        )}
      </main>
    </>
  );
}
