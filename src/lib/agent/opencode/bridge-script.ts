/**
 * Source of the OpenCode bridge script that runs inside the Vercel Sandbox.
 *
 * Mirrors the CC bridge contract (src/lib/agent/claude-code/bridge-script.ts):
 * reads a JSON config from BOTFLOW_CONFIG_PATH, drives the agent, and streams
 * NDJSON events to stdout with the same envelope the route loop expects —
 *   { type: "ready" }
 *   { type: "session_started", sessionId }
 *   { type: "oc_event", event }                  (opencode Event, session-scoped)
 *   { type: "usage", tokens, breakdown, cost }   (from assistant message.updated)
 *   { type: "compact_boundary", trigger, preTokens }
 *   { type: "end_turn", aborted? }
 *   { type: "error", error, info? }              (info: the session error's fields)
 * plus the events both bridges share: context, steer, steer_unsent,
 * turn_summary (see src/lib/agent/translator-core.ts).
 *
 * Mechanics (locked by the 1.17.13 integration spike — see
 * docs/features/opencode-agent.md):
 *  - Spawns a PER-TURN `opencode serve` on 127.0.0.1 with an explicit random
 *    high port (--port=0 is NOT honored), passing the full config inline via
 *    OPENCODE_CONFIG_CONTENT. The server dies with the bridge (process-group
 *    kill), so rotated per-turn credentials are never cached across turns;
 *    sessions persist on disk under ~/.local/share/opencode and resume by id.
 *  - Talks to the server with plain fetch + a minimal SSE reader on /event —
 *    deliberately NO @opencode-ai/sdk dependency in the sandbox (four trivial
 *    endpoints; fewer moving parts, no SDK/server version-skew surface).
 *  - Permissions are all-allow in config (the sandbox is the isolation
 *    boundary — same rationale as CC's bypassPermissions); permission.updated
 *    events get a defensive "always" reply as a backstop.
 *  - The builtin `question` tool is disabled per prompt; our MCP
 *    botflow_ask_question is the question primitive (renders the platform's
 *    QuestionPrompt UI via the host callback).
 *  - A MessageAbortedError on session.error is a NORMAL end (user abort), not
 *    an error. Aborts arrive via a sentinel file (or SIGTERM from the stop
 *    route / next turn's prepare script); the bridge polls the sentinel and
 *    calls POST /session/{id}/abort.
 *  - Turn-lifecycle parity with the CC bridge (v25): events are teed to
 *    BOTFLOW_EVENT_FILE so the host can re-attach after its streaming route
 *    dies at maxDuration; the pid is written to BOTFLOW_PID_FILE so the host
 *    can kill/probe this bridge across requests; SIGTERM aborts the session
 *    and nukes the opencode server process group.
 *
 * Bump OPENCODE_SCRIPTS_VERSION whenever THIS file or mcp-script.ts changes —
 * one marker covers both (they're written together by writeOpenCodeScripts).
 *
 * Config shape:
 *   {
 *     prompt: string,
 *     images?: { media_type: string, data: string }[],   // base64
 *     sessionId?: string,                                // resume if valid
 *     model: { providerID: string, modelID: string },
 *     cwd: string,                                       // /vercel/sandbox
 *     appendPromptPath: string,                          // instructions file
 *     opencodeBin: string,                               // absolute binary path
 *     abortPath: string,                                 // sentinel file
 *     turnId?: string,                                   // names this turn's checkpoints
 *     context?: { provider, billing },                   // who pays; failure wording
 *     checkpoints?: boolean,                             // false turns snapshots off
 *     mcp?: {
 *       scriptPath: string,
 *       apiBase: string,
 *       toolToken: string,
 *       tools: string[],
 *       oauthProviderIds: string[],
 *     },
 *   }
 */

import { CHECKPOINT_LIB_SOURCE } from "../checkpoints/script";
import { STEER_LIB_SOURCE } from "../steer-script";

export const OPENCODE_SCRIPTS_VERSION = "19";

