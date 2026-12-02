'use client';

/**
 * "Route models through your computer": where the companion script on the
 * admin's machine is reached, the secret it is started with (shown once), and
 * a connection test.
 */
import { useState } from 'react';
import { CheckCircle2, XCircle } from 'lucide-react';
import type { AdminDetailResponse } from '@/lib/hackathon/admin-types';
import { Badge, Notice } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Field, TextInput } from '@/components/ui/field';
import { useToast } from '@/components/ui/toast';
import { adminApi } from './data';
import { ConfirmDialog, CopyLine, Panel, Spinner, errorText, useDraft } from './lineup-parts';

const COMPANION_PORT = 8787;
const FUNNEL_COMMAND = `tailscale funnel --bg ${COMPANION_PORT}`;
const companionCommand = (secret: string) => `node scripts/hackathon-companion.mjs --secret ${secret}`;

interface TestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
}

export function RelaySection({
  hackathonId,
  detail,
  refresh,
}: {
  hackathonId: string;
  detail: AdminDetailResponse;
  refresh: () => Promise<void>;
}) {
  const { toast } = useToast();
  const relay = detail.hackathon.relay ?? { url: null, hasSecret: false };
  const ready = Boolean(relay.url && relay.hasSecret);
  const url = useDraft(relay.url ?? '');
  const [busy, setBusy] = useState<'save' | 'test' | 'rotate' | 'remove' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);
  const [confirm, setConfirm] = useState<'rotate' | 'remove' | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const routed = (detail.models ?? []).filter((m) => m.viaRelay);

  const save = async (body: { url: string | null; rotate?: boolean }, kind: 'save' | 'rotate' | 'remove') => {
    setBusy(kind);
    setError(null);
    setConfirmError(null);
    try {
      const res = await adminApi<{ ok: boolean; secret?: string | null }>(`/${hackathonId}/connections`, {
        body: { provider: 'relay', action: 'save', ...body },
      });
      setTest(null);
      if (typeof res.secret === 'string' && res.secret) setSecret(res.secret);
      else if (kind === 'remove') setSecret(null);
      await refresh();
      url.reset();
      setConfirm(null);
      toast({
        title: kind === 'remove' ? 'Relay removed' : kind === 'rotate' ? 'New secret made' : 'Relay address saved',
        description: kind === 'rotate' ? 'Restart the companion with it.' : undefined,
      });
    } catch (err) {
      if (kind === 'save') setError(errorText(err));
      else setConfirmError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const runTest = async () => {
    setBusy('test');
    setError(null);
    try {
      setTest(await adminApi<TestResult>(`/${hackathonId}/connections`, { body: { provider: 'relay', action: 'test' } }));
    } catch (err) {
      setTest({ ok: false, message: errorText(err) });
    } finally {
      setBusy(null);
    }
  };

  const trimmed = url.value.trim();

  return (
    <Panel
      title="Route models through your computer"
      description="Requests for the lineup models you choose leave from your computer instead of Botflow’s servers: for a model running on your machine, or to keep a plan’s traffic on your own connection. It needs the companion script running on that computer, reachable from the internet (with Tailscale: tailscale funnel)."
      action={ready ? <Badge tone="success">Set up</Badge> : <Badge tone="neutral">Not set up</Badge>}
    >
      <div className="space-y-4">
        {!ready && !secret && (
          <ol className="list-inside list-decimal space-y-1.5 text-[13px] leading-relaxed text-muted">
            <li>
              On your computer, open port {COMPANION_PORT} to the internet:{' '}
              <code className="rounded bg-soft px-1 font-mono text-xs text-fg">{FUNNEL_COMMAND}</code>
            </li>
            <li>Paste the https address Tailscale prints below and save it. Botflow then makes a secret.</li>
            <li>Start the companion with that secret, then test the connection.</li>
          </ol>
        )}

        <form
          className="flex flex-col gap-2 sm:flex-row sm:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            if (trimmed && busy === null) void save({ url: trimmed }, 'save');
          }}
        >
          <Field label="Public https address of your computer" htmlFor={`relay-url-${hackathonId}`} className="min-w-0 flex-1">
            <TextInput
              id={`relay-url-${hackathonId}`}
              inputMode="url"
              value={url.value}
              onChange={(e) => {
                url.set(e.target.value);
                setError(null);
              }}
              placeholder="https://your-computer.your-tailnet.ts.net"
              aria-invalid={error ? true : undefined}
              className="font-mono text-[13px]"
            />
          </Field>
          <Button type="submit" variant={url.dirty || !ready ? 'default' : 'outline'} disabled={!trimmed || busy !== null || (ready && !url.dirty)}>
            {busy === 'save' && <Spinner />}
            {ready ? 'Save address' : 'Save and make a secret'}
          </Button>
        </form>
        {error && (
          <p role="alert" className="text-xs text-danger">
            {error}
          </p>
        )}

        {secret && (
          <Notice tone="warning" className="space-y-3 text-fg">
            <div>
              <div className="text-sm font-semibold text-fg">Copy the secret now</div>
              <p className="mt-0.5 text-[13px] leading-relaxed text-muted">
                It is shown this once. If you lose it, make a new one and restart the companion.
              </p>
            </div>
            <CopyLine text={secret} label="Copy secret" />
            <div className="space-y-1.5">
              <p className="text-[13px] text-muted">
                1. Start the companion on your computer, from the Botflow checkout. It listens on port {COMPANION_PORT}.
              </p>
              <CopyLine text={companionCommand(secret)} label="Copy command" />
            </div>
            <div className="space-y-1.5">
              <p className="text-[13px] text-muted">
                2. Open that port to the internet, if it isn’t already. Then paste the https address Tailscale prints into the field above.
              </p>
              <CopyLine text={FUNNEL_COMMAND} label="Copy command" />
            </div>
            <div className="flex justify-end">
              <Button variant="outline" size="sm" onClick={() => setSecret(null)}>
                I’ve copied it
              </Button>
            </div>
          </Notice>
        )}

        {ready && (
          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
            <Button variant="secondary" size="sm" onClick={() => void runTest()} disabled={busy !== null}>
              {busy === 'test' && <Spinner />}
              Test connection
            </Button>
            <Button variant="outline" size="sm" onClick={() => setConfirm('rotate')} disabled={busy !== null}>
              New secret
            </Button>
            <Button variant="danger-outline" size="sm" onClick={() => setConfirm('remove')} disabled={busy !== null}>
              Remove relay
            </Button>
            <span className="text-xs text-muted">
              {routed.length === 0 ? 'No lineup model is routed through it yet.' : routed.length === 1 ? '1 lineup model is routed through it.' : `${routed.length} lineup models are routed through it.`}
            </span>
          </div>
        )}

        {test && (
          <div
            role="status"
            className={`flex items-start gap-2 rounded-lg border px-3 py-2.5 text-[13px] leading-relaxed ${
              test.ok ? 'border-success-border bg-success-soft text-success' : 'border-danger-border bg-danger-soft text-danger'
            }`}
          >
            {test.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0" />}
            <span>
              <span className="font-medium">{test.ok ? 'Connected. ' : 'Not connected. '}</span>
              {test.message}
              {typeof test.latencyMs === 'number' && <span className="tabular-nums"> ({Math.round(test.latencyMs)} ms)</span>}
            </span>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirm === 'rotate'}
        title="Make a new secret?"
        description="The current secret stops working at once. The companion must be restarted with the new one before routed models answer again."
        confirmLabel="Make a new secret"
        variant="default"
        busy={busy === 'rotate'}
        error={confirmError}
        onConfirm={() => void save({ url: relay.url, rotate: true }, 'rotate')}
        onClose={() => {
          setConfirm(null);
          setConfirmError(null);
        }}
      />
      <ConfirmDialog
        open={confirm === 'remove'}
        title="Remove the relay?"
        description="Botflow forgets the address and the secret."
        confirmLabel="Remove relay"
        busy={busy === 'remove'}
        error={confirmError}
        onConfirm={() => void save({ url: null }, 'remove')}
        onClose={() => {
          setConfirm(null);
          setConfirmError(null);
        }}
      >
        {routed.length > 0 ? (
          <Notice tone="warning">
            {routed.length === 1 ? '1 lineup model is' : `${routed.length} lineup models are`} routed through it and will stop answering:{' '}
            {routed.map((m) => m.label).join(', ')}. Switch “Route through my computer” off on {routed.length === 1 ? 'it' : 'them'} first, or set the relay up again
            afterwards.
          </Notice>
        ) : (
          <p className="text-[13px] leading-relaxed text-muted">No lineup model is routed through it.</p>
        )}
      </ConfirmDialog>
    </Panel>
  );
}
