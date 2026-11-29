# Codex agent

OpenAI models on a user's **ChatGPT plan** run on OpenAI's own Codex agent
(the Codex CLI's `app-server`), inside the project's sandbox, the way Claude
models on a Claude plan run on Claude Code. Everything else (OpenAI on an API
key or plan credits, other providers) stays on OpenCode.

Code: `src/lib/agent/codex/` (setup, bridge, translator, session store,
prompt), `src/lib/agent/turn-start/codex.ts`, `/api/agent/codex`, and the
`codex` provider of the LLM proxy.

## No ChatGPT token in the sandbox

Codex is configured per turn, on the command line, with a custom model
provider:

```
model_provider = "botflow"
[model_providers.botflow]
base_url = "<origin>/api/internal/llm-proxy/codex"
env_key  = "BOTFLOW_LLM_TOKEN"        # the turn's bfap_ token
wire_api = "responses"
```

Codex then posts Responses API requests to `<base_url>/responses` with the
bfap_ token as a Bearer. The proxy resolves the token, refreshes the user's
ChatGPT access token server-side if needed (one refresh per user at a time:
a refresh token is single-use), swaps it in with the `chatgpt-account-id`
header and forwards to `https://chatgpt.com/backend-api/codex/responses`
(verified end to end against codex-cli 0.169 and 0.172 with a real ChatGPT
account). Usage is metered from `response.completed` like any Responses call
and recorded with credits = 0 (the user's plan pays).

So nothing personal is ever written into a sandbox, which is what lets shared
projects (and workspaces) use a ChatGPT plan. The old path — OpenCode with
real Codex tokens in its `auth.json`, turned off on shared projects — is
gone; `secureProjectForSharing` still purges any such file left behind.

As with every agent, the bfap_ token itself is readable by anyone who can run
commands in the sandbox while the turn lives (it sits in the bridge's config
and environment). It is turn-scoped, revoked by the next turn or Stop,
rate-limited per user at the proxy, and can only reach the Responses
endpoints.

## Protocol notes (codex-cli 0.172, pinned)

`app-server` speaks JSON-RPC 2.0, one JSON object per line on stdio. It is
marked experimental, so the version is pinned (`CODEX_VERSION`, override with
`BOTFLOW_CODEX_VERSION`) and the bridge is written against these names:

- `initialize` → `initialized`, then `thread/resume {threadId}` (falls back to
  `thread/start`) with `approvalPolicy: "never"`, `sandbox:
  "danger-full-access"` (the VM is the boundary), `model`, `modelProvider`,
  `developerInstructions` (Botflow's project context).
- `turn/start {threadId, input}`; text arrives as `item/agentMessage/delta`,
  reasoning summaries as `item/reasoning/summaryTextDelta`, command output as
  `item/commandExecution/outputDelta`, all between `item/started` and
  `item/completed`. `fileChange` items carry real unified diffs.
- `thread/tokenUsage/updated` gives the last request's input (the context
  size) and `modelContextWindow`; `account/rateLimits/updated` gives the plan
  windows with `resetsAt`, used to word a usage-limit failure.
- `turn/steer {expectedTurnId, clientUserMessageId}` delivers a message into
  the running turn; it shows up as a `userMessage` item whose `clientId` is
  ours, which is where the steer is placed.
- `turn/interrupt` stops the turn (`turn/completed` with status
  `interrupted`). Codex starts commands in their own process groups, so the
  bridge kills every descendant of the server when it exits.
- `turn/completed` with status `failed` carries `codexErrorInfo`
  (`usageLimitExceeded`, `unauthorized`, `contextWindowExceeded`, or an
  object with `httpStatusCode`), classified in `failureFromCodexError`.

Deltas are coalesced per item (at most one event per 60 ms) so the event
file stays small: every reattach replays it from the start.

The thread's Codex conversation lives under `~/.botflow/codex/home`
(CODEX_HOME, never a credential), and the Botflow thread → Codex thread id
pointer in Redis (`codex:thread-session:`). A fresh Codex thread (first turn,
or a rebuilt sandbox) is given the prior conversation as text; a resumed one
already has it.

## Testing

`src/lib/agent/__fixtures__/codex-*.ndjson` are real bridge recordings (a
Botflow tool + search + patch; a resumed turn with a steer; a turn stopped
mid-command), replayed through the translator in
`replay-fixtures.test.ts`. To record more without a sandbox: install
`@openai/codex@<pin>` in a scratch dir, dump `CODEX_BRIDGE_SOURCE` there,
point `provider.baseURL` at a local forwarder that swaps in a real ChatGPT
token, and run it with `BOTFLOW_CONFIG_PATH`, `BOTFLOW_EVENT_FILE`,
`BOTFLOW_WORKSPACE` and `BOTFLOW_CHECKPOINT_DIR`; scrub with
`scripts/agent-fixture.ts`.
