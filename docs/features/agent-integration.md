# How agents are integrated

Botflow runs third-party coding agents (Claude Code, Codex, OpenCode) inside each
project's sandbox and presents them as one first-party experience. This page
records the decisions that hold that together and the traps behind them. The
code says what each piece does; this says why it is shaped the way it is.

Background reading: [multi-agent threads](./multi-agent-threads.md) for
threads, the queue and detached turns; [OpenCode agent](./opencode-agent.md)
and [Codex agent](./codex-agent.md) for those agents' protocol notes.

## One vocabulary between an agent and the screen

An agent's bridge writes its **native** events to the turn's event file. A
**translator** per agent turns those into the AI SDK stream plus a single set
of `data-agent-*` parts ([`stream-parts.ts`](../../src/lib/agent/stream-parts.ts)):

- every tool call becomes a **work item** with a kind (`file_change`,
  `command`, `read`, `search`, `todo_list`, `question`, `subagent`, …) and
  normalized fields ([`work-items.ts`](../../src/lib/agent/work-items.ts));
- a failed turn carries a **classified failure**
  ([`failures.ts`](../../src/lib/agent/failures.ts));
- each backend **declares what it can do**
  ([`capabilities.ts`](../../src/lib/agent/capabilities.ts)).

The panel renders by kind and reads capabilities. It never tests which agent
ran a turn. Adding an agent is a bridge, a translator that calls the shared
[`TurnEmitter`](../../src/lib/agent/translator-core.ts), a normalizer for its
tools, and a capabilities entry.

Rules that follow from this:

- **Classify from protocol signals, not text.** Claude Code reports retries
  (`system/api_retry`), plan limits (`rate_limit_event`) and results with a
  status; OpenCode reports named errors and a retry status. Text matching is
  the last resort, for bridge crashes only.
- **Declare only what the agent really does.** A capability left on that
  fails at runtime is a bug; an action hidden by a flag is better than one
  that errors.
- **Every way a turn ends closes its open work.** Finish, Stop, an error and
  a dead bridge all leave no tool call spinning: the emitter closes them as
  interrupted. A stream that merely lost its connection must *not* do this,
  because the turn is still running; `end({ turnOver })` is how a caller
  says which it is.

## Released clients read the stream by name

The iOS app parses the same stream and saved messages, and a released build
cannot be updated with a deploy. So:

- The older per-agent parts (`data-claude-code-usage`, `data-opencode-usage`,
  `data-claude-code-status`, `data-claude-code-subagent`, the compact-boundary
  parts) are still emitted unchanged. New information goes in new
  `data-agent-*` parts, which older clients skip.
- The `error` chunk stays one plain sentence, because older clients show it
  verbatim. The structured failure travels beside it in `data-agent-failure`.

## Streaming

Both agents stream text token by token, by different routes:

- **Claude Code**: the SDK's partial messages. The bridge batches deltas per
  content block (at most every 60 ms) before writing them, because one event
  per token would make the event file, which every reattach replays from the
  start, enormous. Raw stream events are not written to the file at all.
- **OpenCode 1.19** sends text as `message.part.delta` events, with
  `message.part.updated` only at a part's start and end. A translator that
  reads only `message.part.updated` shows each block when it finishes, with
  no error to hint at it.

## Startup steps come from real signals

The status line names what is happening before the first output. Each step is
reported when it really happens, never from a timer: the server records
"waking the sandbox", "installing" and "launching" as it performs them
([`startup-phase.ts`](../../src/lib/agent/startup-phase.ts), read through the
turn-status route while the request is pending), and the translators report
"opening the session" and "connecting to the model" from bridge and agent
events.

## Checkpoints and undo

Before and after every turn the bridge snapshots the workspace into a hidden
Git repository **outside** the workspace (`~/.botflow/checkpoints.git`,
[`checkpoints/script.ts`](../../src/lib/agent/checkpoints/script.ts)). It is
separate from any repository the user has, so nothing is committed to their
branch and projects without a repository work too. The pair gives each turn
its changed-files summary; the first of them makes the turn undoable.

