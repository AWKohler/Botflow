/**
 * Work items: one provider-neutral description of what an agent did.
 *
 * Claude Code and OpenCode each have their own tool names, input fields and
 * result shapes. Both translators turn a native tool call into a `WorkItem`,
 * and the agent panel renders by `kind` only, so it never has to know which
 * agent ran the turn. Adding an agent means writing its normalizer here, not
 * touching the panel.
 *
 * This module is pure (no I/O, no server imports) and is also used in the
 * browser to describe tool calls saved before work items existed.
 */

export type WorkKind =
  | "file_change"
  | "command"
  | "read"
  | "search"
  | "web"
  | "todo_list"
  | "question"
  | "subagent"
  | "host_tool"
  | "other";

export type WorkStatus = "running" | "done" | "failed" | "interrupted";

export interface FileChange {
  path: string;
  operation: "create" | "edit" | "delete";
  additions: number;
  deletions: number;
  /** Unified-diff hunks (no file header). Absent when it could not be built. */
  diff?: string;
  /** The diff was cut to fit the size cap. */
  truncated?: boolean;
}

export interface TodoItem {
  text: string;
  status: "pending" | "in_progress" | "completed";
}

export interface WorkItem {
  /** The tool call id. */
  id: string;
  kind: WorkKind;
  /** The agent's own name for the tool, normalized (`edit`, `convex_deploy`). */
  tool: string;
  status: WorkStatus;
  /** What the row says: "Edit", "Run command", "Deploy Convex". */
  title: string;
  /** The subject of the action: a path, a command, a query, a URL. */
  detail?: string;
  files?: FileChange[];
  command?: {
    command: string;
    output?: string;
    exitCode?: number;
    /** The output was cut to fit the size cap. */
    truncated?: boolean;
    background?: boolean;
  };
  todos?: TodoItem[];
  /** Short result text for kinds without a dedicated body. */
  result?: string;
  error?: string;
}

/** A consecutive run of quiet items (reads, searches) shown as one row. */
export interface WorkGroup {
  kind: "group";
  id: string;
  items: WorkItem[];
}

/* ------------------------------- limits -------------------------------- */

const MAX_DIFF_LINES = 400;
const MAX_DIFF_CHARS = 24_000;
const MAX_OUTPUT_CHARS = 8_000;
const MAX_RESULT_CHARS = 1_200;
const MAX_DETAIL_CHARS = 300;
/** Above this many lines on either side, skip the line diff (too slow). */
const MAX_LCS_LINES = 600;

/* ------------------------------ tool names ------------------------------ */

/**
 * One spelling per tool across agents: Botflow's own tools lose their MCP
 * prefix (`mcp__botflow__convex_deploy`, `botflow_convex_deploy` →
 * `convex_deploy`), native tools become lowercase (`Read` → `read`).
 */
export function canonicalToolName(raw: string): string {
  let name = raw.trim();
  name = name.replace(/^mcp__botflow__/i, "").replace(/^botflow[_.]/i, "");
  if (name === "AskUserQuestion" || name === "askQuestion") return "ask_question";
  if (name === "Agent" || name === "Task") return "task";
  // Other MCP servers keep their full name; it is the only way to tell them apart.
  if (/^mcp__/i.test(name)) return name;
  // Native tools are PascalCase in Claude Code and lowercase in OpenCode.
  if (/^[A-Z][A-Za-z]*$/.test(name)) return name.toLowerCase();
  return name;
}

const FILE_CHANGE_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit", "patch", "apply_patch"]);
const COMMAND_TOOLS = new Set(["bash", "shell", "bashoutput", "killshell", "taskstop"]);
const READ_TOOLS = new Set(["read", "readfile", "notebookread", "todoread", "taskget", "tasklist"]);
const SEARCH_TOOLS = new Set(["grep", "glob", "ls", "list", "codesearch", "lsp"]);
const WEB_TOOLS = new Set(["webfetch", "websearch"]);
const TODO_TOOLS = new Set(["todowrite", "taskcreate", "taskupdate"]);

