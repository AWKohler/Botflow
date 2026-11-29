/**
 * Hand-written bridge events for states a real agent cannot be made to
 * produce on demand: a plan limit, an overloaded provider, a turn killed
 * mid-command, a subagent. The shapes follow what the pinned agents emit
 * (Claude Agent SDK 0.3.290 message types; OpenCode 1.19.0 `/doc` schemas).
 *
 * The recordings beside this file (`*.ndjson`) are real turns and are the
 * proof of how a normal turn looks; these cover the rest. Used by
 * replay-fixtures.test.ts and the /dev/agent-timeline harness.
 */

type Event = { type: string } & Record<string, unknown>;

const sdk = (message: Record<string, unknown>): Event => ({ type: "sdk_message", message });

function assistant(id: string, content: unknown[], extra: Record<string, unknown> = {}): Event {
  return sdk({ type: "assistant", message: { id, role: "assistant", content }, parent_tool_use_id: null, uuid: `uuid-${id}-${content.length}`, ...extra });
}

function toolResult(toolUseId: string, content: unknown, extra: Record<string, unknown> = {}): Event {
  return sdk({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, ...(extra.is_error ? { is_error: true } : {}) }] },
    parent_tool_use_id: extra.parent ?? null,
    ...(extra.native !== undefined ? { tool_use_result: extra.native } : {}),
  });
}

const START: Event[] = [
  { type: "ready" },
  { type: "context", provider: "Anthropic", billing: "claude-plan", cwd: "/vercel/sandbox" },
  { type: "session_started", sessionId: "11111111-1111-4111-8111-111111111111" },
  sdk({ type: "system", subtype: "init", session_id: "11111111-1111-4111-8111-111111111111" }),
];

