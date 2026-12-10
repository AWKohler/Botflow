/**
 * Sample data for the dev-only hackathon harness (/dev/hackathon): a made-up
 * event with a dozen contestants, in whichever state the page asks for. Kept
 * in memory per page load, and changed by the harness's stubbed API the way
 * the real one would (start the clock, switch a model off, reveal a winner).
 */
import type {
  AdminDetailResponse,
  AdminSimHostOption,
  AdminHackathon,
  AdminJudgingResponse,
  AdminLiveResponse,
  AdminModel,
  AdminParticipant,
  AdminParticipantDetail,
  AdminProject,
  AdminUsage,
} from '@/lib/hackathon/admin-types';
import {
  effectiveStatus,
  hackathonBackendOf,
  hackathonPlatformsOf,
  type HackathonModelPublic,
  type HackathonStateResponse,
  type HackathonStatus,
} from '@/lib/hackathon/shared';

export const DEMO_ID = '00000000-0000-4000-8000-00000000d3a0';
const MIN = 60_000;

const PEOPLE = [
  ['Maya Okafor', 'Budget Buddy', 'A pocket budget that argues back'],
  ['Sam Lindqvist', 'Recipe Roulette', 'Dinner from whatever is left in the fridge'],
  ['Lee Tanaka', 'Standup Bingo', 'Bingo cards from your team’s catchphrases'],
  ['Priya Raman', 'Plant Parent', 'Reminders written in your plant’s voice'],
  ['Jonas Weber', 'Trail Mix', 'Hikes matched to how much you slept'],
  ['Aisha Bello', 'Pocket Tutor', 'Explain-it-again flashcards'],
  ['Diego Fuentes', 'Gig Ledger', 'Invoices for people who hate invoices'],
  ['Hana Kim', 'Moodboard Mixer', 'Palettes from song lyrics'],
  ['Tom Achterberg', 'Queue Skipper', 'Tells you the best time to go'],
  ['Zoë Marchetti-Vandenberghe', 'Neighbourly', 'Borrow a ladder from next door'],
  ['Omar Haddad', 'Shift Swap', 'Trade shifts without the group chat'],
  ['Ines Carvalho', 'Bedtime Atlas', 'A new made-up country every night'],
  ['Noah Brandt', 'Chore Wars', 'Housework with a leaderboard'],
  ['Yuki Sato', 'Tiny Habits', 'One small thing a day'],
] as const;

const PROMPTS = [
  'Add a dark mode toggle to the header and remember the choice',
  'Make the cards draggable and save the order',
  'The chart is cut off on phones, fix the layout',
  'Add sign in with email and a profile page',
  'Animate the list when an item is checked off',
  'Seed the database with twenty example recipes',
];

const uuid = (n: number, kind: string) => `${kind.padEnd(8, '0').slice(0, 8)}-0000-4000-8000-${String(n).padStart(12, '0')}`;

function usage(seed: number, plan: boolean): AdminUsage {
  const tokensIn = 180_000 + seed * 91_000;
  const tokensOut = 9_000 + seed * 4_300;
  const costMicros = Math.round(tokensIn * 0.35 + tokensOut * 9);
  const planMicros = plan ? Math.round(costMicros * 0.6) : 0;
  return {
    requests: 12 + seed * 7,
    tokensIn,
    tokensOut,
    cachedTokensRead: Math.round(tokensIn * 0.7),
    cachedTokensWrite: Math.round(tokensIn * 0.05),
    costMicros,
    planMicros,
    billedMicros: costMicros - planMicros,
  };
}

function sum(all: AdminUsage[]): AdminUsage {
  const zero: AdminUsage = { requests: 0, tokensIn: 0, tokensOut: 0, cachedTokensRead: 0, cachedTokensWrite: 0, costMicros: 0, planMicros: 0, billedMicros: 0 };
  return all.reduce(
    (a, b) => ({
      requests: a.requests + b.requests,
      tokensIn: a.tokensIn + b.tokensIn,
      tokensOut: a.tokensOut + b.tokensOut,
      cachedTokensRead: a.cachedTokensRead + b.cachedTokensRead,
      cachedTokensWrite: a.cachedTokensWrite + b.cachedTokensWrite,
      costMicros: a.costMicros + b.costMicros,
      planMicros: a.planMicros + b.planMicros,
      billedMicros: a.billedMicros + b.billedMicros,
    }),
    zero,
  );
}

