'use client';

/**
 * Dev-only: the real hackathon screens, fed by a made-up event instead of the
 * API. `fetch` is replaced for the hackathon endpoints only, and answers from
 * (and changes) the sample state the way the real routes would, so the
 * controls can be clicked through: start the clock, switch a model off,
 * reveal a winner. Everything else goes to the network as usual.
 */
import { LandingHackathonNotice } from '@/components/hackathon/landing-notice';
import { useEffect, useMemo, useRef, useState } from 'react';
import { HackathonDashboard } from '@/components/hackathon/admin/dashboard';
import { HackathonList } from '@/components/hackathon/admin/hackathon-list';
import { HackathonStage } from '@/components/hackathon/stage/stage';
import { HackathonHome } from '@/components/hackathon/participant/hackathon-home';
import { HackathonEditorBar } from '@/components/hackathon/participant/hackathon-editor-bar';
import { ModelSelector } from '@/components/ui/ModelSelector';
import { ToastProvider } from '@/components/ui/toast';
import type { HackathonStatus } from '@/lib/hackathon/shared';
import {
  DEMO_ID,
  createDemo,
  demoContestant,
  demoDetail,
  demoJudging,
  demoLive,
  demoParticipant,
  demoSimHosts,
  type DemoState,
} from './fixtures';

export type HarnessView = 'list' | 'admin' | 'stage' | 'home' | 'join' | 'editor' | 'picker' | 'landing';

const MIN = 60_000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Apply a control action to the sample event, like controlHackathon. */
function control(state: DemoState, body: { action?: string; minutes?: number; text?: string }) {
  const h = state.hackathon;
  const now = Date.now();
  switch (body.action) {
    case 'open':
      h.status = 'open';
      break;
    case 'back_to_draft':
      h.status = 'draft';
      break;
    case 'start':
      Object.assign(h, { status: 'live', startedAt: now, endsAt: now + h.durationMinutes * MIN, pausedRemainingMs: null });
      break;
    case 'pause':
      Object.assign(h, { status: 'paused', pausedRemainingMs: Math.max(0, (h.endsAt ?? now) - now) });
      break;
    case 'resume':
      Object.assign(h, { status: 'live', endsAt: now + (h.pausedRemainingMs ?? 0), pausedRemainingMs: null });
      break;
    case 'extend': {
      const delta = (body.minutes ?? 0) * MIN;
      h.durationMinutes = Math.max(1, h.durationMinutes + (body.minutes ?? 0));
      if (h.status === 'paused') h.pausedRemainingMs = Math.max(1000, (h.pausedRemainingMs ?? 0) + delta);
      else if (h.status === 'live' && (h.endsAt ?? 0) > now) h.endsAt = (h.endsAt ?? now) + delta;
      else Object.assign(h, { status: 'live', endsAt: now + delta, pausedRemainingMs: null });
      break;
    }
    case 'end':
      Object.assign(h, { status: 'ended', endsAt: now, pausedRemainingMs: null });
      break;
    case 'judging':
      h.status = 'judging';
      h.settings = { ...h.settings, submissionsLocked: true };
      break;
    case 'reopen_submissions':
      h.status = 'ended';
      h.settings = { ...h.settings, submissionsLocked: false };
      break;
    case 'complete':
      h.status = 'complete';
      break;
    case 'reopen':
      h.status = 'judging';
      break;
    case 'regenerate_code':
      h.joinCode = 'P4RTYZ';
      break;
    case 'announce':
      h.announcement = { id: `ann-${now}`, text: body.text ?? '', at: new Date(now).toISOString() };
      break;
    case 'clear_announcement':
      h.announcement = null;
      break;
  }
}

