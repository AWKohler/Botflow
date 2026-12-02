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

As with every agent, the turn's tokens can be read by anyone able to inspect
processes in the sandbox while the turn runs (they are in Codex's
environment and command line). The agent's own commands don't inherit them
(`shell_environment_policy.exclude`), and the bridge deletes its config file
as soon as it has read it, but what actually bounds a copy is this:

- it is revoked when the turn ends (the bridge's turn-finished notify, sent
  after Codex has exited), or by the next turn or Stop;
- no proxy token lives longer than 6 hours, however often it is used;
- for Codex the model allowlist is enforced (only the turn's model), it can
  only reach `responses` / `responses/compact`, and it is rate-limited per
  user.

ChatGPT token refresh happens only in the proxy, one per user at a time
(a Redis lock), always decided on the credentials as stored once the lock is
held (a refresh token is single-use; resending a used one can revoke the
sign-in). The call to OpenAI times out well inside the lock's 30 seconds,
and a refresh renews the lock before it saves, saving only while it still
holds it. A refreshed pair that can't be saved is kept in Redis for as
long as it is usable (its expiry plus a day, at most 30 days) and saved by the
next request that holds the lock. Sign-in and disconnect take the same lock
(waiting past its lifetime, otherwise asking the user to try again; they
never write without it), drop any kept pair, and bump a per-user sign-in
generation that a refresh checks before saving, as a second line of defence.
The sign-in screen checks one at a time, and a check that finds the lock
busy leaves the code unredeemed for the next one. A dead sign-in is caught
before the turn starts (`codex_reconnect`).

Old sandboxes may still hold real tokens from the OpenCode path: the first
Codex turn in a project deletes them. Nothing is adopted from the file
(anything in the sandbox can write it); a rotation the old path never saved
costs one reconnect.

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
  `interrupted`). Codex starts commands in their own process groups, which
  a stop that kills Codex first (the shared stop script signals the bridge's
  children before the bridge) leaves re-parented. So Codex runs with a
  per-turn marker variable that every command inherits, and on a stop or a
  failure the bridge freezes and kills every live process carrying it, plus
  whatever is (or was seen, and is still the same process by its start time)
  below Codex. Stop reaches the bridge as SIGTERM from the shared stop
  script; the bridge freezes, looks again and kills the turn's processes
  before anything else (Linux `/proc`; verified in a container with the
  production stop script and a command started 0.3s before the stop), then
  reports what the turn got to. A normal finish, or a failure Codex reports
  itself (a plan limit), only ends Codex, so a dev server the agent started in
  the background keeps running, as with the other agents. A command that
  drops the marker (`env -i`, `sudo`) and is re-parented before a stop
  reaches the bridge can escape the sweep if it started within the last
  two seconds (before it was first seen).
- Features that don't belong in a Botflow sandbox or could call other models
  are switched off on the command line (multi-agent, the guardian reviewer,
  image generation, browser and computer use): the proxy only allows the
  turn's model.
- `turn/completed` with status `failed` carries `codexErrorInfo`
  (`usageLimitExceeded`, `unauthorized`, `contextWindowExceeded`, or an
  object with `httpStatusCode`), classified in `failureFromCodexError`.

Deltas are coalesced per item (at most one event per 60 ms) so the event
file stays small: every reattach replays it from the start.

Messages sent into the turn are tracked as pending → accepted (Codex
answered `turn/steer`) → seen (its user-message item arrived). When the turn
ends, however it ends, an accepted one is reported as taken and anything not
confirmed goes back to the platform to be queued, so a message can at worst
run twice, never be lost.

Codex is installed once per sandbox under `~/.botflow/codex/v-<versions>`
(about 450 MB unpacked), built in a temporary directory and renamed into
place, so concurrent first turns and upgrades never disturb a running one.
Baking it into the sandbox image would remove the first-turn install.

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
