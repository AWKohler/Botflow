'use client';

/**
 * The hackathon's own Claude and ChatGPT sign-ins. They are separate from the
 * admin's personal account and only serve lineup entries set to use them.
 * The steps and wording follow Settings → Connections.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2 } from 'lucide-react';
import type { AdminDetailResponse } from '@/lib/hackathon/admin-types';
import { Badge, Notice } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { TextInput } from '@/components/ui/field';
import { useToast } from '@/components/ui/toast';
import { ApiError, adminApi } from './data';
import { ConfirmDialog, CopyButton, Spinner, errorText } from './lineup-parts';

interface PlanProps {
  hackathonId: string;
  detail: AdminDetailResponse;
  refresh: () => Promise<void>;
}

/** "in 40 minutes", "today at 3:42 PM", "Dec 4 at 9:00 AM". */
function whenText(at: number | null | undefined, now: number): string | null {
  if (!at || !Number.isFinite(at)) return null;
  const diff = at - now;
  if (diff <= 0) return 'on the next request';
  if (diff < 60 * 60_000) return `in ${Math.max(1, Math.round(diff / 60_000))} min`;
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const sameDay = new Date(now).toDateString() === date.toDateString();
  return sameDay ? `today at ${time}` : `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} at ${time}`;
}

function usedBy(detail: AdminDetailResponse, source: 'claude-plan' | 'chatgpt-plan'): number {
  return (detail.models ?? []).filter((m) => m.source === source).length;
}