export const OPENCODE_BRIDGE_SOURCE = `#!/usr/bin/env node
/* eslint-disable */
/**
 * Botflow OpenCode bridge. Generated file — the source of truth is
 * src/lib/agent/opencode/bridge-script.ts.
 */
import { spawn } from "node:child_process";
import { readFile, writeFile, access, unlink } from "node:fs/promises";
import { appendFileSync, writeFileSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
${CHECKPOINT_LIB_SOURCE}
${STEER_LIB_SOURCE}

// Tee every event to BOTFLOW_EVENT_FILE (in addition to stdout) — same
// contract as the CC bridge (v25): the file is what lets the host re-attach
// to this turn after its streaming route dies at maxDuration. The bridge
// (and the turn) keep going regardless.
const EVENT_FILE = process.env.BOTFLOW_EVENT_FILE || null;

function emit(event) {
  const line = JSON.stringify(event) + "\\n";
  process.stdout.write(line);
  if (EVENT_FILE) {
    try { appendFileSync(EVENT_FILE, line); } catch { /* tee is best-effort */ }
  }
}

// Live Activity heartbeat for the Botflow iOS app (/api/internal/agent/
// turn-progress): "the agent just started this step". Off unless the platform
// asks for it (the person who started the turn uses the app), fire-and-forget,
// and at most one request every four seconds however fast the agent works.
const PROGRESS_BEACON = process.env.BOTFLOW_PROGRESS_BEACON === "1";
const progressSeen = new Set();
let progressSteps = 0;
let progressLastSent = 0;
let progressPending = null;
let progressTimer = null;

function progressDetail(input) {
  if (!input || typeof input !== "object") return "";
  const v = input.file_path || input.filePath || input.path || input.command || input.pattern || input.query || input.url || input.description || "";
  return typeof v === "string" ? v.split("\\n")[0].slice(0, 160) : "";
}

function sendProgress() {
  progressTimer = null;
  const next = progressPending;
  progressPending = null;
  const base = process.env.BOTFLOW_API_BASE;
  const token = process.env.BOTFLOW_TURN_TOKEN;
  if (!next || !base || !token) return;
  progressLastSent = Date.now();
  const headers = { "authorization": "Bearer " + token, "content-type": "application/json" };
  if (process.env.BOTFLOW_VERCEL_BYPASS) {
    headers["x-vercel-protection-bypass"] = process.env.BOTFLOW_VERCEL_BYPASS;
  }
  try {
    fetch(base + "/api/internal/agent/turn-progress", {
      method: "POST",
      headers,
      body: JSON.stringify(next),
      signal: AbortSignal.timeout(8000),
    }).catch(() => {});
  } catch {}
}

function noteToolStarted(id, name, input) {
  if (!PROGRESS_BEACON || !id || progressSeen.has(id)) return;
  progressSeen.add(id);
  progressSteps += 1;
  progressPending = { tool: String(name || "tool"), detail: progressDetail(input), steps: progressSteps };
  if (progressTimer) return;
  progressTimer = setTimeout(sendProgress, Math.max(0, 4000 - (Date.now() - progressLastSent)));
  // Never keep the bridge alive just to send a heartbeat.
  if (progressTimer.unref) progressTimer.unref();
}

// Set once the turn has a checkpoint: writes the turn's summary (changed
// files, whether it can be undone). Every way out calls it BEFORE the
// terminal event, because readers stop at that event.
let emitTurnSummary = function () {};

// Set once the bridge has been told to stop (SIGTERM). The stop handler
// writes the turn's ending; nothing else may write another after it.
let stopRequested = false;

function fail(message, info) {
  if (stopRequested) return;
  try { steerClose(); } catch {}
  try { emitTurnSummary(); } catch {}
  emit({ type: "error", error: message, ...(info ? { info } : {}) });
  process.exit(1);
}

// Tell the platform this turn is over so it saves the reply server-side — no
// browser may be watching this thread. Best-effort and bounded: a failed
// notify only means the reply is saved when a viewer next opens the thread.
async function notifyTurnFinished() {
  // Free the thread first: the platform starts the next queued message from
  // this notify, and its "is the thread's agent still running?" check reads
  // this pidfile. The work is done; only the exit is left.
  if (process.env.BOTFLOW_PID_FILE) {
    try { unlinkSync(process.env.BOTFLOW_PID_FILE); } catch {}
  }
  const base = process.env.BOTFLOW_API_BASE;
  const token = process.env.BOTFLOW_TURN_TOKEN;
  if (!base || !token) return;
  const headers = { "authorization": "Bearer " + token, "content-type": "application/json" };
  if (process.env.BOTFLOW_VERCEL_BYPASS) {
    headers["x-vercel-protection-bypass"] = process.env.BOTFLOW_VERCEL_BYPASS;
  }
  try {
    await fetch(base + "/api/internal/agent/turn-finished", {
      method: "POST",
      headers,
      body: "{}",
      signal: AbortSignal.timeout(15000),
    });
  } catch {}
}


// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const configPath = process.env.BOTFLOW_CONFIG_PATH;
if (!configPath) fail("BOTFLOW_CONFIG_PATH env var is required");

let config;
try {
  config = JSON.parse(await readFile(configPath, "utf-8"));
} catch (err) {
  fail("Failed to read config file: " + (err && err.message ? err.message : String(err)));
}

const {
  prompt,
  images,
  sessionId: resumeSessionId,
  model,
  cwd,
  appendPromptPath,
  opencodeBin,
  abortPath,
  mcp,
  provider: providerConfig,
  turnId,
  context,
  checkpoints,
} = config;

if (!opencodeBin || !model || !model.providerID || !model.modelID) {
  fail("Config missing opencodeBin/model");
}

// Advertise our pid so the host can kill/probe this bridge from a later
// request — same contract as the CC bridge (one in-sandbox agent per
// project; the next turn's prepare script kills us first).
const pidFile = process.env.BOTFLOW_PID_FILE;
if (pidFile) {
  try {
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, String(process.pid));
  } catch { /* liveness probing degrades gracefully without it */ }
}

emit({ type: "ready" });
emit({ type: "context", ...(context && typeof context === "object" ? context : {}), ...(cwd ? { cwd } : {}) });

// ---------------------------------------------------------------------------
// Checkpoint: record the workspace before the agent touches it. The turn's
// summary compares it with the state at the end.
// ---------------------------------------------------------------------------
let checkpointBefore = null;
if (turnId && checkpoints !== false) {
  ckptPrune();
  checkpointBefore = ckptSnapshot("turn/" + turnId + "/pre");
}
let summaryDone = false;
// "hurry" is set when the bridge is being stopped: the host waits only a few
// seconds for us, so the closing snapshot gets two of them.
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
      if (!diff.failed) {
        files = diff.files;
        truncated = diff.truncated;
        filesKnown = true;
      }
    }
  }
  emit({
    type: "turn_summary",
    turnId,
    // Undo needs only the snapshot from before the turn.
    checkpoint: Boolean(checkpointBefore),
    files,
    ...(truncated ? { truncated: true } : {}),
    // The turn can be undone, but what it changed could not be listed.
    ...(checkpointBefore && !filesKnown ? { filesUnknown: true } : {}),
  });
};

// ---------------------------------------------------------------------------
// opencode.json — passed inline via OPENCODE_CONFIG_CONTENT (highest
// file-level precedence; nothing written into the user's project).
// The model is DECLARED explicitly: the binary's bundled models.dev snapshot
// lags our registry, and undeclared models don't resolve.
// ---------------------------------------------------------------------------
const ocConfig = {
  autoupdate: false,
  share: "disabled",
  permission: {
    edit: "allow",
    bash: "allow",
    webfetch: "allow",
    doom_loop: "allow",
    external_directory: "allow",
  },
  instructions: [appendPromptPath],
  // Pin the small model (title generation etc.) to the turn's model: its
  // calls transit the same proxied provider and must be priced/allowlisted.
  small_model: model.providerID + "/" + model.modelID,
  provider: {
    [model.providerID]: {
      // Proxied modes route the provider through /api/internal/llm-proxy
      // with the bfap_ token as the api key; codex-oauth mode has no
      // providerConfig (auth.json carries the real ChatGPT tokens).
      // A provider OpenCode has no adapter for by name (a hackathon's custom
      // endpoint) says which one to load.
      ...(providerConfig && providerConfig.npm
        ? { npm: providerConfig.npm, name: providerConfig.name || model.providerID }
        : {}),
      ...(providerConfig && providerConfig.baseURL
        ? {
            options: {
              baseURL: providerConfig.baseURL,
              apiKey: providerConfig.apiKey,
              ...(providerConfig.headers ? { headers: providerConfig.headers } : {}),
            },
          }
        : {}),
      // Empty override → capabilities/limits come from the bundled catalog;
      // models the pinned catalog lacks carry an explicit declaration.
      models: {
        [model.modelID]: model.declaration || {},
      },
    },
  },
};
if (mcp && mcp.scriptPath) {
  ocConfig.mcp = {
    botflow: {
      type: "local",
      command: ["node", mcp.scriptPath],
      environment: {
        BOTFLOW_API_BASE: mcp.apiBase,
        BOTFLOW_TOOL_TOKEN: mcp.toolToken,
        BOTFLOW_TOOLS: (mcp.tools || []).join(","),
        BOTFLOW_OAUTH_PROVIDER_IDS: (mcp.oauthProviderIds || []).join(","),
        // Vercel preview deployments answer cookie-less requests with an HTML
        // auth page; this is the official automation bypass (preview-only).
        ...(mcp.vercelBypass ? { BOTFLOW_VERCEL_BYPASS: mcp.vercelBypass } : {}),
      },
      enabled: true,
      // MCP request timeout — OpenCode applies this to BOTH the tool-list
      // fetch AND every client.callTool (verified against pinned OpenCode's
      // mcp/index.ts). It must comfortably exceed the slowest host tool:
      // convex_deploy (installs + push) can run minutes, and the waitable
      // modal tools hold one ~20s host poll window before returning
      // still-pending. The old 15s value made both surface as raw
      // "MCP error -32001: Request timed out" to the model.
      timeout: 600000,
    },
  };
}

// ---------------------------------------------------------------------------
// Spawn "opencode serve" — explicit random high port, retry on collision.
// Readiness line: "opencode server listening on <url>".
// ---------------------------------------------------------------------------
let serveChild = null;

function killServer() {
  if (!serveChild || serveChild.killed) return;
  try {
    process.kill(-serveChild.pid, "SIGKILL");
  } catch {
    try { serveChild.kill("SIGKILL"); } catch { /* gone */ }
  }
}
process.on("exit", killServer);

// SIGTERM = superseded by a new turn or explicit user stop. Node's default
// signal death would NOT fire the "exit" handler, orphaning the opencode
// server (which keeps burning the user's own credits) — so handle it: abort
// the session (best-effort, so opencode records a clean abort), nuke the
// server process group, and exit.
process.on("SIGTERM", () => {
  if (stopRequested) return;
  // From here the stop handler owns the turn's ending: the abort below makes
  // the session report idle or an abort error, which must not write a second one.
  stopRequested = true;
  // Stop the agent first so the snapshot below is of files at rest.
  try {
    if (sessionId) {
      api("POST", "/session/" + encodeURIComponent(sessionId) + "/abort").catch(() => {});
    }
  } catch {}
  try { steerClose(); } catch {}
  try { emitTurnSummary(true); } catch {}
  try { emit({ type: "error", error: "Turn stopped (superseded by a new turn or stopped by the user)." }); } catch {}
  setTimeout(() => {
    killServer();
    process.exit(1);
  }, 1000);
  notifyTurnFinished();
});

async function startServer() {
  let lastOutput = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const child = spawn(opencodeBin, ["serve", "--hostname=127.0.0.1", "--port=" + port], {
      cwd,
      env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(ocConfig) },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // own process group so killServer nukes any MCP children too
    });

    const result = await new Promise((resolve) => {
      let out = "";
      const timer = setTimeout(() => resolve({ ok: false, out, timeout: true }), 45000);
      child.stdout.on("data", (d) => {
        out += d.toString();
        const m = out.match(/opencode server listening on (\\S+)/);
        if (m) {
          clearTimeout(timer);
          resolve({ ok: true, url: m[1] });
        }
      });
      child.stderr.on("data", (d) => { out += d.toString(); });
      child.on("exit", () => {
        clearTimeout(timer);
        resolve({ ok: false, out, exited: true });
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ ok: false, out: out + String(err), exited: true });
      });
    });

    if (result.ok) {
      serveChild = child;
      return result.url;
    }
    lastOutput = result.out || "";
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    if (result.timeout) break; // a timeout won't improve with a new port
  }
  fail("opencode serve failed to start. Output tail: " + lastOutput.slice(-1500));
}

const baseUrl = await startServer();

// ---------------------------------------------------------------------------
// Minimal HTTP helpers (directory-scoped endpoints).
// ---------------------------------------------------------------------------
const dirQuery = "?directory=" + encodeURIComponent(cwd);

async function api(method, path, body) {
  const res = await fetch(baseUrl + path + dirQuery, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return res;
}

// ---------------------------------------------------------------------------
// Session: resume when the pointer is still valid, else create fresh.
// ---------------------------------------------------------------------------
let sessionId = null;
if (resumeSessionId) {
  try {
    const res = await api("GET", "/session/" + encodeURIComponent(resumeSessionId));
    if (res.ok) sessionId = resumeSessionId;
  } catch { /* fall through to create */ }
}
if (!sessionId) {
  const res = await api("POST", "/session", { title: "Botflow agent session" });
  if (!res.ok) fail("Failed to create session (HTTP " + res.status + "): " + (await res.text().catch(() => "")));
  const session = await res.json();
  sessionId = session.id;
}
emit({ type: "session_started", sessionId });

// ---------------------------------------------------------------------------
// Event pump — subscribe BEFORE prompting so nothing races past us.
// SSE frames: "data: {json}\\n\\n".
// ---------------------------------------------------------------------------
let seenBusy = false;
let promptAccepted = false;
let abortRequested = false;
let finished = false;

function extractSessionID(event) {
  const p = event && event.properties;
  if (!p) return null;
  if (typeof p.sessionID === "string") return p.sessionID;
  if (p.part && typeof p.part.sessionID === "string") return p.part.sessionID;
  if (p.info && typeof p.info.sessionID === "string") return p.info.sessionID;
  return null;
}

// A steer is a second prompt sent to the busy session; opencode folds it
// into the running loop. One sent just as the session goes idle starts the
// loop again instead, so "idle" right after a steer is not yet the end.
let lastSteerAt = 0;
let finishTimer = null;
const STEER_SETTLE_MS = 4000;

function finish(aborted) {
  if (finished || stopRequested) return;
  finished = true;
  if (finishTimer) { clearTimeout(finishTimer); finishTimer = null; }
  // Steers that arrived too late go back to the host, which queues them.
  for (const steer of steerClose()) {
    emit({ type: "steer_unsent", id: steer.id, text: steer.text, ...(steer.userId ? { userId: steer.userId } : {}) });
  }
  emitTurnSummary();
  emit({ type: "end_turn", ...(aborted ? { aborted: true } : {}) });
  killServer();
  notifyTurnFinished().finally(() => process.exit(0));
}

/** The session went idle: end the turn, unless a steer may still restart it. */
function finishWhenSettled(aborted) {
  if (finished || finishTimer) return;
  const wait = aborted ? 0 : lastSteerAt + STEER_SETTLE_MS - Date.now();
  if (wait <= 0) return finish(aborted);
  finishTimer = setTimeout(() => { finishTimer = null; finish(aborted); }, wait);
}

/** The session is working again: an end that was waiting to settle is off. */
function cancelPendingFinish() {
  if (finishTimer) { clearTimeout(finishTimer); finishTimer = null; }
}

async function sendSteer(steer) {
  if (finished || abortRequested) {
    emit({ type: "steer_unsent", id: steer.id, text: steer.text, ...(steer.userId ? { userId: steer.userId } : {}) });
    return;
  }
  lastSteerAt = Date.now();
  try {
    const res = await api("POST", "/session/" + encodeURIComponent(sessionId) + "/prompt_async", {
      model: { providerID: model.providerID, modelID: model.modelID },
      tools: { question: false },
      parts: [{ type: "text", text: steer.text }],
    });
    if (res.status !== 204 && !res.ok) throw new Error("HTTP " + res.status);
    lastSteerAt = Date.now();
    emit({ type: "steer", id: steer.id, text: steer.text, ...(steer.userId ? { userId: steer.userId } : {}) });
  } catch {
    emit({ type: "steer_unsent", id: steer.id, text: steer.text, ...(steer.userId ? { userId: steer.userId } : {}) });
  }
}

function handleEvent(event) {
  const sid = extractSessionID(event);
  // Global events (server.connected etc.) and other sessions' traffic are
  // not the translator's business.
  if (sid !== sessionId) return;

  emit({ type: "oc_event", event });

  const t = event.type;
  const p = event.properties || {};

  if (t === "message.part.updated" && p.part && p.part.type === "tool" && p.part.state && p.part.state.status !== "pending") {
    noteToolStarted(p.part.callID, p.part.tool, p.part.state.input);
  }

  if (t === "message.updated" && p.info && p.info.role === "assistant" && p.info.tokens) {
    const tk = p.info.tokens;
    const cacheRead = Number((tk.cache && tk.cache.read) || 0);
    const cacheWrite = Number((tk.cache && tk.cache.write) || 0);
    const input = Number(tk.input || 0);
    const output = Number(tk.output || 0);
    emit({
      type: "usage",
      source: "assistant",
      tokens: input + cacheRead + cacheWrite,
      breakdown: { input, output, cacheCreate: cacheWrite, cacheRead },
      cost: Number(p.info.cost || 0),
    });
  } else if (t === "session.compacted") {
    emit({ type: "compact_boundary", trigger: "auto", preTokens: 0 });
  } else if (t === "permission.updated" && p.id) {
    // Config is all-allow; this is the backstop for permission types the
    // config keys don't cover. Fire-and-forget.
    api("POST", "/session/" + encodeURIComponent(sessionId) + "/permissions/" + encodeURIComponent(p.id), {
      response: "always",
    }).catch(() => {});
  } else if (t === "session.status") {
    const statusType = p.status && p.status.type;
    if (statusType === "busy" || statusType === "retry") { seenBusy = true; cancelPendingFinish(); }
    else if (statusType === "idle" && promptAccepted && seenBusy) finishWhenSettled(abortRequested);
  } else if (t === "session.idle") {
    if (promptAccepted && seenBusy) finishWhenSettled(abortRequested);
  } else if (t === "session.error") {
    const name = p.error && p.error.name ? String(p.error.name) : "";
    if (name.includes("Aborted")) {
      // User abort — a normal end, not a failure.
      finish(true);
    } else {
      if (stopRequested) return;
      const data = (p.error && p.error.data) || {};
      const message = data.message ? String(data.message) : (name || "Unknown session error");
      // The structured fields let the host tell a usage limit from an outage
      // from bad credentials without reading the text.
      const info = {
        ...(name ? { name } : {}),
        message,
        ...(typeof data.statusCode === "number" ? { statusCode: data.statusCode } : {}),
        ...(typeof data.isRetryable === "boolean" ? { isRetryable: data.isRetryable } : {}),
        ...(typeof data.responseBody === "string" ? { responseBody: data.responseBody.slice(0, 2000) } : {}),
      };
      finished = true;
      try { steerClose(); } catch {}
      emitTurnSummary();
      emit({ type: "error", error: name ? name + ": " + message : message, info });
      killServer();
      notifyTurnFinished().finally(() => process.exit(1));
    }
  }
}

async function pumpEvents() {
  const res = await fetch(baseUrl + "/event", { headers: { accept: "text/event-stream" } });
  if (!res.ok || !res.body) fail("Failed to subscribe to /event (HTTP " + res.status + ")");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // SSE frames are separated by a blank line; data lines carry the JSON.
    const frames = buffer.split("\\n\\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      for (const line of frame.split("\\n")) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        try {
          handleEvent(JSON.parse(payload));
        } catch { /* non-JSON keepalive — ignore */ }
      }
    }
  }
  if (!finished) fail("Event stream closed before the turn completed");
}

const pump = pumpEvents().catch((err) => {
  if (!finished) fail("Event pump failed: " + (err && err.message ? err.message : String(err)));
});

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------
const parts = [];
if (typeof prompt === "string" && prompt.length > 0) {
  parts.push({ type: "text", text: prompt });
}
if (Array.isArray(images) && images.length > 0) {
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img || typeof img.data !== "string" || img.data.length === 0) continue;
    const mime = typeof img.media_type === "string" ? img.media_type : "image/jpeg";
    const ext = (mime.split("/")[1] || "jpg").replace(/[^a-z0-9]/gi, "");
    const filePath = "/tmp/.botflow-oc-img-" + process.pid + "-" + i + "." + ext;
    try {
      await writeFile(filePath, Buffer.from(img.data, "base64"));
      parts.push({ type: "file", mime, filename: "image-" + i + "." + ext, url: "file://" + filePath });
    } catch { /* one broken image shouldn't sink the turn */ }
  }
}
if (parts.length === 0) fail("Nothing to prompt with (no text or images)");

{
  const res = await api("POST", "/session/" + encodeURIComponent(sessionId) + "/prompt_async", {
    model: { providerID: model.providerID, modelID: model.modelID },
    // Our MCP botflow_ask_question is the question primitive; the builtin
    // would render nowhere.
    tools: { question: false },
    parts,
  });
  if (res.status !== 204 && !res.ok) {
    fail("prompt_async rejected (HTTP " + res.status + "): " + (await res.text().catch(() => "")).slice(0, 800));
  }
  promptAccepted = true;
}

// Accept messages sent into the running turn from here on.
steerOpen((steer) => { sendSteer(steer); });

// If the prompt was accepted but the session never goes busy, something is
// wedged (bad model id, provider auth failure that didn't surface as an
// event) — don't hang until the route's maxDuration reaps us.
setTimeout(() => {
  if (!seenBusy && !finished) {
    fail("Session never started working within 60s of prompt acceptance");
  }
}, 60000).unref();

// Whole-turn watchdog — the LAST line of defense against a forgotten bridge
// burning the user's own credits. Generous on purpose: turns legitimately
// outlive the route (the client reattaches via the event file), and a modal
// wait alone can hold the turn open for 20 minutes. Wedged bridges are
// normally killed much earlier by the client's no-progress reattach guard or
// the next turn's prepare script.
setTimeout(() => {
  if (!finished) fail("Turn watchdog expired (60 minutes)");
}, 60 * 60 * 1000).unref();

// ---------------------------------------------------------------------------
// Abort sentinel — the route touches this file when the client aborts.
// ---------------------------------------------------------------------------
const abortPoll = setInterval(async () => {
  if (!abortPath || finished || abortRequested) return;
  try {
    await access(abortPath);
  } catch {
    return; // sentinel not present
  }
  abortRequested = true;
  try { await unlink(abortPath); } catch { /* best effort */ }
  api("POST", "/session/" + encodeURIComponent(sessionId) + "/abort").catch(() => {});
  // The abort lands as MessageAbortedError / idle through the event pump.
}, 2000);
abortPoll.unref();

await pump;
`;