/** Botflow's own tools reach the agents through an MCP server named `botflow`. */
function isBotflowTool(raw: string): boolean {
  return /^mcp__botflow__/i.test(raw) || /^botflow[_.]/i.test(raw);
}

function kindOf(tool: string, raw: string): WorkKind {
  if (tool === "ask_question") return "question";
  if (tool === "task") return "subagent";
  if (isBotflowTool(raw)) return "host_tool";
  if (FILE_CHANGE_TOOLS.has(tool)) return "file_change";
  if (COMMAND_TOOLS.has(tool)) return "command";
  if (READ_TOOLS.has(tool)) return "read";
  if (SEARCH_TOOLS.has(tool)) return "search";
  if (WEB_TOOLS.has(tool)) return "web";
  if (TODO_TOOLS.has(tool)) return "todo_list";
  return "other";
}

const TITLES: Record<string, string> = {
  edit: "Edit",
  multiedit: "Edit",
  notebookedit: "Edit notebook",
  write: "Write",
  patch: "Apply patch",
  apply_patch: "Apply patch",
  bash: "Run command",
  shell: "Run command",
  bashoutput: "Check command output",
  killshell: "Stop command",
  taskstop: "Stop command",
  read: "Read",
  readfile: "Read",
  notebookread: "Read notebook",
  todoread: "Check plan",
  taskget: "Check plan",
  tasklist: "Check plan",
  grep: "Search code",
  glob: "Find files",
  ls: "List files",
  list: "List files",
  codesearch: "Search code",
  lsp: "Look up symbol",
  webfetch: "Fetch page",
  websearch: "Search the web",
  todowrite: "Update plan",
  taskcreate: "Update plan",
  taskupdate: "Update plan",
  task: "Run subtask",
  ask_question: "Ask a question",
};

/** "convex_deploy" / "getDevServerLog" → "Convex deploy" / "Get dev server log". */
function humanize(tool: string): string {
  const words = tool
    .replace(/^mcp__[a-z0-9-]+__/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : tool;
}

/* ------------------------------- helpers -------------------------------- */

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {};
}