const MODELS: AdminModel[] = [
  {
    id: uuid(1, 'model'), label: 'Free: Hackathon GPT 6.2 Sol med', glyph: '🚀', description: 'On the house. Good at most things.', enabled: true, sortOrder: 0,
    harness: 'codex', source: 'chatgpt-plan', baseModelId: 'gpt-6.2-sol', apiModelId: 'gpt-6.2-sol', effort: 'medium', endpointBaseUrl: null, hasEndpointKey: false,
    viaRelay: true, contextTokens: 1_050_000, supportsImages: true, priceInput: null, priceCachedInput: null, priceOutput: null, budgetUsd: null, perUserBudgetUsd: null,
    funding: 'plan', problem: null, spentMicros: 41_200_000,
  },
  {
    id: uuid(2, 'model'), label: 'Claude Sonnet 5.5', glyph: 'icon:anthropic', description: 'Careful, great at UI.', enabled: true, sortOrder: 1,
    harness: 'claude-code', source: 'claude-plan', baseModelId: 'claude-sonnet-5-5', apiModelId: 'claude-sonnet-5-5', effort: 'high', endpointBaseUrl: null, hasEndpointKey: false,
    viaRelay: false, contextTokens: 200_000, supportsImages: true, priceInput: null, priceCachedInput: null, priceOutput: null, budgetUsd: null, perUserBudgetUsd: 15,
    funding: 'plan', problem: null, spentMicros: 63_900_000,
  },
  {
    id: uuid(3, 'model'), label: 'Gemini 4 Neon', glyph: 'icon:sparkles', description: null, enabled: true, sortOrder: 2,
    harness: 'opencode', source: 'platform', baseModelId: 'gemini-4-neon', apiModelId: 'gemini-4-neon', effort: null, endpointBaseUrl: null, hasEndpointKey: false,
    viaRelay: false, contextTokens: 1_000_000, supportsImages: true, priceInput: null, priceCachedInput: null, priceOutput: null, budgetUsd: 60, perUserBudgetUsd: 8,
    funding: 'api', problem: null, spentMicros: 38_400_000,
  },
  {
    id: uuid(4, 'model'), label: 'Garage Qwen', glyph: '🔧', description: 'Runs on the organizer’s Mac Studio.', enabled: false, sortOrder: 3,
    harness: 'opencode', source: 'endpoint', baseModelId: null, apiModelId: 'qwen3.8-coder', effort: null, endpointBaseUrl: 'http://localhost:11434/v1', hasEndpointKey: false,
    viaRelay: true, contextTokens: 128_000, supportsImages: false, priceInput: null, priceCachedInput: null, priceOutput: null, budgetUsd: null, perUserBudgetUsd: null,
    funding: 'api', problem: null, spentMicros: 0,
  },
  {
    id: uuid(5, 'model'), label: 'Claude Fable 5.2', glyph: 'icon:trophy', description: 'The big one. Capped.', enabled: true, sortOrder: 4,
    harness: 'opencode', source: 'platform', baseModelId: 'claude-fable-5-2', apiModelId: 'claude-fable-5-2', effort: null, endpointBaseUrl: null, hasEndpointKey: false,
    viaRelay: false, contextTokens: 1_000_000, supportsImages: true, priceInput: null, priceCachedInput: null, priceOutput: null, budgetUsd: 100, perUserBudgetUsd: 10,
    funding: 'api', problem: 'Botflow has no API key for this provider (ANTHROPIC_API_KEY).', spentMicros: 96_500_000,
  },
];

export interface DemoState {
  hackathon: AdminHackathon;
  models: AdminModel[];
  /** Per criterion scores keyed by participant id. */
  scores: Record<string, Record<string, Record<string, number>>>;
  contestantJoined: boolean;
  mySubmission: string | null;
}

