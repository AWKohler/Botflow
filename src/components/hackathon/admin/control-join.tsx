'use client';

/**
 * How contestants get in: the code (big enough to read off a projector), the
 * address to type it at, and the switch that stops new arrivals.
 */
import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Notice } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import type { AdminHackathon } from '@/lib/hackathon/admin-types';
import { formatJoinCode, type HackathonStatus } from '@/lib/hackathon/shared';
import { adminApi } from './data';
import { ConfirmDialog, CopyButton, Panel, Spinner, useRun } from './parts';

/** Statuses in which the code lets a new contestant in (when joins are on). */
const JOINABLE: readonly HackathonStatus[] = ['open', 'live', 'paused'];

export function JoinCard({
  hackathonId,
  hackathon,
  status,
  contestants,
  refresh,
}: {
  hackathonId: string;
  hackathon: AdminHackathon;
  /** The status in force now. */
  status: HackathonStatus;
  /** Active contestants; null until the board has loaded. */
  contestants: number | null;
  refresh: () => Promise<void>;
}) {
  const { busy, error, run } = useRun(refresh);
  const [confirming, setConfirming] = useState(false);

  const code = formatJoinCode(hackathon.joinCode ?? '');
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const address = `${origin}/hackathon`;
  const shownAddress = address.replace(/^https?:\/\//, '');

  const max = hackathon.maxParticipants;
  const full = max != null && contestants != null && contestants >= max;
  const joinable = JOINABLE.includes(status);

  let joinNote: string;
  if (status === 'draft') joinNote = "The code won't work until you open the lobby.";
  else if (!joinable) joinNote = 'The build window is over, so nobody new can join.';
  else if (!hackathon.joinsOpen) joinNote = 'The code is turned away. Contestants already in are not affected.';
  else if (full) joinNote = 'Every place is taken. Raise the limit in Settings to let more in.';
  else joinNote = 'Anyone signed in to Botflow with the code can join.';

  return (
    <Panel title="Join" description="Contestants open the Hackathon tab and enter this code." className="h-full">
      <div className="rounded-lg border border-border bg-bg px-4 py-4 text-center inset-shadow-well">
        <div className="text-[11px] font-medium uppercase tracking-wider text-muted">Join code</div>
        <div className="mt-1 select-all break-all font-mono text-[clamp(2rem,9vw,2.75rem)] font-semibold leading-tight tracking-[0.14em] text-fg">
          {code || '—'}
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
          <CopyButton value={code} label="Copy join code">
            Copy code
          </CopyButton>
          <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => setConfirming(true)}>
            {busy === 'regenerate_code' ? <Spinner /> : <RefreshCw aria-hidden className="h-3.5 w-3.5" strokeWidth={1.75} />}
            New code
          </Button>
        </div>
      </div>

      <div className="mt-3 flex items-center gap-2 rounded-lg border border-border px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="text-[11px] text-muted">Where to enter it</div>
          <div className="truncate font-mono text-[13px] text-fg" title={address}>
            {shownAddress}
          </div>
        </div>
        <CopyButton value={address} label="Copy the address" size="icon-sm" variant="ghost" />
      </div>

      <div className="mt-4 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div id="hk-joins-label" className="text-sm font-medium text-fg">
            Taking new contestants
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted">{joinNote}</p>
        </div>
        <span className="flex shrink-0 items-center gap-2 pt-0.5">
          {busy === 'joins' && <Spinner className="text-muted" />}
          <Switch
            checked={Boolean(hackathon.joinsOpen)}
            disabled={busy !== null}
            aria-label="Taking new contestants"
            onChange={(next) => void run('joins', () => adminApi(`/${hackathonId}`, { method: 'PATCH', body: { joinsOpen: next } }))}
          />
        </span>
      </div>

      <div className="mt-4 flex items-baseline justify-between gap-3 border-t border-border pt-3 text-sm">
        <span className="text-muted">Contestants</span>
        <span className="tabular-nums text-fg">
          <span className="font-semibold">{contestants == null ? '—' : contestants.toLocaleString('en-US')}</span>
          {max != null && <span className="text-muted"> of {max.toLocaleString('en-US')} places</span>}
          {full && <span className="ml-1.5 font-medium text-warning">Full</span>}
        </span>
      </div>

      {error && (
        <Notice tone="danger" role="alert" className="mt-3">
          {error}
        </Notice>
      )}

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title="Make a new join code?"
        confirmLabel="Make a new code"
        busy={busy === 'regenerate_code'}
        onConfirm={async () => {
          await run('regenerate_code', () => adminApi(`/${hackathonId}/control`, { method: 'POST', body: { action: 'regenerate_code' } }));
          setConfirming(false);
        }}
      >
        <p>
          <span className="font-mono font-medium text-fg">{code}</span> stops working right away, so anything showing the
          old code (a slide, a message) will be out of date.
        </p>
        <p>Contestants who have already joined stay in.</p>
      </ConfirmDialog>
    </Panel>
  );
}