function str(source: unknown, ...keys: string[]): string | undefined {
  const r = rec(source);
  for (const key of keys) {
    const v = r[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

/** Like `str`, but an empty string counts (an edit can replace text with nothing). */
function text(source: unknown, ...keys: string[]): string | undefined {
  const r = rec(source);
  for (const key of keys) {
    const v = r[key];
    if (typeof v === "string") return v;
  }
  return undefined;
}

function num(source: unknown, ...keys: string[]): number | undefined {
  const r = rec(source);
  for (const key of keys) {
    const v = r[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

function clip(value: string, max: number): { text: string; truncated: boolean } {
  if (value.length <= max) return { text: value, truncated: false };
  return { text: value.slice(0, max), truncated: true };
}

/** Keep the END of long command output: that is where errors are. */
function clipTail(value: string, max: number): { text: string; truncated: boolean } {
  if (value.length <= max) return { text: value, truncated: false };
  return { text: value.slice(value.length - max), truncated: true };
}

function firstLine(value: string): string {
  const line = value.split("\n").find((l) => l.trim().length > 0) ?? "";
  return clip(line.trim(), MAX_DETAIL_CHARS).text;
}

/** The project's directory inside every sandbox. */
export const DEFAULT_WORKSPACE_ROOT = "/vercel/sandbox";

let workspaceRoot = DEFAULT_WORKSPACE_ROOT;

/**
 * Paths are shown relative to the project: `/vercel/sandbox/src/app.tsx` →
 * `src/app.tsx`. `root` is the agent's working directory when it is not the
 * default (local runs, tests).
 */
export function displayPath(path: string, root: string = workspaceRoot): string {
  const base = root.replace(/\/+$/, "");
  let out = path;
  if (base && (out === base || out.startsWith(base + "/"))) out = out.slice(base.length + 1);
  else if (out.startsWith(DEFAULT_WORKSPACE_ROOT + "/")) out = out.slice(DEFAULT_WORKSPACE_ROOT.length + 1);
  return out.replace(/^\.\//, "") || path;
}

/** Tool results arrive as a string, an array of content blocks, or JSON. */
export function resultText(output: unknown): string {
  if (output == null) return "";
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((block) => {
        if (typeof block === "string") return block;
        const t = str(block, "text");
        return t ?? "";
      })
      .filter(Boolean)
      .join("\n");
  }
  const t = str(output, "text", "message", "content");
  if (t) return t;
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

/* -------------------------------- diffs --------------------------------- */

function splitLines(value: string): string[] {
  if (value === "") return [];
  const lines = value.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Count added and removed lines in unified-diff text (headers excluded). */
export function diffStats(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

function capDiff(lines: string[]): { diff: string; truncated: boolean } {
  let truncated = lines.length > MAX_DIFF_LINES;
  let diff = (truncated ? lines.slice(0, MAX_DIFF_LINES) : lines).join("\n");
  if (diff.length > MAX_DIFF_CHARS) {
    diff = diff.slice(0, MAX_DIFF_CHARS);
    truncated = true;
  }
  return { diff, truncated };
}

/** Drop a unified diff's file headers; the row already names the file. */
function stripDiffHeaders(diff: string): string[] {
  return diff
    .split("\n")
    .filter(
      (line) =>
        !line.startsWith("Index: ") &&
        !line.startsWith("diff --git") &&
        !line.startsWith("index ") &&
        !line.startsWith("--- ") &&
        !line.startsWith("+++ ") &&
        !/^=+$/.test(line),
    );
}

/**
 * Line diff of two texts as unified hunks with three lines of context.
 * Texts too long for a line-by-line comparison come back as one whole
 * replacement, which still gives correct added and removed counts.
 */
export function diffTexts(
  before: string,
  after: string,
): { diff: string; additions: number; deletions: number; truncated: boolean } {
  const a = splitLines(before);
  const b = splitLines(after);

  // Trim the common prefix and suffix first: most edits touch a few lines.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  type Op = { tag: " " | "+" | "-"; line: string };
  const ops: Op[] = [];
  if (midA.length > MAX_LCS_LINES || midB.length > MAX_LCS_LINES) {
    for (const line of midA) ops.push({ tag: "-", line });
    for (const line of midB) ops.push({ tag: "+", line });
  } else {
    // Longest common subsequence over the changed middle.
    const n = midA.length;
    const m = midB.length;
    const table: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i][j] = midA[i] === midB[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ tag: " ", line: midA[i] });
        i += 1;
        j += 1;
      } else if (table[i + 1][j] >= table[i][j + 1]) {
        ops.push({ tag: "-", line: midA[i] });
        i += 1;
      } else {
        ops.push({ tag: "+", line: midB[j] });
        j += 1;
      }
    }
    while (i < n) ops.push({ tag: "-", line: midA[i++] });
    while (j < m) ops.push({ tag: "+", line: midB[j++] });
  }

  const additions = ops.filter((o) => o.tag === "+").length;
  const deletions = ops.filter((o) => o.tag === "-").length;
  if (additions === 0 && deletions === 0) return { diff: "", additions: 0, deletions: 0, truncated: false };

  const CONTEXT = 3;
  const before3 = a.slice(Math.max(0, start - CONTEXT), start);
  const after3 = a.slice(endA, endA + CONTEXT);
  const oldStart = start - before3.length + 1;
  const newStart = oldStart;
  const oldCount = before3.length + midA.length + after3.length;
  const newCount = before3.length + midB.length + after3.length;
  const out = [
    `@@ -${oldCount === 0 ? 0 : oldStart},${oldCount} +${newCount === 0 ? 0 : newStart},${newCount} @@`,
    ...before3.map((l) => ` ${l}`),
    ...ops.map((o) => `${o.tag}${o.line}`),
    ...after3.map((l) => ` ${l}`),
  ];
  const capped = capDiff(out);
  return { diff: capped.diff, additions, deletions, truncated: capped.truncated };
}

/** Claude Code's `structuredPatch` hunks → unified-diff text. */
function patchFromHunks(hunks: unknown): { diff: string; additions: number; deletions: number; truncated: boolean } | null {
  if (!Array.isArray(hunks) || hunks.length === 0) return null;
  const lines: string[] = [];
  for (const hunk of hunks) {
    const h = rec(hunk);
    const body = Array.isArray(h.lines) ? (h.lines as unknown[]).filter((l): l is string => typeof l === "string") : [];
    lines.push(`@@ -${num(h, "oldStart") ?? 0},${num(h, "oldLines") ?? 0} +${num(h, "newStart") ?? 0},${num(h, "newLines") ?? 0} @@`);
    lines.push(...body);
  }
  const stats = diffStats(lines.join("\n"));
  const capped = capDiff(lines);
  return { diff: capped.diff, ...stats, truncated: capped.truncated };
}

function createdFile(path: string, content: string): FileChange {
  const lines = splitLines(content);
  const capped = capDiff(lines.map((l) => `+${l}`));
  return {
    path: displayPath(path),
    operation: "create",
    additions: lines.length,
    deletions: 0,
    ...(lines.length > 0 ? { diff: capped.diff } : {}),
    ...(capped.truncated ? { truncated: true } : {}),
  };
}

/** Files named by an OpenAI-style patch (`*** Update File: path`). */
function filesFromPatchText(patch: string): FileChange[] {
  const files: FileChange[] = [];
  let current: { path: string; operation: FileChange["operation"]; body: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    const stats = diffStats(current.body.join("\n"));
    const capped = capDiff(current.body);
    files.push({
      path: displayPath(current.path),
      operation: current.operation,
      ...stats,
      ...(current.body.length > 0 ? { diff: capped.diff } : {}),
      ...(capped.truncated ? { truncated: true } : {}),
    });
    current = null;
  };
  for (const line of patch.split("\n")) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      flush();
      current = {
        path: header[2].trim(),
        operation: header[1] === "Add" ? "create" : header[1] === "Delete" ? "delete" : "edit",
        body: [],
      };
      continue;
    }
    if (line.startsWith("*** ")) continue;
    if (current) current.body.push(line);
  }
  flush();
  return files;
}

/* ------------------------------ file changes ---------------------------- */

function fileChangesFromInput(tool: string, input: unknown): FileChange[] {
  const path = str(input, "file_path", "filePath", "path", "notebook_path", "file");
  if (tool === "patch" || tool === "apply_patch") {
    const patch = str(input, "patchText", "patch", "input");
    return patch ? filesFromPatchText(patch) : [];
  }
  if (!path) return [];

  if (tool === "write") {
    const content = text(input, "content");
    // Without the result we cannot tell a new file from an overwrite.
    return [content === undefined ? emptyChange(path) : { ...createdFile(path, content), operation: "edit" }];
  }

  if (tool === "multiedit") {
    const edits = Array.isArray(rec(input).edits) ? (rec(input).edits as unknown[]) : [];
    let additions = 0;
    let deletions = 0;
    const hunks: string[] = [];
    let truncated = false;
    for (const edit of edits) {
      const d = diffTexts(text(edit, "old_string", "oldString") ?? "", text(edit, "new_string", "newString") ?? "");
      additions += d.additions;
      deletions += d.deletions;
      if (d.diff) hunks.push(d.diff);
      truncated = truncated || d.truncated;
    }
    const capped = capDiff(hunks.join("\n").split("\n"));
    return [{
      path: displayPath(path),
      operation: "edit",
      additions,
      deletions,
      ...(hunks.length > 0 ? { diff: capped.diff } : {}),
      ...(truncated || capped.truncated ? { truncated: true } : {}),
    }];
  }

  const before = text(input, "old_string", "oldString", "oldText");
  const after = text(input, "new_string", "newString", "newText", "new_source");
  if (before === undefined && after === undefined) return [emptyChange(path)];
  const d = diffTexts(before ?? "", after ?? "");
  return [{
    path: displayPath(path),
    operation: "edit",
    additions: d.additions,
    deletions: d.deletions,
    ...(d.diff ? { diff: d.diff } : {}),
    ...(d.truncated ? { truncated: true } : {}),
  }];
}

function emptyChange(path: string): FileChange {
  return { path: displayPath(path), operation: "edit", additions: 0, deletions: 0 };
}

/**
 * Prefer the agent's own account of an edit over one rebuilt from the input:
 * it has real line numbers and knows whether the file was new.
 */
function fileChangesFromResult(fallback: FileChange[], native: unknown): FileChange[] {
  const meta = rec(native);

  // OpenCode apply_patch: one entry per file.
  if (Array.isArray(meta.files) && meta.files.length > 0) {
    const files: FileChange[] = [];
    for (const entry of meta.files as unknown[]) {
      const path = str(entry, "relativePath", "filePath", "path");
      if (!path) continue;
      const diffText = str(entry, "diff", "patch");
      const lines = diffText ? stripDiffHeaders(diffText) : [];
      const stats = diffText ? diffStats(lines.join("\n")) : { additions: 0, deletions: 0 };
      const capped = capDiff(lines);
      const type = str(entry, "type");
      files.push({
        path: displayPath(path),
        operation: type === "add" ? "create" : type === "delete" ? "delete" : "edit",
        additions: num(entry, "additions") ?? stats.additions,
        deletions: num(entry, "deletions") ?? stats.deletions,
        ...(lines.length > 0 ? { diff: capped.diff } : {}),
        ...(capped.truncated ? { truncated: true } : {}),
      });
    }
    if (files.length > 0) return files;
  }

  const base = fallback[0];
  if (!base) return fallback;

  // Claude Code: structuredPatch plus `type: create | update`.
  const hunks = patchFromHunks(meta.structuredPatch);
  if (hunks) {
    return [{
      ...base,
      operation: meta.type === "create" || meta.originalFile === null ? "create" : "edit",
      additions: hunks.additions,
      deletions: hunks.deletions,
      diff: hunks.diff,
      ...(hunks.truncated ? { truncated: true } : { truncated: undefined }),
    }];
  }
  if (meta.type === "create" || (Array.isArray(meta.structuredPatch) && meta.originalFile === null)) {
    return [{ ...base, operation: "create" }];
  }

  // OpenCode edit: a unified diff, and often exact counts beside it.
  const diffText = str(meta, "diff", "patch");
  if (diffText) {
    const lines = stripDiffHeaders(diffText);
    const stats = diffStats(lines.join("\n"));
    const capped = capDiff(lines);
    const filediff = rec(meta.filediff);
    return [{
      ...base,
      additions: num(filediff, "additions") ?? stats.additions,
      deletions: num(filediff, "deletions") ?? stats.deletions,
      diff: capped.diff,
      ...(capped.truncated ? { truncated: true } : { truncated: undefined }),
    }];
  }
  // OpenCode write reports whether the file was already there.
  if (meta.exists === false) return [{ ...base, operation: "create" }];
  return fallback;
}

/* -------------------------------- todos --------------------------------- */

function todosFromInput(input: unknown): TodoItem[] | undefined {
  const raw = rec(input).todos;
  if (!Array.isArray(raw)) return undefined;
  const todos: TodoItem[] = [];
  for (const entry of raw) {
    const content = str(entry, "content", "subject", "text");
    if (!content) continue;
    const status = str(entry, "status");
    todos.push({
      text: content,
      status: status === "completed" ? "completed" : status === "in_progress" ? "in_progress" : "pending",
    });
  }
  return todos;
}

/* ------------------------------ normalizers ----------------------------- */

export interface ToolCallInput {
  id: string;
  /** The agent's tool name, as it sent it. */
  name: string;
  input: unknown;
}

/** The first half of a work item: everything known when the call starts. */
export function startWorkItem(call: ToolCallInput, opts?: { root?: string }): WorkItem {
  return withRoot(opts?.root, () => startItem(call));
}

/** Run `fn` with paths shown relative to `root`. */
function withRoot<T>(root: string | undefined, fn: () => T): T {
  const previous = workspaceRoot;
  workspaceRoot = root || DEFAULT_WORKSPACE_ROOT;
  try {
    return fn();
  } finally {
    workspaceRoot = previous;
  }
}

function startItem(call: ToolCallInput): WorkItem {
  const tool = canonicalToolName(call.name);
  const kind = kindOf(tool, call.name);
  const item: WorkItem = {
    id: call.id,
    kind,
    tool,
    status: "running",
    title: TITLES[tool] ?? humanize(tool),
  };

  switch (kind) {
    case "file_change": {
      const files = fileChangesFromInput(tool, call.input);
      if (files.length > 0) {
        item.files = files;
        item.detail = files.length === 1 ? files[0].path : `${files.length} files`;
      }
      break;
    }
    case "command": {
      const command = str(call.input, "command", "cmd");
      if (command) {
        item.command = {
          command,
          ...(rec(call.input).run_in_background === true ? { background: true } : {}),
        };
        item.detail = str(call.input, "description") ?? firstLine(command);
      }
      break;
    }
    case "read": {
      const path = str(call.input, "file_path", "filePath", "path", "notebook_path");
      if (path) item.detail = displayPath(path);
      break;
    }
    case "search": {
      const pattern = str(call.input, "pattern", "query");
      const path = str(call.input, "path", "filePath");
      item.detail = pattern
        ? path
          ? `${pattern} in ${displayPath(path)}`
          : pattern
        : path
          ? displayPath(path)
          : undefined;
      break;
    }
    case "web": {
      item.detail = str(call.input, "url", "query");
      break;
    }
    case "todo_list": {
      const todos = todosFromInput(call.input);
      if (todos) {
        item.todos = todos;
        const done = todos.filter((t) => t.status === "completed").length;
        item.detail = `${done} of ${todos.length} done`;
      } else {
        item.detail = str(call.input, "subject", "activeForm");
      }
      break;
    }
    case "subagent": {
      const type = str(call.input, "subagent_type", "agent");
      const description = str(call.input, "description");
      item.detail = [type, description].filter(Boolean).join(": ") || undefined;
      break;
    }
    case "question": {
      const questions = rec(call.input).questions;
      if (Array.isArray(questions)) item.detail = str(questions[0], "question");
      break;
    }
    default: {
      // Botflow's own tools: name the thing acted on when the input says.
      item.detail = str(call.input, "name", "key", "path", "provider", "message", "title", "url");
      if (item.detail) item.detail = clip(item.detail, MAX_DETAIL_CHARS).text;
    }
  }
  if (item.detail === undefined) delete item.detail;
  return item;
}

export interface ToolResultInput {
  /** What the model was shown: a string, content blocks, or JSON. */
  output?: unknown;
  /** Set when the tool failed. */
  error?: string;
  /**
   * The agent's structured account of the result, when it has one: Claude
   * Code's `tool_use_result`, OpenCode's tool `metadata`.
   */
  native?: unknown;
}

/** The second half: fold a tool's result into its work item. */
export function finishWorkItem(item: WorkItem, result: ToolResultInput, opts?: { root?: string }): WorkItem {
  return withRoot(opts?.root, () => finishItem(item, result));
}

function finishItem(item: WorkItem, result: ToolResultInput): WorkItem {
  const next: WorkItem = { ...item, status: result.error !== undefined ? "failed" : "done" };
  const outputText = resultText(result.output);
  if (result.error !== undefined) {
    next.error = clip(result.error || "Failed", MAX_RESULT_CHARS).text;
  }

  switch (item.kind) {
    case "file_change": {
      if (result.error === undefined && item.files) {
        next.files = fileChangesFromResult(item.files, result.native);
        next.detail = next.files.length === 1 ? next.files[0].path : `${next.files.length} files`;
      }
      break;
    }
    case "command": {
      const native = rec(result.native);
      // Claude Code splits the streams; OpenCode reports one combined output.
      const stdout = text(native, "stdout");
      const stderr = text(native, "stderr");
      // A failed call has no output of its own: what it printed is the error.
      const combined =
        stdout !== undefined || stderr !== undefined
          ? [stdout, stderr].filter((s): s is string => Boolean(s && s.trim())).join("\n")
          : (text(native, "output") ?? (outputText || result.error || ""));
      if (result.error !== undefined && combined === result.error) delete next.error;
      const clipped = clipTail(combined, MAX_OUTPUT_CHARS);
      const exitCode = num(native, "exit", "exitCode");
      next.command = {
        command: item.command?.command ?? "",
        ...(item.command?.background || typeof native.backgroundTaskId === "string" ? { background: true } : {}),
        ...(clipped.text ? { output: clipped.text } : {}),
        ...(clipped.truncated ? { truncated: true } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      };
      // OpenCode's shell tool "succeeds" when the command exits non-zero.
      if (exitCode !== undefined && exitCode !== 0) next.status = "failed";
      if (native.interrupted === true) next.status = "interrupted";
      break;
    }
    case "todo_list":
    case "question":
    case "subagent":
    // A file's contents are not kept: the row names the file, and the saved
    // message should not carry a copy of everything the agent read.
    case "read":
      break;
    default: {
      if (result.error === undefined && outputText) {
        next.result = clip(outputText, MAX_RESULT_CHARS).text;
      }
    }
  }
  return next;
}

/** A turn ended with this call still open: it will never report a result. */
export function interruptWorkItem(item: WorkItem): WorkItem {
  return item.status === "running" ? { ...item, status: "interrupted" } : item;
}

/* ------------------------- saved tool parts → items ---------------------- */

/** The slice of an AI SDK tool part the panel needs. */
export interface ToolPartLike {
  toolCallId?: string;
  state?: string;
  input?: unknown;
  output?: unknown;
  errorText?: string;
}

/**
 * Describe a saved tool part that has no work item beside it (turns from
 * before work items existed). Less detailed than the translator's version:
 * the agent's structured result was never saved.
 */
export function workItemFromToolPart(toolName: string, part: ToolPartLike, opts?: { turnOver?: boolean }): WorkItem {
  const started = startWorkItem({ id: part.toolCallId ?? "", name: toolName, input: part.input });
  if (part.state === "output-available") return finishWorkItem(started, { output: part.output });
  if (part.state === "output-error") return finishWorkItem(started, { error: part.errorText ?? "Failed" });
  return opts?.turnOver ? interruptWorkItem(started) : started;
}

/* ------------------------------- grouping ------------------------------- */

/** Reads and searches that succeeded are routine: several in a row share a row. */
function isQuiet(item: WorkItem): boolean {
  return (item.kind === "read" || item.kind === "search") && item.status === "done";
}

/**
 * Fold runs of three or more quiet items into one group. A run still in
 * progress stays expanded so the newest step is always visible.
 */
export function groupWorkItems(items: WorkItem[]): Array<WorkItem | WorkGroup> {
  const out: Array<WorkItem | WorkGroup> = [];
  let run: WorkItem[] = [];
  const flush = () => {
    if (run.length >= 3) out.push({ kind: "group", id: `group-${run[0].id}`, items: run });
    else out.push(...run);
    run = [];
  };
  for (const item of items) {
    if (isQuiet(item)) run.push(item);
    else {
      flush();
      out.push(item);
    }
  }
  flush();
  return out;
}

/** "Read 4 files, searched 2 times". */
export function describeGroup(group: WorkGroup): string {
  const reads = group.items.filter((i) => i.kind === "read").length;
  const searches = group.items.length - reads;
  const parts: string[] = [];
  if (reads > 0) parts.push(`Read ${reads} file${reads === 1 ? "" : "s"}`);
  if (searches > 0) {
    const label = `earched ${searches} time${searches === 1 ? "" : "s"}`;
    parts.push(parts.length > 0 ? `s${label}` : `S${label}`);
  }
  return parts.join(", ");
}

/* ----------------------------- turn summary ----------------------------- */

export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
}

export function summarizeChangedFiles(files: ChangedFile[]): { files: number; additions: number; deletions: number } {
  return files.reduce(
    (acc, f) => ({ files: acc.files + 1, additions: acc.additions + f.additions, deletions: acc.deletions + f.deletions }),
    { files: 0, additions: 0, deletions: 0 },
  );
}
