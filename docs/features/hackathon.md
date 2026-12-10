# Hackathon mode

The platform admin runs timed events from `/hackathon-admin`. Contestants join
with a code, build projects against a clock on a model lineup the admin
controls live, submit one project, and the admin judges and presents the
results on a projected stage.

Code: `src/lib/hackathon/` (rules, data, spend, proxy hook, admin views and
actions), `src/app/api/hackathon/**` (contestants), `src/app/api/hackathon-admin/**`
(admin), `src/components/hackathon/**` (UI), `scripts/hackathon-companion.mjs`
(relay on the admin's computer).

## Who is the admin

`isHackathonAdmin` (`src/lib/panel/auth.ts`): the site owners (`/panel`'s
`PANEL_ADMIN_USER_IDS`, else the built-in ids) plus the hackathon admins
(`HACKATHON_ADMIN_USER_IDS`, else `DEFAULT_HACKATHON_ADMIN_IDS` in
`src/lib/auth/policy.ts`). A hackathon admin who isn't an owner gets
`/hackathon-admin` only: no admin panel, no signing in as other users. They
can still do everything a hackathon needs, including Botflow-key lineup
entries with budgets and picking simulator hosts. Every
`/api/hackathon-admin` route answers 404 to anyone else (and to anyone
signed in as someone else) and refuses cross-site writes; the pages
redirect to `/projects`.

## Life of a hackathon

`hackathons.status`, always read through `effectiveStatus()`:

| Status | Contestants | Models |
|---|---|---|
| `draft` | can't see it; the code does nothing | — |
| `open` | lobby: can join; clock not started | — |
| `live` | clock running; new projects belong to the hackathon | lineup usable |
| `paused` | clock frozen (`paused_remaining_ms`) | refused, in words |
| `ended` | choose which project to submit | off |
| `judging` | submissions locked | off |
| `complete` | see the revealed awards | off |

Nothing flips a live hackathon to `ended` when time runs out: a `live` row
whose `ends_at` has passed reads as `ended` everywhere. Adding time to an
ended hackathon restarts the clock. `duration_minutes` follows every
add/remove so the progress bar stays the fraction of the build window.

The Hackathon tab shows for every signed-in user while any hackathon is
between `open` and `judging`, and for a hackathon's contestants for a week
after it completes. One hackathon at a time per person.

## Projects and threads

- A project belongs to a hackathon only when it is started for it: the
  Hackathon page's prompt box sends `/start?hackathon=<id>`, and
  `hackathonCreation()` (`src/lib/hackathon/creation.ts`) applies the
  hackathon's rules while its clock runs (not in the lobby or while paused).
  The project is then tagged in `hackathon_projects`; nothing is added to
  `projects`. Projects started anywhere else (the landing page, which shows
  contestants a notice pointing to the Hackathon page, `POST /api/projects`,
  the iOS app) are the person's own. Only tagged projects can be submitted or
  run the lineup.
- What can be started is set under Settings → New projects:
  `settings.platforms` (`both`, the default; `web`; `swift`) and
  `settings.backend` (`optional`, the default: contestants choose;
  `required`: every project gets one and "No backend" isn't offered; `off`:
  frontend only). The server enforces both; errors go back to
  `/hackathon?error=<code>`.
- A Swift project started for a hackathon may use Swift whatever its owner's
  plan (`swiftProjectForbidden` asks `hackathonGrantsSwift` when the plan says
  no), until a week after the results. Switching Swift off later doesn't take
  it away from projects already started.
- The prompt box also picks the lineup model the first thread runs
  (`hackathonModel=<entry id>`; left alone, the thread follows the default),
  and asks for the project's name, which the judges and the stage show.
- A thread's `chat_sessions.model` holds a Botflow model id or a hackathon
  reference: `hk:default` (whatever the default entry is at the time) or
  `hk:<entry id>`. `threadModel()` maps a reference to the default Botflow
  model, so the iOS app and older clients keep reading a valid id; the
  reference travels beside it as `hackathonModel` in thread responses. New
  threads in a live hackathon project start on `hk:default`.
- `selectHackathonModel()` (shared by browser and server) decides what a
  thread runs: its own entry while that is switched on, else the default
  entry, so switching a model off moves its threads instead of stranding them.
  One of the contestant's own models is honoured only when the hackathon
  allows personal models.

## A turn on a hackathon model

`startAgentTurn()` (`src/lib/agent/turn-start/index.ts`) is the one way a turn
starts. It asks `resolveHackathonTurn()`:

- not a hackathon turn (project not tagged, hackathon not live/paused, user
  not an active contestant, or a personal model where allowed) → the ordinary
  starter the caller derived;
- refused (paused, nothing switched on, entry has nothing to serve it, budget
  used up) → 422 with the sentence;
- a lineup entry → the starter for **the entry's agent**, with
  `ctx.hackathon` set. The starter skips everything about the user's own
  credentials, tier and credits, mints an LLM-proxy token with
  `credMode: "hackathon"` naming the entry, and points the agent at the proxy.

An entry is an agent plus a source:

| Source | Credential (never in the sandbox) | Agents | Proxy provider |
|---|---|---|---|
| `platform` | Botflow's provider key | OpenCode; Claude Code for Anthropic models; Codex for OpenAI models | the model's |
| `claude-plan` | the hackathon's Claude sign-in | Claude Code | `anthropic` |
| `chatgpt-plan` | the hackathon's ChatGPT sign-in | Codex | `codex` |
| `endpoint` | the endpoint's key | any (Claude Code → `/v1/messages`, Codex → `/responses`, OpenCode → `/chat/completions`, appended to the base URL) | `custom` |

The hackathon's sign-ins are stored under a service principal
(`hackathon:<id>`) in `service_credentials`, encrypted, and read through
`user-credentials.ts`, so the existing refresh code (including the ChatGPT
single-use-refresh-token locking) works unchanged and nothing touches the
admin's personal connections. They serve only the entries whose source names
them.

### The proxy hook (hot swap)

For a hackathon token the proxy loads the entry again on **every request**
(`src/lib/hackathon/proxy.ts`), so the admin's changes land mid-turn:

- switched off, paused, ended, or the contestant removed → refused. The
  message starts with `Hackathon: ` and `failures.ts` shows its sentence as
  is, whatever status carried it;
- the model behind the entry changed, same agent and provider → the request's
  `model` is rewritten to the new one;
- changed to another agent or provider → 409 "send your message again"; the
  next turn starts on the new agent;
- the entry's effort is pinned over what the agent asked for;
- an `endpoint` entry serves one model: every request is rewritten to it,
  including the agent's helper requests. Claude Code's background requests on
  other Claude models pass through on Anthropic upstreams.

Requests for an entry marked "route through my computer" go to
`<relay_url>/relay` with the real target and the shared secret in headers;
`scripts/hackathon-companion.mjs` checks the secret, refuses targets that
aren't a model provider, this machine or a private network (or `--allow`ed),
and streams the answer back. Botflow must reach the companion over https:
with Tailscale, `tailscale funnel`.

## Money

Every metered response is priced at list price in millionths of a dollar
(`requestCostMicros`): the admin's prices for an endpoint, else the Botflow
model's (long-context tiers included). `funding` says who paid: `api` (a
Botflow key or a priced endpoint: real money) or `plan` (a Claude/ChatGPT
plan). The admin's Usage tab can leave plan-covered usage out.