/** A fresh event in the given state. `origin` is where the sample apps are served from. */
export function createDemo(status: HackathonStatus, now = Date.now()): DemoState {
  const started = status !== 'draft' && status !== 'open';
  const over = status === 'ended' || status === 'judging' || status === 'complete';
  const startedAt = started ? now - (over ? 121 : 73) * MIN : null;
  const winner = uuid(1, 'part');
  return {
    hackathon: {
      id: DEMO_ID,
      name: 'Winter Build Jam',
      tagline: 'Three hours, one idea, ship it.',
      brief: [
        '## The theme: small tools for real days',
        '',
        'Build something a friend would actually open twice.',
        '',
        '- Work alone. One submission each.',
        '- Everything must be built during the clock.',
        '- Judged on idea, execution and polish.',
        '',
        '**Prizes:** the winner picks the next theme.',
      ].join('\n'),
      joinCode: 'K7M2QX',
      status,
      durationMinutes: 120,
      startedAt,
      endsAt: startedAt ? (over ? now - MIN : startedAt + 120 * MIN) : null,
      pausedRemainingMs: status === 'paused' ? 47 * MIN + 12_000 : null,
      joinsOpen: true,
      maxParticipants: 40,
      settings: {
        allowPersonalModels: false,
        convexMode: 'hackathon',
        platforms: 'both',
        backend: 'optional',
        totalBudgetUsd: 300,
        perUserBudgetUsd: 25,
        criteria: [
          { id: 'idea', label: 'Idea', max: 10, weight: 1 },
          { id: 'execution', label: 'Execution', max: 10, weight: 1 },
          { id: 'polish', label: 'Polish', max: 10, weight: 1 },
        ],
        submissionsLocked: status === 'judging' || status === 'complete',
        defaultModelId: MODELS[0].id,
      },
      awards: [
        { id: 'award-winner', title: 'Winner', participantId: over ? winner : null, revealedAt: null },
        { id: 'award-design', title: 'Best design', participantId: over ? uuid(8, 'part') : null, revealedAt: null },
        { id: 'award-crowd', title: 'Crowd favourite', participantId: over ? uuid(3, 'part') : null, revealedAt: null },
      ],
      announcement: started && !over ? { id: 'ann-1', text: 'Pizza is in the kitchen. Thirty minutes until the halfway demo.', at: new Date(now - 6 * MIN).toISOString() } : null,
      relay: { url: 'https://studio.tail1234.ts.net', hasSecret: true },
      createdAt: now - 3 * 24 * 60 * MIN,
    },
    models: MODELS.map((m) => ({ ...m })),
    scores: Object.fromEntries(
      PEOPLE.map((_, i) => [
        uuid(i + 1, 'part'),
        { idea: { Ann: 9 - (i % 4), Bo: 8 - (i % 3) }, execution: { Ann: 8 - (i % 5) * 0.5, Bo: 9 - (i % 4) }, polish: { Ann: 7 + ((i * 3) % 3), Bo: 8 - (i % 2) } },
      ]),
    ),
    contestantJoined: true,
    mySubmission: over ? uuid(1, 'proj') : null,
  };
}

function project(i: number, state: DemoState, now: number, origin: string): AdminProject {
  const status = effectiveStatus(state.hackathon, now);
  const building = status === 'live';
  const running = building ? i % 3 !== 2 : i % 2 === 0;
  return {
    id: uuid(i + 1, 'proj'),
    name: PEOPLE[i][1],
    thumbnailUrl: null,
    createdAt: (state.hackathon.startedAt ?? now) + (2 + i) * MIN,
    lastActiveAt: now - (building ? (i % 5) * 40_000 : (30 + i) * MIN),
    devServer: { running, previewUrl: running ? `${origin}/dev/hackathon/sample-app?seed=${i}` : null, updatedAt: now - 5 * MIN },
    publishedUrl: null,
    agent: building && i % 3 === 0 ? { backend: (['codex', 'claude-code', 'opencode'] as const)[i % 3], startedAt: now - (20 + i * 7) * 1000, threadTitle: PROMPTS[i % PROMPTS.length] } : null,
    open: building && i % 4 !== 3,
    lastPrompt: PROMPTS[i % PROMPTS.length],
    lastModel: state.models[i % 3].label,
  };
}