function install(state: DemoState): () => void {
  const real = window.fetch.bind(window);
  const origin = window.location.origin;
  const ADMIN = '/api/hackathon-admin/hackathons';

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, origin);
    const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
    const path = url.pathname;
    const body = (() => {
      try {
        return typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    })();

    if (path === '/api/hackathon') return json(demoContestant(state, origin));
    if (path === '/api/hackathon/join') {
      if (String(body.code ?? '').replace(/[^a-z0-9]/gi, '').toUpperCase() !== state.hackathon.joinCode) {
        return json({ error: "That code doesn't match a hackathon. Check it and try again.", reason: 'bad_code' }, 404);
      }
      state.contestantJoined = true;
      return json({ ok: true, hackathonId: DEMO_ID, name: state.hackathon.name });
    }
    if (path === '/api/hackathon/submit') {
      state.mySubmission = (body.projectId as string | null) ?? null;
      return json({ ok: true });
    }
    if (!path.startsWith(ADMIN)) return real(input, init);

    const rest = path.slice(ADMIN.length).split('/').filter(Boolean); // [id, section, sub]
    if (rest.length === 0) {
      if (method === 'POST') return json({ ok: true, id: DEMO_ID }, 201);
      const live = demoLive(state, origin);
      return json({
        serverNow: Date.now(),
        hackathons: [
          { ...state.hackathon, participantCount: live.totals.participants, projectCount: live.totals.projects, submissionCount: live.totals.submissions },
          { ...createDemo('complete').hackathon, id: '00000000-0000-4000-8000-00000000d3a1', name: 'Autumn Sprint', joinCode: 'B8WQ3N', participantCount: 22, projectCount: 31, submissionCount: 19 },
          { ...createDemo('draft').hackathon, id: '00000000-0000-4000-8000-00000000d3a2', name: 'Spring Thing', joinCode: 'T5HXR9', tagline: null, participantCount: 0, projectCount: 0, submissionCount: 0 },
        ],
      });
    }
    const [, section, sub] = rest;
    if (!section) {
      if (method === 'PATCH') {
        const { settings, acknowledgeUnsecured, ...top } = body as { settings?: Record<string, unknown>; acknowledgeUnsecured?: boolean };
        const picked = Array.isArray(settings?.simHosts) ? (settings.simHosts as string[]) : [];
        const before = state.hackathon.settings.simHosts ?? [];
        const unsecured = demoSimHosts.filter((h) => h.runtime === 'unsecure').map((h) => h.id);
        if (picked.some((id) => unsecured.includes(id) && !before.includes(id)) && !acknowledgeUnsecured) {
          return json({ error: 'That host runs contestants’ code outside a VM. Confirm the unsecured runtime warning to use it.' }, 409);
        }
        Object.assign(state.hackathon, top);
        if (settings) state.hackathon.settings = { ...state.hackathon.settings, ...settings };
        return json({ ok: true });
      }
      if (method === 'DELETE') return json({ ok: true });
      return json(demoDetail(state, origin));
    }
    if (section === 'live') return json(demoLive(state, origin));
    if (section === 'control') {
      control(state, body);
      return json({ ok: true });
    }
    if (section === 'judging') {
      if (method === 'PUT') {
        const reveal = body.reveal as { awardId: string; revealed: boolean } | undefined;
        const awards = body.awards as typeof state.hackathon.awards | undefined;
        const scores = body.scores as { participantId: string; criterionId: string; judge: string; score: number | null }[] | undefined;
        if (awards) state.hackathon.awards = awards.map((a) => ({ ...a, revealedAt: state.hackathon.awards.find((x) => x.id === a.id && x.participantId === a.participantId)?.revealedAt ?? null }));
        if (reveal) {
          state.hackathon.awards = state.hackathon.awards.map((a) =>
            a.id === reveal.awardId ? { ...a, revealedAt: reveal.revealed ? new Date().toISOString() : null } : a,
          );
        }
        for (const s of scores ?? []) {
          const forCriterion = ((state.scores[s.participantId] ??= {})[s.criterionId] ??= {});
          if (s.score == null) delete forCriterion[s.judge];
          else forCriterion[s.judge] = s.score;
        }
        return json({ ok: true });
      }
      return json(demoJudging(state, origin));
    }
    if (section === 'participants' && sub) {
      if (method === 'PATCH') return json({ ok: true });
      const detail = demoParticipant(state, origin, sub);
      return detail ? json(detail) : json({ error: 'Not found' }, 404);
    }
    if (section === 'projects' && sub) {
      await new Promise((r) => setTimeout(r, 1800));
      return json({ ok: true, previewUrl: `${origin}/dev/hackathon/sample-app?seed=${Number(sub.slice(-2)) || 1}` });
    }
    if (section === 'models') {
      if (sub && method === 'PATCH') {
        const model = state.models.find((m) => m.id === sub);
        if (model) Object.assign(model, body);
        return json({ ok: true });
      }
      if (sub && method === 'DELETE') {
        state.models = state.models.filter((m) => m.id !== sub);
        return json({ ok: true });
      }
      if (sub && method === 'POST') {
        await new Promise((r) => setTimeout(r, 900));
        return json({ ok: true, message: 'The model answered.', latencyMs: 812, status: 200, sample: 'ready' });
      }
      if (method === 'PUT') {
        const order = (body.order as string[]) ?? [];
        state.models.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
        return json({ ok: true });
      }
      return json({ ok: true, id: crypto.randomUUID() }, 201);
    }
    if (section === 'connections') {
      if (body.provider === 'relay' && body.action === 'test') return json({ ok: true, message: 'Connected to Botflow hackathon companion 1.0.0.', latencyMs: 96 });
      if (body.provider === 'relay') return json({ ok: true, secret: body.rotate ? 'bfrelay_demo_secret_shown_once' : null });
      if (body.provider === 'chatgpt' && body.action === 'start') return json({ user_code: 'WXYZ-1234', verification_url: 'https://auth.openai.com/codex/device', device_auth_id: 'demo', interval: 5 });
      if (body.provider === 'chatgpt' && body.action === 'poll') return json({ status: 'pending' });
      if (body.provider === 'claude' && body.action === 'start') return json({ authUrl: 'https://claude.ai/oauth/authorize?demo=1', verifier: 'demo' });
      return json({ ok: true });
    }
    return json({ ok: true });
  };
  return () => {
    window.fetch = real;
  };
}