/** A long Claude Code turn: a plan, exploring, a subagent, edits, a failing command, a retry. */
export function claudeRichTurn(): Event[] {
  const todos = (done: number) => ({
    todos: ["Find where the header is rendered", "Add the dark-mode toggle", "Run the type check"].map((content, i) => ({
      content,
      status: i < done ? "completed" : i === done ? "in_progress" : "pending",
      activeForm: content,
    })),
  });
  return [
    ...START,
    { type: "text_delta", messageId: "msg_1", index: 0, kind: "text", delta: "I'll find the header " },
    { type: "text_delta", messageId: "msg_1", index: 0, kind: "text", delta: "and add the toggle." },
    assistant("msg_1", [{ type: "text", text: "I'll find the header and add the toggle." }]),
    { type: "tool_start", id: "toolu_todo1", name: "TodoWrite" },
    assistant("msg_1", [{ type: "tool_use", id: "toolu_todo1", name: "TodoWrite", input: todos(0) }]),
    toolResult("toolu_todo1", "Todos have been modified successfully."),

    // Four routine lookups in a row fold into one row.
    assistant("msg_2", [{ type: "tool_use", id: "toolu_glob", name: "Glob", input: { pattern: "src/components/**/Header*.tsx" } }]),
    toolResult("toolu_glob", "/vercel/sandbox/src/components/Header.tsx"),
    assistant("msg_2", [{ type: "tool_use", id: "toolu_read1", name: "Read", input: { file_path: "/vercel/sandbox/src/components/Header.tsx" } }]),
    toolResult("toolu_read1", "1\texport function Header() {…"),
    assistant("msg_2", [{ type: "tool_use", id: "toolu_grep", name: "Grep", input: { pattern: "useTheme", path: "/vercel/sandbox/src" } }]),
    toolResult("toolu_grep", "src/lib/theme.ts:4"),
    assistant("msg_2", [{ type: "tool_use", id: "toolu_read2", name: "Read", input: { file_path: "/vercel/sandbox/src/lib/theme.ts" } }]),
    toolResult("toolu_read2", "1\texport function useTheme() {…"),

    // A subagent: its inner steps arrive tagged with the parent call.
    assistant("msg_3", [{ type: "tool_use", id: "toolu_agent", name: "Agent", input: { description: "Check how other pages toggle themes", subagent_type: "Explore", prompt: "…" } }]),
    sdk({ type: "assistant", message: { id: "msg_s1", role: "assistant", content: [{ type: "tool_use", id: "toolu_sub1", name: "Grep", input: { pattern: "data-theme" } }] }, parent_tool_use_id: "toolu_agent" }),
    toolResult("toolu_sub1", "src/app/layout.tsx:12", { parent: "toolu_agent" }),
    sdk({ type: "assistant", message: { id: "msg_s2", role: "assistant", content: [{ type: "text", text: "The layout sets `data-theme` on `<html>`." }] }, parent_tool_use_id: "toolu_agent" }),
    toolResult("toolu_agent", [{ type: "text", text: "The layout sets data-theme on <html>; reuse useTheme()." }]),

    assistant("msg_4", [{ type: "tool_use", id: "toolu_todo2", name: "TodoWrite", input: todos(1) }]),
    toolResult("toolu_todo2", "Todos have been modified successfully."),

    // An edit, with the agent's own structured patch.
    assistant("msg_5", [{
      type: "tool_use", id: "toolu_edit", name: "Edit",
      input: { file_path: "/vercel/sandbox/src/components/Header.tsx", old_string: "  return <header>{title}</header>;", new_string: "  const { theme, toggle } = useTheme();\n  return (\n    <header>\n      {title}\n      <button onClick={toggle}>{theme === 'dark' ? 'Light' : 'Dark'}</button>\n    </header>\n  );" },
    }]),
    toolResult("toolu_edit", "The file has been updated.", {
      native: {
        filePath: "/vercel/sandbox/src/components/Header.tsx",
        originalFile: "…",
        structuredPatch: [{
          oldStart: 8, oldLines: 3, newStart: 8, newLines: 9,
          lines: [" export function Header({ title }: Props) {", "-  return <header>{title}</header>;", "+  const { theme, toggle } = useTheme();", "+  return (", "+    <header>", "+      {title}", "+      <button onClick={toggle}>{theme === 'dark' ? 'Light' : 'Dark'}</button>", "+    </header>", "+  );", " }"],
        }],
      },
    }),
    // A new file.
    assistant("msg_5", [{ type: "tool_use", id: "toolu_write", name: "Write", input: { file_path: "/vercel/sandbox/src/components/ThemeIcon.tsx", content: "export function ThemeIcon() {\n  return <span aria-hidden>◐</span>;\n}\n" } }]),
    toolResult("toolu_write", "File created successfully.", { native: { type: "create", filePath: "/vercel/sandbox/src/components/ThemeIcon.tsx", structuredPatch: [], originalFile: null } }),

    // A command that fails.
    assistant("msg_6", [{ type: "tool_use", id: "toolu_tsc", name: "Bash", input: { command: "npx tsc --noEmit", description: "Run the type check" } }]),
    toolResult("toolu_tsc", "Exit code 2\nsrc/components/Header.tsx(9,29): error TS2304: Cannot find name 'useTheme'.", { is_error: true }),

    // The agent retries a failed model request by itself.
    sdk({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 4000, error_status: 529, error: "overloaded" }),
    assistant("msg_7", [{ type: "tool_use", id: "toolu_fix", name: "Edit", input: { file_path: "/vercel/sandbox/src/components/Header.tsx", old_string: "import type { Props } from './types';", new_string: "import type { Props } from './types';\nimport { useTheme } from '@/lib/theme';" } }]),
    toolResult("toolu_fix", "The file has been updated."),
    assistant("msg_7", [{ type: "tool_use", id: "toolu_tsc2", name: "Bash", input: { command: "npx tsc --noEmit", description: "Run the type check" } }]),
    toolResult("toolu_tsc2", "", { native: { stdout: "", stderr: "", interrupted: false } }),
    assistant("msg_8", [{ type: "tool_use", id: "toolu_todo3", name: "TodoWrite", input: todos(3) }]),
    toolResult("toolu_todo3", "Todos have been modified successfully."),
    { type: "text_delta", messageId: "msg_9", index: 0, kind: "text", delta: "The header now has a dark-mode toggle, and the type check passes." },
    assistant("msg_9", [{ type: "text", text: "The header now has a dark-mode toggle, and the type check passes." }]),
    sdk({ type: "result", subtype: "success", is_error: false, result: "done" }),
    {
      type: "turn_summary", turnId: "synthrich", checkpoint: true,
      files: [
        { path: "src/components/Header.tsx", status: "modified", additions: 8, deletions: 1 },
        { path: "src/components/ThemeIcon.tsx", status: "added", additions: 3, deletions: 0 },
      ],
      sessionHead: "uuid-msg_9-1",
    },
    { type: "end_turn" },
  ];
}

