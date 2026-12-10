'use client';

/**
 * Settings → Simulators: which Macs run this hackathon's Swift projects'
 * simulators and device builds. None picked: the usual hosts (the Simulators
 * tab's rules). Picked: only those, whether or not they're kept to beta
 * users or switched off for everyone. Picking an unsecured host asks first.
 */
import { useState } from 'react';
import { ShieldAlert, ShieldCheck, ShieldHalf } from 'lucide-react';
import { Badge, Notice } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import type { AdminSimHostOption } from '@/lib/hackathon/admin-types';
import { runtimeDescription } from '@/lib/sim-hosts/model';
import { ConfirmDialog, Panel, SettingRow, errorText } from './lineup-parts';

const RUNTIME_BADGE = {
  isolated: { tone: 'success', icon: ShieldCheck, label: 'Fully isolated' },
  'build-isolated': { tone: 'success', icon: ShieldHalf, label: 'Build isolated' },
  unsecure: { tone: 'warning', icon: ShieldAlert, label: 'Unsecured · bare metal' },
} as const;

export function SimHostsPanel({
  hosts,
  picked,
  swiftAllowed,
  linkToHosts,
  save,
  onError,
}: {
  hosts: AdminSimHostOption[];
  /** settings.simHosts as saved. */
  picked: string[];
  /** Contestants can start Swift projects at all. */
  swiftAllowed: boolean;
  /** The viewer can open the Simulators tab (site owners only). */
  linkToHosts: boolean;
  save: (simHosts: string[], acknowledgeUnsecured: boolean) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [pending, setPending] = useState<string[] | null>(null);
  const [confirming, setConfirming] = useState<AdminSimHostOption | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  // Ids of hosts deleted since they were picked are dropped from view (and from the next save).
  const known = new Set(hosts.map((h) => h.id));
  const current = (pending ?? picked).filter((id) => known.has(id));
  const busy = pending !== null;
  const custom = current.length > 0;
  const unsecuredPicked = hosts.filter((h) => h.runtime === 'unsecure' && current.includes(h.id));

  const commit = async (next: string[], acknowledge: boolean) => {
    setPending(next);
    try {
      await save(next, acknowledge);
    } finally {
      setPending(null);
    }
  };

  const toggle = (host: AdminSimHostOption, on: boolean) => {
    if (on && host.runtime === 'unsecure') {
      setConfirmError(null);
      setConfirming(host);
      return;
    }
    const next = on ? [...current, host.id] : current.filter((id) => id !== host.id);
    commit(next, false).catch((err) => onError(errorText(err)));
  };

  const confirmUnsecured = async () => {
    if (!confirming) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      await commit([...current, confirming.id], true);
      setConfirming(null);
    } catch (err) {
      setConfirmError(errorText(err));
    } finally {
      setConfirmBusy(false);
    }
  };

  return (
    <Panel
      title="Simulators"
      description="The Macs that run the iOS simulator and device builds for this hackathon’s Swift projects."
      action={
        <Badge tone={custom ? 'accent' : 'neutral'}>{custom ? `${current.length} picked` : 'Usual hosts'}</Badge>
      }
    >
      <div className="space-y-4">
        <p className="text-[13px] leading-relaxed text-muted">
          <span className={custom ? undefined : 'font-medium text-fg'}>None picked:</span> the usual hosts, as set on the{' '}
          {linkToHosts ? (
            <a href="/panel/simulators" className="text-fg underline underline-offset-2 hover:text-accent">
              Simulators tab
            </a>
          ) : (
            'admin panel’s Simulators tab'
          )}
          . Hosts kept to beta users only serve contestants with beta access.
          <br />
          <span className={custom ? 'font-medium text-fg' : undefined}>Picked:</span> only those, even hosts kept to beta users or switched off
          for everyone else. App Store builds always use the usual hosts.
        </p>

        {!swiftAllowed && <Notice>Contestants can’t start Swift projects in this hackathon (New projects, above), so this has no effect.</Notice>}

        {hosts.length === 0 ? (
          <Notice>
            No simulator hosts are registered.{' '}
            {linkToHosts ? (
              <>
                Add them on the{' '}
                <a href="/panel/simulators" className="underline underline-offset-2">
                  Simulators tab
                </a>
                .
              </>
            ) : (
              'A site owner adds them in the admin panel.'
            )}
          </Notice>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {hosts.map((host) => {
              const on = current.includes(host.id);
              const runtime = RUNTIME_BADGE[host.runtime];
              const Icon = runtime.icon;
              return (
                <li key={host.id} className="px-3 py-3">
                  <SettingRow
                    title={host.name}
                    description={
                      <span className="mt-1 flex flex-wrap gap-1.5">
                        <Badge tone={runtime.tone} title={runtimeDescription(host.runtime)}>
                          <Icon className="h-3 w-3" /> {runtime.label}
                        </Badge>
                        <Badge tone="info">
                          macOS {host.macosVersion}
                          {host.chip ? ` · ${host.chip}` : ''}
                        </Badge>
                        {host.scope === 'beta' && <Badge tone="accent">Beta users only</Badge>}
                        {!host.serving && <Badge>Off for everyone</Badge>}
                      </span>
                    }
                    control={
                      <Switch
                        checked={on}
                        disabled={busy}
                        onChange={(next) => toggle(host, next)}
                        aria-label={`Use ${host.name} for this hackathon`}
                      />
                    }
                  />
                </li>
              );
            })}
          </ul>
        )}

        {unsecuredPicked.length > 0 && (
          <Notice tone="warning">
            Contestants’ code is compiled and run directly on {unsecuredPicked.map((h) => h.name).join(' and ')}, outside a VM. Only pick it for
            people you trust.
          </Notice>
        )}
      </div>

      <ConfirmDialog
        open={confirming !== null}
        title={`Use ${confirming?.name ?? 'this host'} for contestants?`}
        description="This host has an unsecured runtime: xcodebuild and the simulator run directly on the Mac, with no VM. Any contestant’s Swift project — its build scripts, package plugins and the app itself — runs there with that Mac’s access."
        confirmLabel="Use it anyway"
        variant="danger"
        busy={confirmBusy}
        error={confirmError}
        onConfirm={() => void confirmUnsecured()}
        onClose={() => setConfirming(null)}
      />
    </Panel>
  );
}