function PickerDemo() {
  const [selected, setSelected] = useState<string | null>(null);
  const demo = useMemo(() => demoContestant(createDemo('live'), ''), []);
  return (
    <div className="flex min-h-screen items-end justify-center bg-bg p-10 pb-24">
      <div className="flex w-full max-w-md items-center justify-end rounded-2xl border border-border bg-surface p-2">
        <ModelSelector
          value="gpt-6-luna"
          onChange={() => setSelected(null)}
          providerAccess={{}}
          size="sm"
          variant="composer"
          openDirection="up"
          align="end"
          hackathon={{
            name: demo.hackathon!.name,
            models: demo.models,
            selectedId: selected ?? demo.defaultModelId,
            exclusive: true,
            onSelect: setSelected,
          }}
        />
      </div>
    </div>
  );
}

export function HackathonHarness({ view, status, joined }: { view: HarnessView; status: HackathonStatus; joined: boolean }) {
  const stateRef = useRef<DemoState | null>(null);
  const [ready, setReady] = useState(false);

  // The stub must be in place before any screen mounts and starts polling.
  useEffect(() => {
    const state = createDemo(status);
    state.contestantJoined = joined;
    stateRef.current = state;
    const uninstall = install(state);
    setReady(true);
    return uninstall;
  }, [status, joined]);

  if (!ready) return null;
  return (
    <ToastProvider>
      {view === 'list' && <HackathonList />}
      {view === 'admin' && <HackathonDashboard hackathonId={DEMO_ID} />}
      {view === 'stage' && <HackathonStage hackathonId={DEMO_ID} />}
      {(view === 'home' || view === 'join') && <HackathonHome />}
      {view === 'picker' && <PickerDemo />}
      {view === 'landing' && (
        // The notice a contestant sees above the landing page's prompt box.
        <div className="min-h-dvh bg-[var(--sand-bg)] px-4 pt-16 sm:px-6">
          <div className="mx-auto w-full max-w-3xl">
            <LandingHackathonNotice className="mb-5" />
            <div className="h-40 rounded-2xl border border-[var(--sand-border)] bg-[var(--sand-elevated)] sm:rounded-3xl" aria-hidden />
          </div>
        </div>
      )}
      {view === 'editor' && (
        <>
          <HackathonEditorBar projectId="00000001-0000-4000-8000-000000000001" />
          <div className="flex h-[calc(100dvh-var(--hackathon-bar-height,0px))] flex-col bg-surface md:flex-row">
            <div className="flex items-center justify-center border-border p-6 text-sm text-muted md:w-96 md:border-r">Agent panel</div>
            <div className="flex flex-1 items-center justify-center text-sm text-muted">Preview</div>
          </div>
        </>
      )}
    </ToastProvider>
  );
}