- Ledger: `hackathon_usage` per contestant, entry and funding;
  `hackathon_usage_buckets` per five minutes for the burn chart. Written only
  by the proxy. A hackathon turn writes nothing to `usage_records` and moves
  none of the user's credits.
- Budgets are checked per request against running totals in Redis
  (`hk:spend:*`), rebuilt from the ledger if Redis loses them. An entry's caps
  (for everyone, per contestant) count list price, plan or not; the
  hackathon's caps (total, per contestant, with a per-contestant override)
  count real money only. A request that starts inside a budget is let
  through; the next is refused with a 402 in the provider's error shape.

## Convex

With `settings.convexMode = "hackathon"` and a Convex account connected to the
hackathon (the normal Convex OAuth flow with `?hackathon=<id>`; the callback
stores the token on the service principal), every hackathon project that has a
backend gets its database on that account, whatever the contestant's own plan
or Convex connection: stored like bring-your-own Convex (`backendType:
'user'`), so no managed-Convex cap, poller or cleanup applies. Whether a
project has a backend at all follows `settings.backend`. With no account
connected, only projects without a backend can be started (none at all when
backends are required). Convex steps that need an OAuth token for such a
project (`convexOAuthTokenForProject`) use the hackathon's.

With `convexMode = "byoc"` contestants get their usual options (their plan's
managed backend, or their own Convex account), and a required backend that
those options can't provide is refused rather than dropped.

