# OpenCode agent backend

Always on (the `NEXT_PUBLIC_OPENCODE_BACKEND_ENABLED` flag was removed when
the Botflow agent was retired). OpenCode serves EVERY model except personal-credential Anthropic traffic
(Claude OAuth per ToS and Anthropic BYOK both run on Claude Code), and ALL
provider traffic — platform, BYOK, and OAuth — transits the universal LLM
proxy: sandboxes hold turn-scoped `bfap_` tokens, never real credentials
(sole exception: Codex/ChatGPT-plan OAuth). Billing for platform-mode turns
happens at the proxy. See **docs/features/llm-proxy.md** for the routing
table, dialect metering, and rollout runbook. There is no fallback engine:
a turn that can't run returns 422 with a user-facing reason.

Pinned versions (env-overridable; installed locally in the sandbox under
`~/.botflow/opencode/`, no sudo):
- `opencode-ai` `1.19.0` (`BOTFLOW_OPENCODE_VERSION`) — bumped from `1.18.30`
  (2026-10-12) because 1.18.30's bundled catalog lacked five models from the
  October catalog (GPT-6.1 Sol, GPT-6 Luna, Claude Sonnet/Opus 5.5, Grok 4.7),
  so they ran with `reasoning`/`attachment` off and no context limit. 1.19.0
  dropped Kimi K2.7 Code from its catalog (the model has since left the
  lineup). The 2026-11 lineup (GPT-6.2 Astra/Sol, Claude Fable 5.2, Gemini 4
  Neon, DeepSeek V4.1 Flash 1017, Kimi K3.1 Pro) postdates 1.19.0, so each
  carries an explicit declaration (`CATALOG_GAP_DECLARATIONS` in
  `src/lib/agent/opencode/models.ts`, values from models.dev), verified to
  load in the 1.19.0 binary (`opencode models <provider> --verbose`). 1.19.6
  carries Fable 5.2, DeepSeek and Kimi K3.1 Pro; GPT-6.2 and Gemini 4 Neon are
  in no release yet.
  **Whenever a model is added or the pin moves, run**
  `node --import tsx scripts/check-opencode-catalog.ts` — it downloads the
  pinned binary and reports models it doesn't cover. The compatibility
  surfaces listed below were re-checked against the 1.19.0 binary (same counts
  as 1.18.30).
- Previously `1.18.30` — bumped from `1.17.18`
  (for GPT-6 Astra; the earlier bump `1.17.13 → 1.17.18` was for Grok 4.5).
  Astra shipped 2026-09-04 and only reaches the bundled models.dev catalog from
  `1.18.28` on — `gpt-6-astra` appears 63× in the `1.18.30` linux-x64 binary and
  0× in `1.17.18`. That catalog entry matters even though the bridge declares
  the model explicitly: the declaration is an empty override object, so the
  capability flags (`reasoning`, `attachment`, `tool_call`) come from the
  catalog, and `reasoning` is what routes a model down `/v1/responses` instead
  of `/v1/chat/completions`.

  The `1.18.0` major is a Desktop-app v2 migration; the `1.18.0–1.18.30` release
  notes show no breaking changes to the config schema, `auth.json`, SSE event
  shapes, or builtin tool names (the surfaces below are coupled to). Spot-
  checked against the `1.18.30` binary: the config keys we set (`autoupdate`,
  `small_model`, `permission.doom_loop`, `permission.external_directory`), the
  SSE event names we parse (`message.updated`, `message.part.updated`,
  `session.status`), the `step-start` part type and the `opencode server
  listening on` readiness line are all still present. A full in-sandbox turn is
  the last-mile check. The spike findings below remain from the `1.17.13` audit.
- `@modelcontextprotocol/sdk` `1.29.0` (`BOTFLOW_MCP_SDK_VERSION`) — used by
  the MCP tool script only. The bridge deliberately carries NO
  `@opencode-ai/sdk` dependency: it speaks plain fetch + SSE against four
  endpoints (`/session`, `/session/{id}/prompt_async`, `/session/{id}/abort`,
  `/event`) whose shapes were locked from the SDK's generated types at the
  pinned version.