- **What a checkpoint holds** is what `git add -A` would take: files the
  project's `.gitignore` does not exclude, minus common build output.
  Ignored files (`.env.local`, `node_modules`) are neither recorded nor
  restored.
- **Undo is project-wide.** Files belong to every thread, so a rewind is
  refused while any agent is running in the project, and it also undoes
  edits the user made by hand since the turn. With several threads running
  at once, a turn's summary includes the other threads' edits made during it.
- **Files first, then the conversation.** A rewind that cannot restore files
  changes nothing. The state it replaces is itself checkpointed, which is
  what Redo restores. Hidden messages stay stored (flagged in their JSON, no
  schema change) until the thread's next turn starts.
- **The conversation is rewound to match.** Claude Code resumes its session
  at the last kept turn (`resumeSessionAt`, using the session entry each
  turn records). An agent without that ability, or a kept turn with no
  recorded entry, starts a fresh session that is given the remaining
  conversation as text. If a session cannot be resumed at all (the sandbox
  was rebuilt), the bridge falls back to a fresh session the same way
  instead of failing the turn.

## Steering

A message can be sent into a running turn; the agent reads it at its next
step. Claude Code takes it as a queued user message with priority `next`
(`now` would cancel the tool calls in flight); OpenCode takes a second prompt
on the busy session.

- Only the person who started the turn can steer it, because it runs on
  their account. Everyone else's message queues.
- **A typed message is never lost.** The server hands the message to the
  bridge through a file handshake ([`steer-script.ts`](../../src/lib/agent/steer-script.ts)):
  whichever side wins an atomic rename owns it, and anything the agent did
  not read before the turn ended is queued as a normal message.
- Claude Code says when it reads a steer (`command_lifecycle` → `started`),
  which is where the message is placed in the transcript.

## Held messages

"Resume when my usage limit resets" queues a continue message with a
not-before time. It shows in the thread's queue and can be removed. The
panel starts it on time while the project is open; the
`resume-held-turns` cron covers closed tabs.

## Testing with recordings

`src/lib/agent/__fixtures__/*.ndjson` are event files written by the real
bridges during real turns. Tests replay them through the real translators
([`replay-fixtures.test.ts`](../../src/lib/agent/replay-fixtures.test.ts));
`synthetic.ts` covers states no agent can be made to produce on demand (a
plan limit, an overloaded provider). Prefer a recording to hand-written
frames: both the Claude Code steer signal and OpenCode's delta events were
found by recording, not by reading documentation.

- Record: copy a turn's `/tmp/botflow-cc/turn-<id>.ndjson` out of a sandbox
  (or run a generated bridge locally), then
  `node --import tsx scripts/agent-fixture.ts scrub <in> <out> <workspace-root>`.
- Inspect: `node --import tsx scripts/agent-fixture.ts show <file> <backend>`.
- See it: `/dev/agent-timeline` (development only) renders every recording
  with the real components, and mounts the real panel against a local stream.
- **Replay backend**: with `AGENT_REPLAY_ENABLED=1` and
  `NEXT_PUBLIC_AGENT_REPLAY_ENABLED=1` on a non-production deployment, the
  prompt `/replay <fixture>` streams a recording instead of running a turn.
  No sandbox, no model, no credits; for UI work, screenshots and canaries.

## Deploying a change here

- Bridge scripts are versioned; bump `BRIDGE_SCRIPT_VERSION` /
  `OPENCODE_SCRIPTS_VERSION` when a bridge or anything it embeds
  (checkpoint and steer scripts) changes. Sandboxes rewrite them on their
  next turn.
- A turn in flight during a deploy was started by the old bridge and is
  translated by the new server. Translators must keep reading older event
  files (no streamed text, no turn summary).