## Simulators

Settings → Simulators picks the Macs (rows of the Simulators tab's
`sim_hosts` registry) that run the hackathon's Swift projects' simulators
and device builds (`settings.simHosts`). None picked: the usual routing.
Picked: only those, whatever their scope (beta users only) or serving
switch, so a Mac can be kept out of service for everyone else and still run
the event. App Store builds keep the usual rules. Picking a host with the
`unsecure` runtime needs `acknowledgeUnsecured: true` in the PATCH (the
panel asks first): contestants' code then builds and runs on that Mac with
no VM.

`pickSimTarget(userId, { projectId })` asks `hackathonSimHostIds(projectId)`
(`src/lib/hackathon/creation.ts`, lazily imported), which answers for a
project started for a hackathon while that hackathon is in force (from the
start until a week after the results, like the Swift grant). If every picked
host has been deleted since, the usual routing applies. The device picker
asks `/api/swift-preview/devices?projectId=` so it offers what those hosts
have (the iPhone Duo, say).

## What the admin sees

`adminLive()` builds the board from the database and Redis only: turn records,
dev-server state and presence. It never wakes a sandbox, never marks the
admin present in a project and never moves a contestant's activity clocks. A
dev server's preview URL is a capability URL; the board and the stage load it
in an iframe as is. The one admin action that wakes a sandbox is "start the
dev server" (`POST …/projects/[projectId]`), for showing a submission after
its owner has left.

## The stage

`/hackathon-admin/<id>/stage` is the projected display: always dark, sized in
units of a 16:9 frame so it fills a projector. It follows the status from
scene to scene (lobby with the join code, the clock, time's up with the
submission tally, one submission per slide running live, the awards) and
never shows money. Awards are announced in the order they were set up with
the first one (the main prize) last: title, a few seconds of suspense, then
the reveal. Once results have been announced (status `complete`) a reveal
also marks the award revealed, so contestants' pages show it; stepping
through the awards before that is a rehearsal and publishes nothing. The backdrop and the victory effect (fireworks, confetti, light rays) are
WebGL (`stage/fx/`, three.js, loaded on demand); without WebGL, or with
reduced motion, a CSS version takes over.

Keys: Space / Enter / → (or a clicker's PageDown) next step, ← (PageUp) previous, 1–5 pick a scene, A or 0 back
to following the status, F fullscreen, R replay the effect, P prompt excerpts
in the ticker, S scores in the showcase, H or ? the key list.

## Trying it without an event

`/dev/hackathon` (development only, like `/dev/agent-timeline`) mounts the
real admin dashboard, stage and contestant screens against a made-up event
with a stubbed API: no database, no sign-in. Controls work on the sample
state, so the stage can be rehearsed (`/dev/hackathon/stage?status=complete`).

## Live updates

Contestants' pages poll `GET /api/hackathon` (one shared poll per page,
`use-hackathon.ts`): every 5 s while in a hackathon, once a minute otherwise.
Admin pages poll `…/live` every few seconds. Hot paths read through 60-second
Redis caches that every admin write drops (`touchHackathon`), so a change is
live within a poll or a request.

## Deploy

Run `node scripts/migrate-hackathons.mjs` (new tables only, idempotent)
**before** the code deploys: the Hackathon tab's check reads `hackathons` on
signed-in pages.

## Testing

`src/lib/hackathon/*.test.ts` (rules, lifecycle, joining, tagging, the server's
model decision, submissions, judging, the hackathon's Convex, the companion),
`src/lib/agent/turn-start/hackathon-turn.test.ts` (what each agent is handed),
`src/app/api/internal/llm-proxy/llm-proxy.hackathon.test.ts` (credentials,
hot swap, budgets, relay). Fixtures: `src/test/hackathon.ts`.

Looked at in headless Chrome through `/dev/hackathon` (desktop and phone,
light and dark, every stage scene including the reveal). Verified against the
real binary: OpenCode 1.19.0 accepts the generated
custom-endpoint provider (`npm: "@ai-sdk/openai-compatible"`) and completes a
turn through `<base>/chat/completions`. Not yet run in a real sandbox: a full
hackathon turn on each agent, and a plan-backed entry against the real
Claude / ChatGPT backends.
