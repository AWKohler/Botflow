/**
 * Sandbox setup for the Codex agent (OpenAI's Codex CLI, driven through its
 * `app-server` protocol). Same pattern as the OpenCode setup
 * (src/lib/agent/opencode/setup.ts): idempotent helpers run on every turn,
 * fast no-ops once their work is done.
 *
 *  - Everything installs LOCALLY under ~/.botflow/codex/ (no sudo, nothing
 *    on PATH; the bridge runs the binary by absolute path), in one directory
 *    per version: each install is built aside and renamed into place, so two
 *    threads starting at once, or an upgrade while a turn runs, never pull
 *    files out from under each other.
 *  - CODEX_HOME is ~/.botflow/codex/home: Codex keeps its conversations
 *    there, so a thread resumes across turns. It never holds a credential:
 *    the model provider is configured per turn on the command line, pointed
 *    at the LLM proxy with the turn's bfap_ token (see turn-start/codex.ts).
 *  - Botflow's tools reach Codex through the same stdio MCP server OpenCode
 *    uses (one copy is written here; it needs @modelcontextprotocol/sdk).
 */
import { getOrCreatePersistentSandbox } from "@/lib/vercel-sandbox";
import { resolveSandboxPaths } from "@/lib/agent/claude-code/setup";
import { OPENCODE_MCP_SCRIPT_SOURCE } from "@/lib/agent/opencode/mcp-script";
import { CODEX_BRIDGE_SOURCE, CODEX_SCRIPTS_VERSION } from "./bridge-script";

export interface CodexSandboxPaths {
  home: string;
  /** ~/.botflow/codex — its own dir (the CC installer wipes ~/.botflow/node_modules). */
  dir: string;
  /** This version's install: ~/.botflow/codex/v-<versions>. */
  installDir: string;
  bridgePath: string;
  /** Next to the install, so it resolves @modelcontextprotocol/sdk there. */
  mcpScriptPath: string;
  /** Absolute path to the codex binary (local node_modules/.bin). */
  binPath: string;
  /** CODEX_HOME: conversations, no credentials. */
  codexHome: string;
  scriptsVersionMarker: string;
}

const pathsCache = new Map<string, CodexSandboxPaths>();

export async function resolveCodexPaths(projectId: string): Promise<CodexSandboxPaths> {
  const cached = pathsCache.get(projectId);
  if (cached) return cached;
  const { home } = await resolveSandboxPaths(projectId);
  const dir = `${home}/.botflow/codex`;
  const installDir = `${dir}/v-${CODEX_VERSION}-mcp${MCP_SDK_VERSION}`;
  const paths: CodexSandboxPaths = {
    home,
    dir,
    installDir,
    bridgePath: `${dir}/codex-bridge.mjs`,
    mcpScriptPath: `${installDir}/botflow-mcp.mjs`,
    binPath: `${installDir}/node_modules/.bin/codex`,
    codexHome: `${dir}/home`,
    scriptsVersionMarker: `${installDir}/.codex-scripts.version`,
  };
  pathsCache.set(projectId, paths);
  return paths;
}

// Pinned: the app-server protocol is marked experimental and changes between
// releases (the bridge is written against these method and event names).
// The env override validates a newer release without a deploy; the install
// marker is keyed on the versions, so a bump reinstalls on the next turn.
export const CODEX_VERSION = process.env.BOTFLOW_CODEX_VERSION || "0.172.0";
const MCP_SDK_VERSION = process.env.BOTFLOW_MCP_SDK_VERSION || "1.29.0";

