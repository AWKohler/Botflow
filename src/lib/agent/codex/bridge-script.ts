/**
 * Source of the Codex bridge script that runs inside the project's sandbox.
 *
 * Same contract as the other bridges (src/lib/agent/opencode/bridge-script.ts):
 * reads a JSON config from BOTFLOW_CONFIG_PATH, drives the agent, and writes
 * NDJSON events to stdout and BOTFLOW_EVENT_FILE —
 *   { type: "ready" }
 *   { type: "session_started", sessionId }        (the Codex thread id)
 *   { type: "codex_event", method, params }       (app-server notifications)
 *   { type: "usage", tokens, breakdown, contextWindow? }
 *   { type: "end_turn", aborted? }
 *   { type: "error", error, info? }               (info: Codex's TurnError + rate limits)
 * plus the shared events: context, steer, steer_unsent, turn_summary.
 *
 * Mechanics (verified against codex-cli 0.169 / 0.172, see
 * docs/features/codex-agent.md):
 *  - Spawns `codex app-server` (JSON-RPC 2.0, one JSON object per line on
 *    stdio) in its own process group, with CODEX_HOME set and the model
 *    provider configured on the command line: base URL = the LLM proxy, key
 *    = the turn's bfap_ token from BOTFLOW_LLM_TOKEN. No credential is ever
 *    written to disk.
 *  - approvalPolicy "never" + sandbox "danger-full-access": the sandbox VM is
 *    the isolation boundary (same as the other agents' all-allow config).
 *    Any approval request that still arrives is accepted.
 *  - The thread resumes by id (`thread/resume`); if that fails (a rebuilt
 *    sandbox) a fresh thread starts and is given the prior conversation.
 *  - Steering is `turn/steer` on the active turn; the steer's user-message
 *    item (matched by clientUserMessageId) is where it lands in the transcript.
 *  - Stop: the abort sentinel sends `turn/interrupt` and the turn ends as
 *    Codex reports it; SIGTERM (the shared stop script) freezes and kills
 *    everything the turn started at once, then reports the turn stopped.
 *  - Streaming deltas (agent text, reasoning, command output) are coalesced
 *    per item, at most one event every 60 ms, so the event file (replayed
 *    from the start on every reattach) stays small.
 *
 * Bump CODEX_SCRIPTS_VERSION whenever this file changes (the MCP server
 * script it ships with is versioned with it too).
 */

import { CHECKPOINT_LIB_SOURCE } from "../checkpoints/script";
import { STEER_LIB_SOURCE } from "../steer-script";

export const CODEX_SCRIPTS_VERSION = "6";