function ConnectionCard({
  title,
  description,
  connected,
  status,
  action,
  children,
}: {
  title: string;
  description: ReactNode;
  connected: boolean;
  status?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <Card className="p-4 sm:p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-fg">{title}</h3>
            {connected ? (
              <Badge tone="success">
                <CheckCircle2 className="h-3 w-3" /> Connected
              </Badge>
            ) : (
              <Badge tone="neutral">Not connected</Badge>
            )}
          </div>
          <p className="mt-1 text-[13px] leading-relaxed text-muted">{description}</p>
          {status && <p className="mt-1 text-xs leading-relaxed text-muted">{status}</p>}
        </div>
        {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
      </div>
      {children}
    </Card>
  );
}

/** The pasted value may be the whole callback address or the code with "#state" on the end. */
function extractCode(input: string): string {
  const trimmed = input.trim();
  try {
    const code = new URL(trimmed).searchParams.get('code');
    if (code) return code;
  } catch {
    // Not an address: treat it as the code.
  }
  return trimmed.split('#')[0];
}

function ClaudePlan({ hackathonId, detail, refresh }: PlanProps) {
  const { toast } = useToast();
  const connection = detail.connections?.claude;
  const connected = Boolean(connection?.connected);
  const [step, setStep] = useState<'idle' | 'starting' | 'connecting' | 'exchanging'>('idle');
  const [authUrl, setAuthUrl] = useState('');
  const [verifier, setVerifier] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const entries = usedBy(detail, 'claude-plan');

  const cancel = () => {
    setStep('idle');
    setCode('');
    setVerifier('');
    setAuthUrl('');
    setError(null);
  };

  const start = async () => {
    setError(null);
    setStep('starting');
    try {
      const res = await adminApi<{ authUrl: string; verifier: string }>(`/${hackathonId}/connections`, {
        body: { provider: 'claude', action: 'start' },
      });
      setAuthUrl(res.authUrl);
      setVerifier(res.verifier);
      setStep('connecting');
      window.open(res.authUrl, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setError(errorText(err));
      setStep('idle');
    }
  };

  const exchange = async () => {
    const value = extractCode(code);
    if (!value || step === 'exchanging') return;
    setError(null);
    setStep('exchanging');
    try {
      await adminApi(`/${hackathonId}/connections`, { body: { provider: 'claude', action: 'exchange', code: value, verifier } });
      await refresh();
      cancel();
      toast({ title: 'Claude connected', description: 'Lineup models on the Claude plan now use this sign-in.' });
    } catch (err) {
      setError(errorText(err));
      setStep('connecting');
    }
  };

  const disconnect = async () => {
    setDisconnecting(true);
    setDisconnectError(null);
    try {
      await adminApi(`/${hackathonId}/connections`, { body: { provider: 'claude', action: 'disconnect' } });
      await refresh();
      setConfirming(false);
      toast({ title: 'Disconnected', description: 'The hackathon’s Claude plan is no longer connected.' });
    } catch (err) {
      setDisconnectError(errorText(err));
    } finally {
      setDisconnecting(false);
    }
  };

  const refreshes = whenText(connection?.expiresAt, detail.serverNow || Date.now());

  return (
    <ConnectionCard
      title="Claude plan"
      description="A Claude Pro or Max plan for this hackathon. It serves lineup models set to Claude plan, through Claude Code."
      connected={connected}
      status={
        connected
          ? `${refreshes ? `The sign-in refreshes ${refreshes}, on its own. ` : ''}${entries === 1 ? '1 lineup model uses it.' : `${entries} lineup models use it.`}`
          : entries > 0
            ? `${entries === 1 ? '1 lineup model is' : `${entries} lineup models are`} waiting for it.`
            : undefined
      }
      action={
        connected ? (
          <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
            Disconnect
          </Button>
        ) : step === 'idle' || step === 'starting' ? (
          <Button variant="secondary" size="sm" onClick={() => void start()} disabled={step === 'starting'}>
            {step === 'starting' && <Spinner />}
            Connect
          </Button>
        ) : null
      }
    >
      {!connected && step === 'idle' && error && (
        <Notice tone="danger" role="alert" className="mt-3">
          {error}
        </Notice>
      )}
      {!connected && (step === 'connecting' || step === 'exchanging') && (
        <div className="mt-4 space-y-3 rounded-xl border border-border bg-bg p-4">
          <ol className="list-inside list-decimal space-y-1 text-[13px] leading-relaxed text-muted">
            <li>Complete authorization in the tab that opened, with the Claude account whose plan should serve the hackathon.</li>
            <li>Claude then shows a code. Copy it, or copy the full address of that page.</li>
            <li>
              Paste it below and choose <strong className="font-medium text-fg">Connect</strong>.
            </li>
          </ol>
          {error && (
            <p role="alert" className="text-xs font-medium text-danger">
              {error}
            </p>
          )}
          <div className="flex flex-col gap-2 sm:flex-row">
            <TextInput
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void exchange();
              }}
              placeholder="Paste the code, or the full address…"
              aria-label="Code from Claude"
              disabled={step === 'exchanging'}
              className="flex-1 font-mono text-[13px]"
            />
            <Button onClick={() => void exchange()} disabled={!code.trim() || step === 'exchanging'}>
              {step === 'exchanging' ? (
                <>
                  <Spinner /> Connecting…
                </>
              ) : (
                'Connect'
              )}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <button type="button" onClick={() => window.open(authUrl, '_blank', 'noopener,noreferrer')} className="text-xs text-muted underline hover:text-fg">
              Re-open authorization page
            </button>
            <button type="button" onClick={cancel} className="text-xs text-muted underline hover:text-fg">
              Cancel
            </button>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        title="Disconnect the Claude plan?"
        description={
          entries > 0
            ? `${entries === 1 ? '1 lineup model uses' : `${entries} lineup models use`} it and will stop answering until you connect a plan again.`
            : 'No lineup model uses it right now.'
        }
        confirmLabel="Disconnect"
        busy={disconnecting}
        error={disconnectError}
        onConfirm={() => void disconnect()}
        onClose={() => {
          setConfirming(false);
          setDisconnectError(null);
        }}
      />
    </ConnectionCard>
  );
}

interface DeviceCode {
  userCode: string;
  verificationUrl: string;
  deviceAuthId: string;
  intervalMs: number;
}

const DEVICE_TIMEOUT_MS = 10 * 60_000;

function ChatGptPlan({ hackathonId, detail, refresh }: PlanProps) {
  const { toast } = useToast();
  const connection = detail.connections?.chatgpt;
  const connected = Boolean(connection?.connected);
  const [starting, setStarting] = useState(false);
  const [device, setDevice] = useState<DeviceCode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const entries = usedBy(detail, 'chatgpt-plan');
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  const start = async () => {
    setError(null);
    setStarting(true);
    try {
      const res = await adminApi<{ user_code: string; verification_url: string; device_auth_id: string; interval?: number }>(
        `/${hackathonId}/connections`,
        { body: { provider: 'chatgpt', action: 'start' } },
      );
      setDevice({
        userCode: res.user_code,
        verificationUrl: res.verification_url,
        deviceAuthId: res.device_auth_id,
        intervalMs: Math.max(Number(res.interval) || 5, 3) * 1_000,
      });
      window.open(res.verification_url, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setStarting(false);
    }
  };

  const onSuccess = useCallback(async () => {
    await refreshRef.current();
    setDevice(null);
    toast({ title: 'ChatGPT connected', description: 'Lineup models on the ChatGPT plan now use this sign-in.' });
  }, [toast]);

  // One check at a time: a slow check (saving the sign-in can wait on a token
  // refresh) must not be overtaken by the next, which would redeem the same
  // code again and report a failure.
  useEffect(() => {
    if (!device) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + DEVICE_TIMEOUT_MS;
    const check = async () => {
      if (stopped) return;
      if (Date.now() > deadline) {
        setDevice(null);
        setError('The code expired before it was entered. Start again for a new one.');
        return;
      }
      try {
        const res = await adminApi<{ status: 'pending' | 'success' | 'failed' }>(`/${hackathonId}/connections`, {
          body: { provider: 'chatgpt', action: 'poll', device_auth_id: device.deviceAuthId, user_code: device.userCode },
        });
        if (stopped) return;
        if (res.status === 'success') {
          await onSuccess();
          return;
        }
        if (res.status === 'failed') {
          setDevice(null);
          setError('Device authorization failed. Start again for a new code.');
          return;
        }
      } catch {
        // A dropped request or a busy sign-in: keep waiting.
      }
      if (!stopped) timer = setTimeout(check, device.intervalMs);
    };
    timer = setTimeout(check, device.intervalMs);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [device, hackathonId, onSuccess]);

  const disconnect = async () => {
    setDisconnecting(true);
    setDisconnectError(null);
    try {
      await adminApi(`/${hackathonId}/connections`, { body: { provider: 'chatgpt', action: 'disconnect' } });
      await refresh();
      setConfirming(false);
      toast({ title: 'Disconnected', description: 'The hackathon’s ChatGPT plan is no longer connected.' });
    } catch (err) {
      // A 503 says the sign-in is being refreshed right now; its sentence is the one to show.
      setDisconnectError(err instanceof ApiError ? err.message : errorText(err));
    } finally {
      setDisconnecting(false);
    }
  };

  const refreshes = whenText(connection?.expiresAt, detail.serverNow || Date.now());

  return (
    <ConnectionCard
      title="ChatGPT plan"
      description="A ChatGPT plan for this hackathon. It serves lineup models set to ChatGPT plan, through Codex."
      connected={connected}
      status={
        connected
          ? `${connection?.accountId ? `Account ${connection.accountId}. ` : ''}${refreshes ? `The sign-in refreshes ${refreshes}, on its own. ` : ''}${entries === 1 ? '1 lineup model uses it.' : `${entries} lineup models use it.`}`
          : entries > 0
            ? `${entries === 1 ? '1 lineup model is' : `${entries} lineup models are`} waiting for it.`
            : undefined
      }
      action={
        connected ? (
          <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
            Disconnect
          </Button>
        ) : !device ? (
          <Button variant="secondary" size="sm" onClick={() => void start()} disabled={starting}>
            {starting && <Spinner />}
            Connect
          </Button>
        ) : null
      }
    >
      {!connected && !device && error && (
        <Notice tone="danger" role="alert" className="mt-3">
          {error}
        </Notice>
      )}
      {!connected && device && (
        <div className="mt-4 space-y-3 rounded-xl border border-border bg-bg p-4">
          <p className="text-sm text-fg">
            Go to{' '}
            <a href={device.verificationUrl} target="_blank" rel="noopener noreferrer" className="break-all font-medium underline">
              {device.verificationUrl}
            </a>{' '}
            and enter this code, signed in to the ChatGPT account whose plan should serve the hackathon:
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <code className="select-all rounded-lg border border-border bg-surface px-4 py-2 font-mono text-xl font-bold tracking-widest text-fg">
              {device.userCode}
            </code>
            <CopyButton text={device.userCode} label="Copy code" size="sm" />
          </div>
          <div className="flex items-center gap-2 text-xs text-muted" role="status">
            <Spinner className="h-3 w-3" />
            Waiting for authorization…
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <button
              type="button"
              onClick={() => window.open(device.verificationUrl, '_blank', 'noopener,noreferrer')}
              className="text-xs text-muted underline hover:text-fg"
            >
              Re-open verification page
            </button>
            <button type="button" onClick={() => setDevice(null)} className="text-xs text-muted underline hover:text-fg">
              Cancel
            </button>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        title="Disconnect the ChatGPT plan?"
        description={
          entries > 0
            ? `${entries === 1 ? '1 lineup model uses' : `${entries} lineup models use`} it and will stop answering until you connect a plan again.`
            : 'No lineup model uses it right now.'
        }
        confirmLabel="Disconnect"
        busy={disconnecting}
        error={disconnectError}
        onConfirm={() => void disconnect()}
        onClose={() => {
          setConfirming(false);
          setDisconnectError(null);
        }}
      />
    </ConnectionCard>
  );
}

export function PlanConnections(props: PlanProps) {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <ClaudePlan {...props} />
      <ChatGptPlan {...props} />
    </div>
  );
}