function participants(state: DemoState, now: number, origin: string): AdminParticipant[] {
  const status = effectiveStatus(state.hackathon, now);
  if (status === 'draft') return [];
  const started = status !== 'open';
  const over = status === 'ended' || status === 'judging' || status === 'complete';
  return PEOPLE.map(([name], i) => {
    const mine = started && i !== 12 ? [project(i, state, now, origin)] : [];
    return {
      id: uuid(i + 1, 'part'),
      userId: `user_demo_${i + 1}`,
      name,
      email: `${name.split(' ')[0].toLowerCase()}@example.com`,
      imageUrl: null,
      status: i === 13 && started ? 'removed' : 'active',
      joinedAt: now - (started ? 100 + i : 12 - (i % 10)) * MIN,
      budgetUsd: i === 4 ? 40 : null,
      usage: started ? usage(i, i % 2 === 0) : usage(0, false),
      lastActiveAt: mine[0]?.lastActiveAt ?? null,
      online: status === 'live' && i % 4 !== 3 && mine.length > 0,
      projects: mine,
      submission: over && mine[0] && i < 11 ? { projectId: mine[0].id, submittedAt: now - (20 - i) * MIN, note: PEOPLE[i][2] } : status === 'live' && i < 2 && mine[0] ? { projectId: mine[0].id, submittedAt: now - 3 * MIN, note: PEOPLE[i][2] } : null,
    } satisfies AdminParticipant;
  });
}

export function demoLive(state: DemoState, origin: string, now = Date.now()): AdminLiveResponse {
  const people = participants(state, now, origin);
  const active = people.filter((p) => p.status === 'active');
  const projects = active.flatMap((p) => p.projects);
  const started = state.hackathon.startedAt ?? now;
  const status = effectiveStatus(state.hackathon, now);
  const events = people.length
    ? [
        ...active.slice(0, 6).map((p, i) => ({
          id: `ev-turn-${i}`,
          type: 'turn_started',
          at: now - (i * 47 + 12) * 1000,
          userId: p.userId,
          who: p.name,
          data: { projectId: p.projects[0]?.id, projectName: p.projects[0]?.name ?? 'a project', model: state.models[i % 3].label, prompt: PROMPTS[i % PROMPTS.length] },
        })),
        { id: 'ev-sub', type: 'submitted', at: now - 3 * MIN, userId: active[1]?.userId ?? null, who: active[1]?.name ?? null, data: { name: PEOPLE[1][1] } },
        { id: 'ev-model', type: 'model_changed', at: now - 9 * MIN, userId: null, who: null, data: { label: 'Garage Qwen', change: 'off' } },
        { id: 'ev-ann', type: 'announcement', at: now - 6 * MIN, userId: null, who: null, data: { text: 'Pizza is in the kitchen.' } },
        ...active.slice(0, 5).map((p, i) => ({ id: `ev-proj-${i}`, type: 'project_created', at: started + (2 + i) * MIN, userId: p.userId, who: p.name, data: { name: p.projects[0]?.name ?? 'Untitled' } })),
        { id: 'ev-start', type: 'status', at: started, userId: null, who: null, data: { status: 'live' } },
        ...active.slice(0, 8).map((p, i) => ({ id: `ev-join-${i}`, type: 'joined', at: started - (10 - i) * MIN, userId: p.userId, who: p.name, data: {} })),
      ].filter((e) => status !== 'open' || e.type === 'joined')
    : [];
  const totals = sum(active.map((p) => p.usage));
  const buckets = status === 'open' || status === 'draft' ? [] : Array.from({ length: 15 }, (_, i) => ({
    at: started + i * 5 * MIN,
    billedMicros: Math.round((2 + Math.sin(i / 2) + i * 0.4) * 1_900_000),
    planMicros: Math.round((3 + Math.cos(i / 3) + i * 0.5) * 2_400_000),
    tokens: 400_000 + i * 90_000,
    requests: 40 + i * 6,
  }));
  return {
    serverNow: now,
    hackathon: state.hackathon,
    totals: {
      ...totals,
      participants: active.length,
      online: active.filter((p) => p.online).length,
      projects: projects.length,
      submissions: active.filter((p) => p.submission).length,
      agentsRunning: projects.filter((p) => p.agent).length,
      devServers: projects.filter((p) => p.devServer.running).length,
    },
    participants: people,
    events,
    buckets,
    models: state.models.filter((m) => m.spentMicros > 0).map((m, i) => ({ id: m.id, label: m.label, funding: m.funding, usage: usage(i + 3, m.funding === 'plan') })),
  };
}