export const CODEX_BRIDGE_SOURCE = `#!/usr/bin/env node
/* eslint-disable */
/**
 * Botflow Codex bridge. Generated file — the source of truth is
 * src/lib/agent/codex/bridge-script.ts.
 */
import { spawn, execFileSync } from "node:child_process";
import { readFile, writeFile, access, unlink } from "node:fs/promises";
import { appendFileSync, writeFileSync, mkdirSync, unlinkSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
${CHECKPOINT_LIB_SOURCE}
${STEER_LIB_SOURCE}

const EVENT_FILE = process.env.BOTFLOW_EVENT_FILE || null;

function emit(event) {
  const line = JSON.stringify(event) + "\\n";
  process.stdout.write(line);
  if (EVENT_FILE) {
    try { appendFileSync(EVENT_FILE, line); } catch { /* tee is best-effort */ }
  }
}

// Live Activity heartbeat for the iOS app (same as the other bridges).
const PROGRESS_BEACON = process.env.BOTFLOW_PROGRESS_BEACON === "1";
const progressSeen = new Set();
let progressSteps = 0;
let progressLastSent = 0;
let progressPending = null;
let progressTimer = null;

function sendProgress() {
  progressTimer = null;
  const next = progressPending;
  progressPending = null;
  const base = process.env.BOTFLOW_API_BASE;
  const token = process.env.BOTFLOW_TURN_TOKEN;
  if (!next || !base || !token) return;
  progressLastSent = Date.now();
  const headers = { "authorization": "Bearer " + token, "content-type": "application/json" };
  if (process.env.BOTFLOW_VERCEL_BYPASS) headers["x-vercel-protection-bypass"] = process.env.BOTFLOW_VERCEL_BYPASS;
  try {
    fetch(base + "/api/internal/agent/turn-progress", {
      method: "POST", headers, body: JSON.stringify(next), signal: AbortSignal.timeout(8000),
    }).catch(() => {});
  } catch {}
}

function noteToolStarted(id, name, detail) {
  if (!PROGRESS_BEACON || !id || progressSeen.has(id)) return;
  progressSeen.add(id);
  progressSteps += 1;
  progressPending = { tool: String(name || "tool"), detail: String(detail || "").split("\\n")[0].slice(0, 160), steps: progressSteps };
  if (progressTimer) return;
  progressTimer = setTimeout(sendProgress, Math.max(0, 4000 - (Date.now() - progressLastSent)));
  if (progressTimer.unref) progressTimer.unref();
}

let emitTurnSummary = function () {};
let stopRequested = false;
let finished = false;
// Declared up front: fail() may run before the server is spawned.
let server = null;
let deltaTimer = null;
const deltas = new Map();
// Messages sent into the turn: id -> { steer, state: "pending" | "accepted" | "seen" }.
const steers = new Map();
// Temporary files to remove on the way out (prompt images).
const tempFiles = [];
// Set by a stop or a failure: everything this turn started is killed, not
// only Codex (see killServer).
let sweepOnExit = false;

function steerPayload(steer) {
  return { id: steer.id, text: steer.text, ...(steer.userId ? { userId: steer.userId } : {}) };
}

/**
 * Before the turn's last event: every message sent into it is accounted for.
 * Codex accepted it → it is in the conversation ("steer", if not already
 * reported); not confirmed, or still waiting in the inbox → handed back
 * ("steer_unsent"), and the platform queues it as a normal message.
 */
function settleSteers() {
  for (const entry of steers.values()) {
    if (entry.state === "seen") continue;
    emit({ type: entry.state === "accepted" ? "steer" : "steer_unsent", ...steerPayload(entry.steer) });
    entry.state = "seen";
  }
  let waiting = [];
  try { waiting = steerClose(); } catch {}
  for (const steer of waiting) emit({ type: "steer_unsent", ...steerPayload(steer) });
}

function fail(message, info, opts) {
  if (stopRequested || finished) return;
  finished = true;
  // A turn Codex itself reported as failed (a plan limit, a full context)
  // ended cleanly: like a normal finish, what the agent started in the
  // background keeps running. Crashes, the watchdog and the like sweep.
  sweepOnExit = !(opts && opts.clean);
  try { flushDeltas(); } catch {}
  try { settleSteers(); } catch {}
  try { emitTurnSummary(); } catch {}
  emit({ type: "error", error: message, ...(info ? { info } : {}) });
  killServer(sweepOnExit);
  notifyTurnFinished().finally(() => process.exit(1));
}

/** fail() for the top-level startup steps: nothing after it may run. */
function halt(message, info) {
  fail(message, info);
  return new Promise(() => {});
}

async function notifyTurnFinished() {
  if (process.env.BOTFLOW_PID_FILE) {
    try { unlinkSync(process.env.BOTFLOW_PID_FILE); } catch {}
  }
  const base = process.env.BOTFLOW_API_BASE;
  const token = process.env.BOTFLOW_TURN_TOKEN;
  if (!base || !token) return;
  const headers = { "authorization": "Bearer " + token, "content-type": "application/json" };
  if (process.env.BOTFLOW_VERCEL_BYPASS) headers["x-vercel-protection-bypass"] = process.env.BOTFLOW_VERCEL_BYPASS;
  try {
    await fetch(base + "/api/internal/agent/turn-finished", {
      method: "POST", headers, body: "{}", signal: AbortSignal.timeout(15000),
    });
  } catch {}
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const configPath = process.env.BOTFLOW_CONFIG_PATH;
if (!configPath) { emit({ type: "error", error: "BOTFLOW_CONFIG_PATH env var is required" }); process.exit(1); }

let config;
try {
  config = JSON.parse(await readFile(configPath, "utf-8"));
  // It carries the turn's tokens: nothing else needs it once read.
  try { unlinkSync(configPath); } catch {}
} catch (err) {
  emit({ type: "error", error: "Failed to read config file: " + (err && err.message ? err.message : String(err)) });
  process.exit(1);
}

const {
  prompt,
  preamble,
  images,
  sessionId: resumeSessionId,
  model,
  cwd,
  codexBin,
  codexHome,
  abortPath,
  developerInstructions,
  provider,
  mcp,
  turnId,
  context,
  checkpoints,
} = config;

const pidFile = process.env.BOTFLOW_PID_FILE;
if (pidFile) {
  try {
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, String(process.pid));
  } catch {}
}

emit({ type: "ready" });
emit({ type: "context", ...(context && typeof context === "object" ? context : {}), ...(cwd ? { cwd } : {}) });

if (!codexBin || !model || !provider || !provider.baseURL || !provider.token) {
  await halt("Config missing codexBin/model/provider");
}

// ---------------------------------------------------------------------------
// Checkpoint before the agent touches anything (undo + changed-files summary).
// ---------------------------------------------------------------------------
let checkpointBefore = null;
if (turnId && checkpoints !== false) {
  ckptPrune();
  checkpointBefore = ckptSnapshot("turn/" + turnId + "/pre");
}
let summaryDone = false;
emitTurnSummary = function (hurry) {
  if (summaryDone || !turnId) return;
  summaryDone = true;
  let files = [];
  let truncated = false;
  let filesKnown = false;
  if (checkpointBefore) {
    const after = ckptSnapshot("turn/" + turnId + "/post", hurry ? 2000 : 0);
    if (after) {
      const diff = ckptChangedFiles(checkpointBefore, after);
      if (!diff.failed) { files = diff.files; truncated = diff.truncated; filesKnown = true; }
    }
  }
  emit({
    type: "turn_summary",
    turnId,
    checkpoint: Boolean(checkpointBefore),
    files,
    ...(truncated ? { truncated: true } : {}),
    ...(checkpointBefore && !filesKnown ? { filesUnknown: true } : {}),
  });
};

// ---------------------------------------------------------------------------
// codex app-server
// ---------------------------------------------------------------------------
function tomlString(value) {
  return JSON.stringify(String(value));
}

const overrides = [
  "model_provider=" + tomlString("botflow"),
  "model_providers.botflow.name=" + tomlString("Botflow"),
  "model_providers.botflow.base_url=" + tomlString(provider.baseURL),
  "model_providers.botflow.env_key=" + tomlString("BOTFLOW_LLM_TOKEN"),
  "model_providers.botflow.wire_api=" + tomlString("responses"),
  // The proxy already retries transient gateway errors upstream.
  "model_providers.botflow.request_max_retries=2",
  "model_providers.botflow.stream_max_retries=3",
  "check_for_update_on_startup=false",
  // Commands the agent runs don't see the turn's tokens (the proxy token and
  // the tool token are only for Codex and the bridge).
  'shell_environment_policy.exclude=["*TOKEN*", "*_KEY", "*SECRET*", "BOTFLOW_CONFIG_PATH", "BOTFLOW_VERCEL_BYPASS"]',
  // Not for a Botflow sandbox, and some would call models other than the
  // turn's (the proxy only allows the turn's model).
  "features.multi_agent=false",
  "features.guardian_approval=false",
  "features.image_generation=false",
  "features.browser_use=false",
  "features.browser_use_external=false",
  "features.in_app_browser=false",
  "features.computer_use=false",
  "model_reasoning_summary=" + tomlString("auto"),
];
if (provider.headers && typeof provider.headers === "object") {
  const pairs = Object.entries(provider.headers).map(([k, v]) => tomlString(k) + " = " + tomlString(v));
  overrides.push("model_providers.botflow.http_headers={ " + pairs.join(", ") + " }");
}
if (mcp && mcp.scriptPath) {
  const env = {
    BOTFLOW_API_BASE: mcp.apiBase,
    BOTFLOW_TOOL_TOKEN: mcp.toolToken,
    BOTFLOW_TOOLS: (mcp.tools || []).join(","),
    BOTFLOW_OAUTH_PROVIDER_IDS: (mcp.oauthProviderIds || []).join(","),
    ...(mcp.vercelBypass ? { BOTFLOW_VERCEL_BYPASS: mcp.vercelBypass } : {}),
  };
  overrides.push("mcp_servers.botflow.command=" + tomlString("node"));
  overrides.push("mcp_servers.botflow.args=[" + tomlString(mcp.scriptPath) + "]");
  overrides.push("mcp_servers.botflow.env={ " + Object.entries(env).map(([k, v]) => k + " = " + tomlString(v)).join(", ") + " }");
  // convex_deploy can run for minutes; modal tools wait on the user.
  overrides.push("mcp_servers.botflow.tool_timeout_sec=600");
  overrides.push("mcp_servers.botflow.startup_timeout_sec=30");
}

const args = ["app-server"];
for (const o of overrides) args.push("-c", o);

// Every process this turn's Codex starts inherits this variable (its
// default environment policy only drops *KEY*, *SECRET* and *TOKEN* names).
// Codex runs commands in process groups of their own, which a stop that
// kills Codex first leaves re-parented and out of reach of a process-tree
// walk; the marker still names them, and only them, when it is time to
// clean up — a process id seen earlier could belong to something else by then.
const RUN_MARKER = "BOTFLOW_CODEX_RUN";
const runId = String(turnId || "turn") + "-" + process.pid + "-" + Math.random().toString(36).slice(2, 10);

/** Live processes carrying this turn's marker (Linux /proc). */
function markedProcesses() {
  const out = [];
  if (!existsSync("/proc/self/environ")) return out;
  const needle = RUN_MARKER + "=" + runId + "\\0";
  let entries = [];
  try { entries = readdirSync("/proc"); } catch { return out; }
  for (const name of entries) {
    if (!/^\\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      if (readFileSync("/proc/" + name + "/environ", "latin1").includes(needle)) out.push(pid);
    } catch { /* gone, or not readable */ }
  }
  return out;
}

/** pid -> parent pid for every process: /proc on Linux, else ps. */
function parentTable() {
  const pairs = [];
  if (existsSync("/proc/self/stat")) {
    let entries = [];
    try { entries = readdirSync("/proc"); } catch { return pairs; }
    for (const name of entries) {
      if (!/^\\d+$/.test(name)) continue;
      try {
        const stat = readFileSync("/proc/" + name + "/stat", "latin1");
        pairs.push([Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])]);
      } catch { /* gone */ }
    }
    return pairs;
  }
  let table = "";
  try {
    table = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 5000 });
  } catch { return pairs; }
  for (const line of table.split("\\n")) {
    const parts = line.trim().split(/\\s+/);
    if (parts.length >= 2) pairs.push([Number(parts[0]), Number(parts[1])]);
  }
  return pairs;
}

/** The processes below "root" right now. */
function liveDescendants(root) {
  const children = new Map();
  for (const [pid, ppid] of parentTable()) {
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const out = [];
  const stack = [root];
  while (stack.length) {
    const pid = stack.pop();
    for (const child of children.get(pid) || []) { out.push(child); stack.push(child); }
  }
  return out;
}

/** A process's start time (Linux /proc/<pid>/stat field 22), which tells a
 *  process apart from a later one that reuses its pid. */
function startTimeOf(pid) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "latin1");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[19] || null;
  } catch { return null; }
}

// Processes seen below Codex while the turn ran, with their start times.
// Covers a command that dropped the marker (env -i, sudo) and was then
// re-parented by a stop that killed Codex first; a pid is only ever killed
// while it still has the start time it was seen with.
const tracked = new Map();
let serverExited = false;
function trackProcesses() {
  if (!server || serverExited || !server.pid || !existsSync("/proc/self/stat")) return;
  // Forget what has ended (or whose pid now belongs to another process).
  for (const [pid, started] of tracked) if (startTimeOf(pid) !== started) tracked.delete(pid);
  for (const pid of liveDescendants(server.pid)) {
    const started = startTimeOf(pid);
    if (started) tracked.set(pid, started);
  }
}

/** Everything this turn started: marked (Linux), what is still below Codex,
 *  and what was seen below it and is still the same process. */
function processesOfThisTurn() {
  const pids = new Set(markedProcesses());
  if (server && server.pid && !serverExited) for (const pid of liveDescendants(server.pid)) pids.add(pid);
  for (const [pid, started] of tracked) if (startTimeOf(pid) === started) pids.add(pid);
  pids.delete(process.pid);
  return [...pids];
}

/**
 * End Codex. A normal finish leaves whatever the agent deliberately started
 * in the background (a dev server) running, like the other agents; a stop or
 * a failure ("sweep") also ends every process this turn started.
 */
// Frozen (SIGSTOP) processes of this turn, waiting for the kill.
const frozen = new Set();
let killed = false;

/** Freeze everything this turn started, then look again until nothing new
 *  appears: a process can't fork away between the look and the kill. */
function freezeTurn() {
  // Codex's process group outlives Codex while anything in it runs (and its
  // id can't be reused until it is empty), so it is signalled even after
  // Codex has exited.
  if (server && server.pid) { try { process.kill(-server.pid, "SIGSTOP"); } catch {} }
  for (let round = 0; round < 3; round++) {
    let added = 0;
    for (const pid of processesOfThisTurn()) {
      if (frozen.has(pid)) continue;
      frozen.add(pid);
      added++;
      try { process.kill(pid, "SIGSTOP"); } catch {}
    }
    if (added === 0) break;
  }
}

function killServer(sweep) {
  if (!server || killed) return;
  killed = true;
  if (sweep) freezeTurn();
  // Codex's own group (see freezeTurn); Codex itself only while Node hasn't
  // reaped it (a reaped pid could be reused).
  if (server.pid) { try { process.kill(-server.pid, "SIGKILL"); } catch {} }
  if (server.pid && !serverExited) { try { server.kill("SIGKILL"); } catch {} }
  for (const pid of frozen) { try { process.kill(pid, "SIGKILL"); } catch {} }
}
process.on("exit", () => {
  killServer(sweepOnExit);
  for (const file of tempFiles) { try { unlinkSync(file); } catch {} }
});

let stderrTail = "";
try {
  if (codexHome) mkdirSync(codexHome, { recursive: true });
} catch {}
server = spawn(codexBin, args, {
  cwd,
  env: { ...process.env, ...(codexHome ? { CODEX_HOME: codexHome } : {}), BOTFLOW_LLM_TOKEN: provider.token, [RUN_MARKER]: runId },
  stdio: ["pipe", "pipe", "pipe"],
  detached: true,
});
server.stderr.on("data", (d) => { stderrTail = (stderrTail + d.toString()).slice(-3000); });
server.on("error", (err) => fail("Codex failed to start: " + (err && err.message ? err.message : String(err))));
// Note what runs below Codex now and then (see "tracked").
const trackPoll = setInterval(trackProcesses, 2000);
trackPoll.unref();
server.on("exit", (code, signal) => {
  serverExited = true;
  const report = () => {
    if (!finished && !stopRequested) fail("Codex exited unexpectedly (" + (signal || code) + "). " + stderrTail.slice(-1200));
  };
  // A stop signals Codex a moment before the bridge: let ours arrive first.
  if (signal === "SIGTERM") setTimeout(report, 1500);
  else report();
});

// ---------------------------------------------------------------------------
// JSON-RPC over stdio
// ---------------------------------------------------------------------------
let nextId = 1;
const pending = new Map();

function writeMessage(message) {
  try { server.stdin.write(JSON.stringify(message) + "\\n"); } catch {}
}

function request(method, params, timeoutMs) {
  const id = nextId++;
  writeMessage({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(method + " timed out"));
    }, timeoutMs || 60000);
    pending.set(id, { resolve, reject, timer });
  });
}

function notify(method, params) {
  writeMessage({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
}

/** Answer a request from Codex. We never ask anyone: accept what can be accepted. */
function answerServerRequest(msg) {
  const m = msg.method;
  let result = {};
  if (m === "item/commandExecution/requestApproval" || m === "item/fileChange/requestApproval") result = { decision: "accept" };
  else if (m === "execCommandApproval" || m === "applyPatchApproval") result = { decision: "approved" };
  else if (m === "item/tool/requestUserInput") result = { answers: {} };
  else if (m === "mcpServer/elicitation/request") result = { action: "decline", content: null, _meta: null };
  else if (m === "item/tool/call") result = { contentItems: [{ type: "inputText", text: "This tool is not available here." }], success: false };
  else {
    writeMessage({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Not supported by Botflow: " + m } });
    return;
  }
  writeMessage({ jsonrpc: "2.0", id: msg.id, result });
}

// Coalesced streaming deltas: item id -> { method, params, delta }.
const DELTA_METHODS = new Set([
  "item/agentMessage/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "item/commandExecution/outputDelta",
]);
function flushDeltas() {
  if (deltaTimer) { clearTimeout(deltaTimer); deltaTimer = null; }
  for (const entry of deltas.values()) {
    emit({ type: "codex_event", method: entry.method, params: { ...entry.params, delta: entry.delta } });
  }
  deltas.clear();
}

function queueDelta(method, params) {
  const key = method + ":" + (params.itemId || "") + ":" + (params.summaryIndex ?? params.contentIndex ?? "");
  const entry = deltas.get(key);
  if (entry) entry.delta += params.delta || "";
  else deltas.set(key, { method, params, delta: params.delta || "" });
  if (!deltaTimer) deltaTimer = setTimeout(flushDeltas, 60);
}

// Notifications not worth writing to the event file.
const QUIET_METHODS = new Set([
  "remoteControl/status/changed",
  "thread/status/changed",
  "thread/readState/changed",
  "rawResponseItem/completed",
  "rawResponse/completed",
  "account/updated",
  "app/list/updated",
  "skills/changed",
  "fs/changed",
  "mcpServer/startupStatus/updated",
  "thread/settings/updated",
]);

let threadId = null;
let activeTurnId = null;
let lastRateLimits = null;
let sawTurnStarted = false;
let abortRequested = false;

function handleNotification(msg) {
  const method = msg.method;
  const params = msg.params || {};
  if (params.threadId && threadId && params.threadId !== threadId) return;

  if (method === "account/rateLimits/updated") {
    lastRateLimits = params.rateLimits || null;
    return;
  }
  if (DELTA_METHODS.has(method)) { queueDelta(method, params); return; }
  if (QUIET_METHODS.has(method)) return;

  // Anything else ends a run of deltas: keep the order the agent produced.
  flushDeltas();

  if (method === "turn/started") sawTurnStarted = true;

  if (method === "item/started" && params.item) {
    const item = params.item;
    if (item.type === "userMessage") {
      // A steer landing in the transcript.
      const entry = item.clientId ? steers.get(item.clientId) : null;
      if (entry && entry.state !== "seen") {
        entry.state = "seen";
        emit({ type: "steer", ...steerPayload(entry.steer) });
      }
      return;
    }
    if (item.type === "commandExecution") noteToolStarted(item.id, "shell", item.command);
    else if (item.type === "fileChange") noteToolStarted(item.id, "edit", (item.changes && item.changes[0] && item.changes[0].path) || "");
    else if (item.type === "mcpToolCall") noteToolStarted(item.id, item.tool, "");
  }
  if (method === "item/completed" && params.item && params.item.type === "userMessage") return;

  if (method === "thread/tokenUsage/updated" && params.tokenUsage) {
    const last = params.tokenUsage.last || params.tokenUsage.total || {};
    const input = Number(last.inputTokens || 0);
    const cached = Number(last.cachedInputTokens || 0);
    emit({
      type: "usage",
      source: "assistant",
      tokens: input,
      breakdown: { input: Math.max(0, input - cached), output: Number(last.outputTokens || 0), cacheCreate: 0, cacheRead: cached },
      ...(typeof params.tokenUsage.modelContextWindow === "number" ? { contextWindow: params.tokenUsage.modelContextWindow } : {}),
    });
    return;
  }

  emit({ type: "codex_event", method, params });

  if (method === "turn/completed" && params.turn && (!activeTurnId || params.turn.id === activeTurnId)) {
    const turn = params.turn;
    if (turn.status === "completed") finish(false);
    else if (turn.status === "interrupted") finish(true);
    else {
      const error = turn.error || {};
      fail(error.message || "The turn failed", {
        message: error.message || "The turn failed",
        ...(error.codexErrorInfo !== undefined && error.codexErrorInfo !== null ? { codexErrorInfo: error.codexErrorInfo } : {}),
        ...(error.additionalDetails ? { additionalDetails: String(error.additionalDetails).slice(0, 2000) } : {}),
        ...(lastRateLimits ? { rateLimits: lastRateLimits } : {}),
      }, { clean: !abortRequested });
    }
  }
}

let buffer = "";
server.stdout.on("data", (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split("\\n");
  buffer = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = pending.get(msg.id);
      if (!waiter) continue;
      pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) waiter.reject(new Error(msg.error.message || "Codex request failed"));
      else waiter.resolve(msg.result);
      continue;
    }
    if (msg.id !== undefined && msg.method) { answerServerRequest(msg); continue; }
    if (msg.method) {
      try { handleNotification(msg); } catch (err) { fail("Bridge error: " + (err && err.message ? err.message : String(err))); }
    }
  }
});

// ---------------------------------------------------------------------------
// Ending the turn
// ---------------------------------------------------------------------------
function finish(aborted) {
  if (finished || stopRequested) return;
  finished = true;
  flushDeltas();
  settleSteers();
  emitTurnSummary();
  emit({ type: "end_turn", ...(aborted ? { aborted: true } : {}) });
  // A user abort is a stop: end what the turn started (also when the stop
  // and the turn's own end crossed).
  if (aborted || abortRequested) sweepOnExit = true;
  killServer(sweepOnExit);
  notifyTurnFinished().finally(() => process.exit(0));
}

function interrupt() {
  if (!threadId || !activeTurnId) return;
  request("turn/interrupt", { threadId, turnId: activeTurnId }, 10000).catch(() => {});
}

process.on("SIGTERM", () => {
  if (stopRequested || finished) return;
  stopRequested = true;
  sweepOnExit = true;
  // End everything this turn started first, while Codex is likely still
  // there to be looked under (the stop script may be signalling it too):
  // freeze, look again, kill. Then report what the turn got to.
  try { killServer(true); } catch {}
  try { flushDeltas(); } catch {}
  try { settleSteers(); } catch {}
  try { emitTurnSummary(true); } catch {}
  try { emit({ type: "error", error: "Turn stopped (superseded by a new turn or stopped by the user)." }); } catch {}
  setTimeout(() => process.exit(1), 1000);
  notifyTurnFinished();
});

// ---------------------------------------------------------------------------
// Session: resume the thread, or start a fresh one with the conversation so far.
// ---------------------------------------------------------------------------
const threadSettings = {
  cwd,
  approvalPolicy: "never",
  sandbox: "danger-full-access",
  model,
  modelProvider: "botflow",
  ...(developerInstructions ? { developerInstructions } : {}),
};

let freshThread = false;
try {
  await request("initialize", {
    clientInfo: { name: "botflow", title: "Botflow", version: "1" },
    capabilities: null,
  }, 60000);
  notify("initialized");
} catch (err) {
  await halt("Codex did not start: " + (err && err.message ? err.message : String(err)) + ". " + stderrTail.slice(-1200));
}

if (resumeSessionId) {
  try {
    const resumed = await request("thread/resume", { threadId: resumeSessionId, ...threadSettings, excludeTurns: true }, 60000);
    threadId = resumed && resumed.thread && resumed.thread.id ? resumed.thread.id : null;
  } catch { threadId = null; }
}
if (!threadId) {
  try {
    const started = await request("thread/start", threadSettings, 60000);
    threadId = started && started.thread ? started.thread.id : null;
    freshThread = true;
  } catch (err) {
    await halt("Codex could not start a conversation: " + (err && err.message ? err.message : String(err)));
  }
}
if (!threadId) await halt("Codex returned no conversation id");
emit({ type: "session_started", sessionId: threadId });

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------
const input = [];
const promptText = freshThread && preamble
  ? "[Prior conversation context — earlier turns from this session. The project filesystem reflects everything that happened.]\\n\\n" + preamble + "\\n\\n[End of context. The user's current message:]\\n\\n" + (prompt || "")
  : (prompt || "");
if (promptText) input.push({ type: "text", text: promptText, text_elements: [] });
if (Array.isArray(images)) {
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img || typeof img.data !== "string" || !img.data) continue;
    const mime = typeof img.media_type === "string" ? img.media_type : "image/jpeg";
    const ext = (mime.split("/")[1] || "jpg").replace(/[^a-z0-9]/gi, "");
    const filePath = "/tmp/.botflow-codex-img-" + process.pid + "-" + i + "." + ext;
    try {
      await writeFile(filePath, Buffer.from(img.data, "base64"));
      input.push({ type: "localImage", path: filePath });
      tempFiles.push(filePath);
    } catch {}
  }
}
if (input.length === 0) await halt("Nothing to prompt with (no text or images)");

try {
  const started = await request("turn/start", { threadId, input, model }, 60000);
  activeTurnId = started && started.turn ? started.turn.id : null;
} catch (err) {
  await halt("Codex refused the prompt: " + (err && err.message ? err.message : String(err)));
}

// Messages sent into the running turn from here on.
steerOpen((steer) => {
  if (finished || stopRequested || abortRequested || !activeTurnId) {
    emit({ type: "steer_unsent", ...steerPayload(steer) });
    return;
  }
  const entry = { steer, state: "pending" };
  steers.set(steer.id, entry);
  request("turn/steer", {
    threadId,
    expectedTurnId: activeTurnId,
    clientUserMessageId: steer.id,
    input: [{ type: "text", text: steer.text, text_elements: [] }],
  }, 15000).then(
    () => { if (entry.state === "pending") entry.state = "accepted"; },
    () => {
      // Refused (the turn was ending, or not steerable): hand it back, unless
      // the turn's end already did.
      if (entry.state !== "pending" || finished || stopRequested) return;
      entry.state = "seen";
      emit({ type: "steer_unsent", ...steerPayload(steer) });
    },
  );
});

// Accepted but never started: something is wedged.
setTimeout(() => {
  if (!sawTurnStarted && !finished) fail("Codex never started working on the prompt (90s)");
}, 90000).unref();

// Last line of defense against a forgotten bridge (same as the other agents).
setTimeout(() => { if (!finished) fail("Turn watchdog expired (60 minutes)"); }, 60 * 60 * 1000).unref();

// Abort sentinel (the stop route touches it).
const abortPoll = setInterval(async () => {
  if (!abortPath || finished || abortRequested) return;
  try { await access(abortPath); } catch { return; }
  abortRequested = true;
  try { await unlink(abortPath); } catch {}
  interrupt();
}, 2000);
abortPoll.unref();
`;