/** Claude Code stopped by its plan's 5-hour limit, which resets at `resetsAt`. */
export function claudeUsageLimit(resetsAt: Date): Event[] {
  return [
    ...START,
    assistant("msg_1", [{ type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "/vercel/sandbox/package.json" } }]),
    toolResult("toolu_read", "1\t{"),
    sdk({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(resetsAt.getTime() / 1000) } }),
    sdk({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "You've hit your limit · resets soon" }),
    { type: "turn_summary", turnId: "synthlimit", checkpoint: true, files: [] },
    { type: "end_turn" },
  ];
}

/** The bridge was stopped while a command was still running. */
export function claudeStoppedMidCommand(): Event[] {
  return [
    ...START,
    assistant("msg_1", [{ type: "text", text: "Installing dependencies." }]),
    { type: "tool_start", id: "toolu_install", name: "Bash" },
    assistant("msg_1", [{ type: "tool_use", id: "toolu_install", name: "Bash", input: { command: "pnpm install", description: "Install packages" } }]),
    { type: "turn_summary", turnId: "synthstop", checkpoint: true, files: [{ path: "pnpm-lock.yaml", status: "modified", additions: 40, deletions: 2 }] },
    { type: "error", error: "Turn stopped (superseded by a new turn or stopped by the user)." },
  ];
}

/** OpenCode retrying an overloaded provider, then giving up. */
export function openCodeOverloaded(now: Date): Event[] {
  const oc = (type: string, properties: Record<string, unknown>): Event => ({ type: "oc_event", event: { type, properties } });
  return [
    { type: "ready" },
    { type: "context", provider: "OpenAI", billing: "credits", cwd: "/vercel/sandbox" },
    { type: "session_started", sessionId: "ses_synthetic" },
    oc("message.updated", { info: { id: "msg_a", role: "assistant", sessionID: "ses_synthetic" } }),
    oc("message.part.updated", { part: { id: "prt_1", messageID: "msg_a", type: "text", text: "" } }),
    oc("message.part.delta", { partID: "prt_1", messageID: "msg_a", field: "text", delta: "Let me check the build." }),
    oc("message.part.updated", { part: { id: "prt_1", messageID: "msg_a", type: "text", text: "Let me check the build.", time: { start: 1, end: 2 } } }),
    oc("message.part.updated", { part: { id: "prt_2", messageID: "msg_a", type: "tool", callID: "call_1", tool: "bash", state: { status: "running", input: { command: "pnpm build" }, metadata: { output: "> build\n> next build\n" }, time: { start: 2 } } } }),
    oc("message.part.updated", { part: { id: "prt_2", messageID: "msg_a", type: "tool", callID: "call_1", tool: "bash", state: { status: "completed", input: { command: "pnpm build" }, output: "> build\n> next build\nFailed to compile.\n", title: "pnpm build", metadata: { output: "> build\n> next build\nFailed to compile.\n", exit: 1 }, time: { start: 2, end: 9 } } } }),
    oc("session.status", { status: { type: "retry", attempt: 2, message: "Provider is overloaded", next: now.getTime() + 8000 } }),
    {
      type: "error",
      error: "APIError: Overloaded",
      info: { name: "APIError", message: "Overloaded", statusCode: 529, isRetryable: true },
    },
  ];
}

export function toNdjson(events: Event[]): string {
  return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}