export function demoDetail(state: DemoState, origin: string, now = Date.now()): AdminDetailResponse {
  return {
    serverNow: now,
    hackathon: state.hackathon,
    models: state.models,
    connections: {
      claude: { connected: true, expiresAt: now + 5 * 60 * MIN },
      chatgpt: { connected: true, accountId: 'acct_demo', expiresAt: now + 22 * 60 * MIN },
      convex: { connected: true, team: 'winter-jam' },
    },
    botflowModels: [
      { id: 'gpt-6-luna', displayName: 'GPT-6 Luna', provider: 'openai', apiModelId: 'gpt-6-luna', contextTokens: 1_050_000, supportsImages: true, priceInput: 0.1, priceCachedInput: 0.01, priceOutput: 0.5, keyConfigured: true },
      { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', provider: 'openai', apiModelId: 'gpt-6.2-sol', contextTokens: 1_050_000, supportsImages: true, priceInput: 2, priceCachedInput: 0.1, priceOutput: 10, keyConfigured: true },
      { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', provider: 'anthropic', apiModelId: 'claude-sonnet-5-5', contextTokens: 200_000, supportsImages: true, priceInput: 2, priceCachedInput: 0.1, priceOutput: 10, keyConfigured: false },
      { id: 'claude-fable-5-2', displayName: 'Claude Fable 5.2', provider: 'anthropic', apiModelId: 'claude-fable-5-2', contextTokens: 1_000_000, supportsImages: true, priceInput: 8, priceCachedInput: 0.2, priceOutput: 40, keyConfigured: false },
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', provider: 'google', apiModelId: 'gemini-4-neon', contextTokens: 1_000_000, supportsImages: true, priceInput: 3, priceCachedInput: 0.15, priceOutput: 15, keyConfigured: true },
      { id: 'grok-4.7', displayName: 'Grok 4.7', provider: 'xai', apiModelId: 'grok-4.7', contextTokens: 500_000, supportsImages: true, priceInput: 2, priceCachedInput: 0.5, priceOutput: 6, keyConfigured: true },
    ],
    origin,
    viewerIsOwner: true,
    simHosts: demoSimHosts,
  };
}

export const demoSimHosts: AdminSimHostOption[] = [
  { id: '0b6f1c2e-1d0a-4c8e-9a51-6f0c1e2d3a01', name: 'MacBook Air', runtime: 'build-isolated', scope: 'all', serving: true, macosVersion: '26.2', chip: 'M4' },
  { id: '0b6f1c2e-1d0a-4c8e-9a51-6f0c1e2d3a02', name: 'MacBook Pro', runtime: 'unsecure', scope: 'beta', serving: true, macosVersion: '27.0.1', chip: 'M5 Pro' },
  { id: '0b6f1c2e-1d0a-4c8e-9a51-6f0c1e2d3a03', name: 'Studio (spare)', runtime: 'isolated', scope: 'all', serving: false, macosVersion: '27.0', chip: 'M4 Max' },
];

export function demoJudging(state: DemoState, origin: string, now = Date.now()): AdminJudgingResponse {
  const people = participants(state, now, origin).filter((p) => p.status === 'active');
  const criteria = state.hackathon.settings.criteria ?? [];
  const maxTotal = criteria.reduce((s, c) => s + c.max * c.weight, 0);
  const submissions = people
    .filter((p) => p.submission && p.projects[0])
    .map((p) => {
      const scores = state.scores[p.id] ?? {};
      const total = criteria.reduce((s, c) => {
        const given = Object.values(scores[c.id] ?? {});
        return given.length ? s + (given.reduce((a, b) => a + b, 0) / given.length) * c.weight : s;
      }, 0);
      return {
        participantId: p.id,
        userId: p.userId,
        name: p.name,
        imageUrl: null,
        note: p.submission!.note,
        submittedAt: p.submission!.submittedAt,
        project: p.projects[0],
        scores,
        total: Math.round(total * 100) / 100,
        maxTotal,
        usage: p.usage,
      };
    })
    .sort((a, b) => b.total - a.total);
  return {
    serverNow: now,
    hackathon: state.hackathon,
    criteria,
    judges: ['Ann', 'Bo'],
    submissions,
    missing: people.filter((p) => !p.submission).map((p) => ({ participantId: p.id, name: p.name, projectCount: p.projects.length })),
  };
}

export function demoParticipant(state: DemoState, origin: string, participantId: string, now = Date.now()): AdminParticipantDetail | null {
  const people = participants(state, now, origin);
  const participant = people.find((p) => p.id === participantId);
  if (!participant) return null;
  const mine = participant.projects[0] ?? null;
  return {
    participant,
    usageByModel: state.models.slice(0, 3).map((m, i) => ({ id: m.id, label: m.label, funding: m.funding, usage: usage(i, m.funding === 'plan') })),
    project: mine,
    threads: mine ? [{ id: 't1', title: PROMPTS[0], updatedAt: now - 60_000, running: Boolean(mine.agent) }, { id: 't2', title: 'Fix the empty state', updatedAt: now - 30 * MIN, running: false }] : [],
    transcript: mine
      ? [
          { id: 'm1', role: 'user', text: `Build ${mine.name}: ${PEOPLE.find((p) => p[1] === mine.name)?.[2] ?? 'a small tool'}. Keep it to one screen.`, tools: [], at: now - 40 * MIN },
          { id: 'm2', role: 'assistant', text: 'I set up the layout with a list on the left and the details on the right, added the data model and seeded a few examples so the screen isn’t empty.', tools: ['read', 'write', 'write', 'bash', 'convex_deploy'], at: now - 38 * MIN },
          { id: 'm3', role: 'user', text: PROMPTS[0], tools: [], at: now - 12 * MIN },
          { id: 'm4', role: 'assistant', text: 'Done. The toggle is in the header; the choice is saved per device and follows the system setting until you pick one.', tools: ['edit', 'edit', 'bash'], at: now - 11 * MIN },
          { id: 'm5', role: 'user', text: PROMPTS[1], tools: [], at: now - 60_000 },
        ]
      : [],
  };
}

function publicModels(state: DemoState): HackathonModelPublic[] {
  return state.models
    .filter((m) => m.enabled)
    .map((m, i) => ({ id: m.id, label: m.label, glyph: m.glyph, description: m.description, harness: m.harness, supportsImages: m.supportsImages, contextTokens: m.contextTokens, exhausted: i === 3 }));
}

/** What a contestant's browser gets. `joined: false` shows the enter-a-code screen. */
export function demoContestant(state: DemoState, origin: string, now = Date.now()): HackathonStateResponse {
  const h = state.hackathon;
  const status = effectiveStatus(h, now);
  if (!state.contestantJoined || status === 'draft') {
    return { active: status !== 'draft', serverNow: now, hackathon: null, me: null, models: [], defaultModelId: null, projects: [], results: [], projectInHackathon: false };
  }
  const started = status !== 'open';
  const mine = started
    ? [0, 6].map((i) => ({ id: uuid(i + 1, 'proj'), name: PEOPLE[i][1], thumbnailUrl: null, createdAt: new Date((h.startedAt ?? now) + (2 + i) * MIN).toISOString(), updatedAt: new Date(now - (i + 1) * 4 * MIN).toISOString() }))
    : [];
  return {
    active: true,
    serverNow: now,
    hackathon: {
      id: h.id,
      name: h.name,
      tagline: h.tagline,
      brief: h.brief,
      status,
      durationMinutes: h.durationMinutes,
      startedAt: h.startedAt,
      endsAt: h.endsAt,
      pausedRemainingMs: h.pausedRemainingMs,
      allowPersonalModels: Boolean(h.settings.allowPersonalModels),
      submissionsLocked: Boolean(h.settings.submissionsLocked),
      providesConvex: h.settings.convexMode === 'hackathon',
      platforms: hackathonPlatformsOf(h.settings),
      backend: hackathonBackendOf(h.settings),
      databaseSource: h.settings.convexMode === 'hackathon' ? 'hackathon' : 'own',
      announcement: h.announcement,
      participantCount: 14,
    },
    me: { participantId: uuid(1, 'part'), displayName: PEOPLE[0][0], status: 'active', submittedProjectId: state.mySubmission, submittedAt: state.mySubmission ? new Date(now - 5 * MIN).toISOString() : null, submissionNote: state.mySubmission ? PEOPLE[0][2] : null },
    models: started || status === 'open' ? publicModels(state) : [],
    defaultModelId: h.settings.defaultModelId ?? null,
    projects: mine,
    results:
      status === 'complete'
        ? h.awards.map((a, i) => ({
            awardId: a.id,
            title: a.title,
            winner: a.revealedAt && a.participantId ? { participantId: a.participantId, displayName: PEOPLE[i === 0 ? 0 : i === 1 ? 7 : 2][0], projectName: PEOPLE[i === 0 ? 0 : i === 1 ? 7 : 2][1], isMe: i === 0 } : null,
          }))
        : [],
    projectInHackathon: started,
  };
}
