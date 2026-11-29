/**
 * Workspace checkpoints: JavaScript that runs INSIDE the sandbox.
 *
 * Before and after every turn the bridge snapshots the project's files into
 * a hidden Git repository that lives outside the workspace
 * (`~/.botflow/checkpoints.git`). It is separate from any repository the
 * user has in the project: nothing is committed to their branch, nothing
 * shows up in `git status`, and it works for projects with no repository at
 * all. The snapshots give each turn its list of changed files and make
 * "undo this turn" possible.
 *
 * What is snapshotted is what `git add -A` would take: every file the
 * project's own `.gitignore` does not exclude, minus a short list of build
 * output directories. Ignored files (`.env.local`, `node_modules`) are
 * neither recorded nor restored.
 *
 * Two forms of the same code:
 *   - CHECKPOINT_LIB_SOURCE is pasted into both bridge scripts;
 *   - CHECKPOINT_CLI_SOURCE is a standalone script the server runs for
 *     rewind and redo (`node checkpoint.mjs rewind <turnId> <undoId>`).
 *
 * The source is a raw string: write plain JavaScript, with no backticks and
 * no dollar-brace sequences.
 */

/** Bump when the script changes so sandboxes rewrite their copy. */
export const CHECKPOINT_SCRIPT_VERSION = "1";

/** Where the server keeps the standalone script in the sandbox. */
export const CHECKPOINT_CLI_PATH = `/tmp/botflow-cc/checkpoint-v${CHECKPOINT_SCRIPT_VERSION}.mjs`;

/** Most changed files listed for one turn; the rest are counted, not named. */
export const MAX_CHANGED_FILES = 200;