Rate limit bucket: `opencode` (`RL_OPENCODE`, default 10/min).

## Text streaming at 1.19 (2026-11-28)

Recorded from a real turn on the pinned `1.19.0` binary: assistant text and
reasoning arrive as `message.part.delta` events (`{ partID, field: "text",
delta }`); `message.part.updated` fires only when a part starts and when it
ends. A translator that reads only `message.part.updated` shows each block
when it finishes, with no error. The translator reads both shapes. See
[agent integration](./agent-integration.md) for the recording workflow.

## Integration-spike findings (2026-07-03, opencode 1.17.13)

Everything below was verified against the real binary/SDK/source at the
pinned version — not docs. Re-verify on any version bump.

### auth.json (`~/.local/share/opencode/auth.json`)
- Shape (confirmed from a real installation + SDK `Auth` type):
  `{ "<providerID>": { type: "api", key } | { type: "oauth", access, refresh, expires } }`
  with `expires` in epoch ms. There is **no accountId field** on the OAuth
  entry (SDK `OAuth` type: `access/refresh/expires/enterpriseUrl?`).
- An OAuth entry beats an API key for the same provider — write exactly ONE
  `openai` entry per turn (OAuth preferred).
- Never write an `anthropic` entry (ToS: Claude plans → Claude Code only).
- `XDG_DATA_HOME` relocates the data dir (used by tests/spikes; in the
  sandbox we use the real `$HOME`).