/** Install the Codex CLI + the MCP SDK into ~/.botflow/codex. Idempotent. */
export async function ensureCodexInstalled(
  projectId: string,
  opts?: { onInstalling?: () => void | Promise<void> },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const sandbox = await getOrCreatePersistentSandbox(projectId);
  const paths = await resolveCodexPaths(projectId);
  const ready = `test -f ${paths.installDir}/.installed && test -x ${paths.binPath}`;
  const check = await sandbox.runCommand({ cmd: "sh", args: ["-c", `${ready} && echo OK || echo MISSING`] });
  if ((await check.stdout()).trim() === "OK") return { ok: true };
  await opts?.onInstalling?.();

  const install = await sandbox.runCommand({ cmd: "sh", args: ["-c", buildCodexInstallScript(paths)] });
  if (install.exitCode !== 0) {
    const stderr = (await install.stderr()).slice(-2000);
    return { ok: false, error: `Failed to install Codex in the sandbox (exit ${install.exitCode}). ${stderr}` };
  }
  // @openai/codex ships its native binary per platform as an optional
  // dependency: check it really resolved before declaring success.
  const version = await sandbox.runCommand({ cmd: "sh", args: ["-c", `${paths.binPath} --version 2>&1 || true`] });
  const reported = (await version.stdout()).trim();
  if (!reported.includes(CODEX_VERSION)) {
    return { ok: false, error: `The Codex binary did not resolve after install (--version said: ${reported.slice(0, 300) || "<empty>"}).` };
  }
  return { ok: true };
}

/**
 * The install, as one shell script. Built in a directory of its own, then
 * renamed into place: a concurrent install that finishes first wins and ours
 * is thrown away, and nothing is ever deleted from an install in use.
 */
export function buildCodexInstallScript(paths: Pick<CodexSandboxPaths, "dir" | "installDir" | "binPath" | "codexHome">): string {
  const ready = `test -f ${paths.installDir}/.installed && test -x ${paths.binPath}`;
  return [
    "set -e",
    `mkdir -p ${paths.dir} ${paths.codexHome}`,
    `if ${ready}; then exit 0; fi`,
    `tmp=${paths.dir}/.install-$$`,
    // A failed install leaves nothing behind (the package is large).
    `trap 'rm -rf "$tmp"' EXIT`,
    `rm -rf "$tmp" && mkdir -p "$tmp" && cd "$tmp"`,
    `printf '%s\\n' '{"name":"botflow-codex","version":"1.0.0","private":true,"type":"module"}' > package.json`,
    `npm install --no-audit --no-fund --silent @openai/codex@${CODEX_VERSION} @modelcontextprotocol/sdk@${MCP_SDK_VERSION}`,
    `touch .installed`,
    `cd ${paths.dir}`,
    // GNU mv -T renames only if the target doesn't exist yet; the
    // fallback covers other mv's.
    `{ mv -T "$tmp" ${paths.installDir} 2>/dev/null || { [ -e ${paths.installDir} ] || mv "$tmp" ${paths.installDir}; }; }`,
    `rm -rf "$tmp"`,
  ].join(" && ");
}

/** Write the bridge + MCP server scripts. Idempotent (one version marker). */
export async function writeCodexScripts(projectId: string): Promise<void> {
  const sandbox = await getOrCreatePersistentSandbox(projectId);
  const paths = await resolveCodexPaths(projectId);
  const check = await sandbox.runCommand({
    cmd: "sh",
    args: ["-c", `test -f ${paths.bridgePath} && test -f ${paths.mcpScriptPath} && cat ${paths.scriptsVersionMarker} 2>/dev/null || true`],
  });
  if ((await check.stdout()).trim() === CODEX_SCRIPTS_VERSION) return;
  await sandbox.runCommand({ cmd: "sh", args: ["-c", `mkdir -p ${paths.dir} ${paths.installDir} ${paths.codexHome}`] });
  await sandbox.writeFiles([
    { path: paths.bridgePath, content: Buffer.from(CODEX_BRIDGE_SOURCE, "utf-8") },
    { path: paths.mcpScriptPath, content: Buffer.from(OPENCODE_MCP_SCRIPT_SOURCE, "utf-8") },
    { path: paths.scriptsVersionMarker, content: Buffer.from(CODEX_SCRIPTS_VERSION, "utf-8") },
  ]);
}