export const CHECKPOINT_LIB_SOURCE = String.raw`
// ---------------------------------------------------------------------------
// Workspace checkpoints (generated from src/lib/agent/checkpoints/script.ts).
// ---------------------------------------------------------------------------
import * as ckptFs from "node:fs";
import * as ckptCp from "node:child_process";
import * as ckptPath from "node:path";

const CKPT_WORKSPACE = process.env.BOTFLOW_WORKSPACE || "/vercel/sandbox";
const CKPT_GIT_DIR =
  process.env.BOTFLOW_CHECKPOINT_DIR || ckptPath.join(process.env.HOME || "/tmp", ".botflow", "checkpoints.git");
const CKPT_MAX_FILES = ${MAX_CHANGED_FILES};
// Build output and dependency folders are never worth restoring, and a
// project that forgot to ignore them would make every snapshot slow.
const CKPT_EXCLUDES = [
  "node_modules/", ".next/", ".turbo/", ".cache/", ".vercel/", ".expo/", ".parcel-cache/",
  "dist/", "build/", "out/", "coverage/", ".build/", "DerivedData/", "Pods/",
  ".venv/", "__pycache__/", ".botflow/", "*.log", ".DS_Store",
];

function ckptSleep(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}

function ckptGit(args, opts) {
  const options = opts || {};
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_AUTHOR_NAME: "Botflow",
    GIT_AUTHOR_EMAIL: "checkpoints@botflow.invalid",
    GIT_COMMITTER_NAME: "Botflow",
    GIT_COMMITTER_EMAIL: "checkpoints@botflow.invalid",
  };
  // The user's own repository must never be picked up by accident.
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  const full = [
    "--git-dir=" + CKPT_GIT_DIR,
    "--work-tree=" + CKPT_WORKSPACE,
    "-c", "safe.directory=*",
    "-c", "core.autocrlf=false",
    "-c", "core.fsmonitor=false",
    "-c", "advice.addEmbeddedRepo=false",
    "-c", "gc.auto=0",
    ...args,
  ];
  let lastError = null;
  // Two threads' bridges share this repository; one may hold the index lock.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return ckptCp.execFileSync("git", full, {
        cwd: CKPT_WORKSPACE,
        env,
        encoding: options.raw ? "buffer" : "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: options.timeout || 60000,
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (err) {
      lastError = err;
      const text = String((err && err.stderr) || (err && err.message) || "");
      if (!/index\.lock|Unable to create .*\.lock/.test(text)) break;
      ckptSleep(250 * (attempt + 1));
    }
  }
  throw lastError;
}

function ckptEnsureRepo() {
  if (ckptFs.existsSync(ckptPath.join(CKPT_GIT_DIR, "HEAD"))) return;
  ckptFs.mkdirSync(CKPT_GIT_DIR, { recursive: true });
  ckptGit(["init", "-q"]);
  ckptFs.mkdirSync(ckptPath.join(CKPT_GIT_DIR, "info"), { recursive: true });
  ckptFs.writeFileSync(ckptPath.join(CKPT_GIT_DIR, "info", "exclude"), CKPT_EXCLUDES.join("\n") + "\n");
}

function ckptRef(name) {
  return "refs/botflow/" + name;
}

/** The commit a checkpoint points at, or null. */
function ckptResolve(name) {
  try {
    return ckptGit(["rev-parse", "--verify", "--quiet", ckptRef(name) + "^{commit}"]).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Record the workspace as it is now under the given name. Returns the commit
 * id, or null when it could not be taken (no git, a timeout): a turn without
 * a checkpoint still runs, it just cannot be undone. "timeoutMs" bounds the
 * work when the caller is in a hurry (the bridge is being stopped).
 */
function ckptSnapshot(name, timeoutMs) {
  try {
    ckptEnsureRepo();
    ckptGit(["add", "-A", "--", "."], { timeout: timeoutMs || 90000 });
    const tree = ckptGit(["write-tree"]).trim();
    const commit = ckptGit(["commit-tree", tree, "-m", name]).trim();
    ckptGit(["update-ref", ckptRef(name), commit]);
    return commit;
  } catch (err) {
    try { process.stderr.write("[checkpoint] snapshot failed: " + String((err && err.message) || err).slice(0, 400) + "\n"); } catch {}
    return null;
  }
}

/** Files that differ between two checkpoints, with added and removed line counts. */
function ckptChangedFiles(fromCommit, toCommit) {
  const files = [];
  try {
    const status = new Map();
    const names = ckptGit(["diff", "--name-status", "--no-renames", "-z", fromCommit, toCommit]).split("\0");
    for (let i = 0; i + 1 < names.length; i += 2) {
      const code = names[i];
      status.set(names[i + 1], code === "A" ? "added" : code === "D" ? "deleted" : "modified");
    }
    const stats = ckptGit(["diff", "--numstat", "--no-renames", "-z", fromCommit, toCommit]).split("\0");
    for (const line of stats) {
      if (!line) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const path = parts.slice(2).join("\t");
      files.push({
        path,
        status: status.get(path) || "modified",
        // Binary files report "-" for both counts.
        additions: Number(parts[0]) || 0,
        deletions: Number(parts[1]) || 0,
      });
    }
  } catch (err) {
    try { process.stderr.write("[checkpoint] diff failed: " + String((err && err.message) || err).slice(0, 400) + "\n"); } catch {}
    return { files: [], truncated: false, failed: true };
  }
  return { files: files.slice(0, CKPT_MAX_FILES), truncated: files.length > CKPT_MAX_FILES };
}

/**
 * Put the workspace back to a checkpoint. "current" is a checkpoint of the
 * workspace as it is right now, taken by the caller; it is how files created
 * since the target are found and removed, and it is what a redo restores.
 */
function ckptRestore(targetCommit, currentCommit) {
  let removed = 0;
  const added = ckptGit(["diff", "--name-only", "--diff-filter=A", "--no-renames", "-z", targetCommit, currentCommit])
    .split("\0")
    .filter(Boolean);
  const root = ckptPath.resolve(CKPT_WORKSPACE);
  for (const rel of added) {
    const abs = ckptPath.resolve(root, rel);
    // Never follow a path out of the workspace.
    if (abs !== root && !abs.startsWith(root + ckptPath.sep)) continue;
    try { ckptFs.rmSync(abs, { force: true }); removed += 1; } catch {}
  }
  ckptGit(["checkout", "-f", targetCommit, "--", "."], { timeout: 120000 });
  return { removed };
}

/** Drop checkpoints older than two weeks, then let git reclaim the space. */
function ckptPrune() {
  try {
    const cutoff = Math.floor(Date.now() / 1000) - 14 * 24 * 60 * 60;
    const refs = ckptGit(["for-each-ref", "--format=%(refname) %(committerdate:unix)", "refs/botflow/"]).split("\n");
    let dropped = 0;
    for (const line of refs) {
      const space = line.lastIndexOf(" ");
      if (space < 0) continue;
      if (Number(line.slice(space + 1)) < cutoff) {
        try { ckptGit(["update-ref", "-d", line.slice(0, space)]); dropped += 1; } catch {}
      }
    }
    if (dropped > 0) {
      const child = ckptCp.spawn("git", ["--git-dir=" + CKPT_GIT_DIR, "gc", "--prune=now", "--quiet"], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    }
  } catch {}
}
`;