### Provider ids (verified against the binary's catalog)
- `openai`, `google`, `fireworks-ai`, `togetherai`.
  (The docs' `together-ai` is wrong for 1.17.13 — the catalog resolves
  `togetherai`; `google-generative-ai` doesn't resolve, `google` does.)
- The BUNDLED models.dev snapshot lags our model registry (e.g. it has
  kimi-k2p6/minimax-m2p7 but not k2p7-code/m3). **Always declare our exact
  model ids under `provider.<id>.models.<modelID>` in the generated config**;
  never rely on the catalog knowing them.

### Server / serve
- Readiness stdout line: `opencode server listening on <url>`.
- `--port=0` is NOT honored (falls back to default 4096) — the bridge picks
  an explicit random high port and retries on collision.
- `OPENCODE_CONFIG_CONTENT` env carries the full per-turn config inline
  (highest file-level precedence; nothing written into the user's project).

### Events (SDK `Event` union at 1.17.13)
- There is **no `message.part.delta` event** and **no `question.*` events**
  (t3code was written against a different version). The vocabulary we use:
  - `message.part.updated` `{ part, delta? }` — text/reasoning parts carry
    accumulated `text` (+ optional delta); tool parts carry
    `{ callID, tool, state }` with state.status pending→running→completed/error.
  - `message.updated` `{ info }` — assistant messages carry
    `tokens {input, output, reasoning, cache{read,write}}` + `cost` + `error?`.
  - `session.status` `{ status: {type: "busy"|"idle"|"retry"} }`, `session.idle`.
  - `session.compacted` `{ sessionID }` — drives the compaction divider.
  - `session.error` `{ error }` — union includes `MessageAbortedError`, which
    the bridge treats as a NORMAL end (user abort), not an error.
  - `permission.updated` → reply `POST /session/{id}/permissions/{permissionID}`
    with `{ response: "once"|"always"|"reject" }` (defensive backstop; config
    already allows everything).
- Builtin tool ids: `invalid, question, bash, read, glob, grep, edit, write,
  task, webfetch, todowrite, websearch, skill, apply_patch`. The builtin
  `question` tool is disabled per-prompt (`tools: { question: false }`) in
  favor of our MCP `ask_question` (which renders the QuestionPrompt UI).

### Prompting
- `session.promptAsync` exists (204 + events); body supports per-prompt
  `model {providerID, modelID}`, `system`, `tools {name: boolean}`, and
  `parts` (TextPartInput | FilePartInput...). `directory` rides as a query
  param; `session.create` body is `{parentID?, title?}`.
- `FilePartInput`: `{ type: "file", mime, filename?, url }` — image delivery
  uses file:// URLs pointing at /tmp files the bridge writes (data: URIs
  unverified; check during e2e before relying on them).

### MCP
- Local server config: `mcp.<name> = { type: "local", command: [...],
  environment: {...}, enabled, timeout? }`. `timeout` is for FETCHING the
  tool list (default 5000ms) — set generously; tool-CALL timeout behavior is
  unverified and must be checked in e2e with a long-blocking `ask_question`.
- Tool naming (from source, `packages/opencode/src/mcp/catalog.ts` @v1.17.13):
  `sanitize(server) + "_" + sanitize(tool)` → ours surface as
  `botflow_convex_deploy`, `botflow_ask_question`, … The translator strips
  the `botflow_` prefix before parts reach the UI/history.

## Troubleshooting

- **Host (MCP) tools fail with "HTML parsing error" / non-JSON responses** on
  a preview deployment: Vercel Deployment Protection is intercepting the
  sandbox's callback POSTs to `/api/internal/claude-code-tool` with its HTML
  auth page. Fix: Project Settings → Deployment Protection → enable
  **Protection Bypass for Automation**, then redeploy — Vercel injects
  `VERCEL_AUTOMATION_BYPASS_SECRET` and the route forwards it (preview-only;
  never to prod sandboxes) as the `x-vercel-protection-bypass` header.
  Alternatively disable Vercel Authentication for previews on that project.
  NOTE: the Claude Code bridge has the same exposure on protected previews
  (its callHostTool sends no bypass header) — pre-existing, fix when the CC
  bridge migrates onto the shared definitions (TODO(opencode-phase-2)).

## Still to verify live (dev-deployment e2e)
- Codex OAuth end-to-end through opencode (token written by us → chatgpt
  backend call succeeds; refresh-token rotation behavior over multiple turns).
- MCP tool-CALL timeout vs our 5-minute blocking tools (`ask_question`,
  `initialize_stripe_payments`).
- file:// image parts reach the model on gpt/gemini.
- Whether opencode rewrites auth.json mid-turn (rotated refresh token needs
  persisting back — route reads it back after end_turn if so).

## Turn-lifecycle parity with Claude Code (2026-07-04)
Both in-sandbox agents now share the same durable-turn machinery (see
`claude-code/bridge-control.ts` + `turn-registry.ts`):
- Bridges tee NDJSON events to `/tmp/botflow-cc/turn-<id>.ndjson`, write the
  shared pidfile, and handle SIGTERM (CC interrupts claude; OpenCode aborts
  the session and SIGKILLs its server process group).
- One Redis turn record per project (`claude-code:turn:<projectId>`, with a
  `backend` field) drives `/api/agent/claude-code/{turn-status,reattach,stop}`
  — all three are backend-agnostic despite the legacy URL; reattach picks the
  translator from the record.
- Every new turn's spawn runs the prepare script: kill any previous bridge
  (either backend), revoke its tool token, sweep stale artifacts, clear the
  abort sentinel, pre-create the event file.
- Session ids persist EAGERLY on `session_started`; tool tokens use sliding
  TTL and are never revoked on stream teardown.
- The route no longer touches the abort sentinel on `req.signal` — a dropped
  connection is a reconnect case (client reattaches), not a stop. Explicit
  stops go through the stop route. The bridge watchdog is 60 min (was 20):
  it's the last line of defense, not the primary lifecycle mechanism.
- Waitable modal tools: the MCP script loops on `{pending, wait}` exactly like
  the CC bridge; `host-tools/definitions.ts` carries the honest
  still-pending-vs-dismissed descriptions.