export const CHECKPOINT_CLI_SOURCE = `#!/usr/bin/env node
/* eslint-disable */
${CHECKPOINT_LIB_SOURCE}
${String.raw`
// ---------------------------------------------------------------------------
// Command line, run by the server:
//   has <turnId>               is there a checkpoint from before this turn?
//   rewind <turnId> <undoId>   restore the workspace to before the turn
//   redo <undoId>              undo that rewind
// Prints one line of JSON.
// ---------------------------------------------------------------------------
const TURN_ID = /^[a-z0-9]{4,32}$/;
const UNDO_ID = /^[0-9a-f-]{36}$/;

function ckptReply(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function ckptMain(argv) {
  const command = argv[0];
  if (command === "has") {
    if (!TURN_ID.test(argv[1] || "")) return ckptReply({ ok: false, error: "bad_turn_id" });
    return ckptReply({ ok: true, exists: Boolean(ckptResolve("turn/" + argv[1] + "/pre")) });
  }
  if (command === "rewind") {
    const turnId = argv[1] || "";
    const undoId = argv[2] || "";
    if (!TURN_ID.test(turnId) || !UNDO_ID.test(undoId)) return ckptReply({ ok: false, error: "bad_arguments" });
    const target = ckptResolve("turn/" + turnId + "/pre");
    if (!target) return ckptReply({ ok: false, error: "no_checkpoint" });
    // Keep what is there now, so the rewind can itself be undone.
    const current = ckptSnapshot("undo/" + undoId);
    if (!current) return ckptReply({ ok: false, error: "snapshot_failed" });
    const changed = ckptChangedFiles(target, current);
    const result = ckptRestore(target, current);
    return ckptReply({ ok: true, files: changed.files.length, removed: result.removed });
  }
  if (command === "redo") {
    const undoId = argv[1] || "";
    if (!UNDO_ID.test(undoId)) return ckptReply({ ok: false, error: "bad_arguments" });
    const target = ckptResolve("undo/" + undoId);
    if (!target) return ckptReply({ ok: false, error: "no_checkpoint" });
    const current = ckptSnapshot("undo/" + undoId + "-redo");
    if (!current) return ckptReply({ ok: false, error: "snapshot_failed" });
    const result = ckptRestore(target, current);
    try { ckptGit(["update-ref", "-d", ckptRef("undo/" + undoId + "-redo")]); } catch {}
    return ckptReply({ ok: true, removed: result.removed });
  }
  return ckptReply({ ok: false, error: "unknown_command" });
}

try {
  ckptMain(process.argv.slice(2));
} catch (err) {
  ckptReply({ ok: false, error: "failed", detail: String((err && err.message) || err).slice(0, 500) });
}
`}`;
