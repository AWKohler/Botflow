/**
 * Sandbox setup for the Codex agent (OpenAI's Codex CLI, driven through its
 * `app-server` protocol). Same pattern as the OpenCode setup
 * (src/lib/agent/opencode/setup.ts): idempotent helpers run on every turn,
 * fast no-ops once their work is done.
 *
 *  - Everything installs LOCALLY under ~/.botflow/codex/ (no sudo, nothing
 *    on PATH; the bridge runs the binary by absolute path).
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
  bridgePath: string;
  mcpScriptPath: string;
  /** Absolute path to the codex binary (local node_modules/.bin). */
  binPath: string;
  /** CODEX_HOME: conversations, no credentials. */
  codexHome: string;
  installMarker: string;
  scriptsVersionMarker: string;
}

const pathsCache = new Map<string, CodexSandboxPaths>();

export async function resolveCodexPaths(projectId: string): Promise<CodexSandboxPaths> {
  const cached = pathsCache.get(projectId);
  if (cached) return cached;
  const { home } = await resolveSandboxPaths(projectId);
  const dir = `${home}/.botflow/codex`;
  const paths: CodexSandboxPaths = {
    home,
    dir,
    bridgePath: `${dir}/codex-bridge.mjs`,
    mcpScriptPath: `${dir}/botflow-mcp.mjs`,
    binPath: `${dir}/node_modules/.bin/codex`,
    codexHome: `${dir}/home`,
    installMarker: `${dir}/.codex-installed`,
    scriptsVersionMarker: `${dir}/.codex-scripts.version`,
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

function installMarkerToken(): string {
  return `codex=${CODEX_VERSION};mcp=${MCP_SDK_VERSION}`;
}

/** Install the Codex CLI + the MCP SDK into ~/.botflow/codex. Idempotent. */
export async function ensureCodexInstalled(
  projectId: string,
  opts?: { onInstalling?: () => void | Promise<void> },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const sandbox = await getOrCreatePersistentSandbox(projectId);
  const paths = await resolveCodexPaths(projectId);
  const expected = installMarkerToken();
  const check = await sandbox.runCommand({
    cmd: "sh",
    args: [
      "-c",
      `test -f ${paths.installMarker} && [ "$(cat ${paths.installMarker})" = "${expected}" ] && test -x ${paths.binPath} && test -d ${paths.dir}/node_modules/@modelcontextprotocol/sdk && echo OK || echo MISSING`,
    ],
  });
  if ((await check.stdout()).trim() === "OK") return { ok: true };
  await opts?.onInstalling?.();

  // Clean install so the pinned versions are what lands (npm doesn't
  // downgrade an existing tree).
  const install = await sandbox.runCommand({
    cmd: "sh",
    args: [
      "-c",
      [
        "set -e",
        `mkdir -p ${paths.dir} ${paths.codexHome}`,
        `cd ${paths.dir}`,
        `rm -rf node_modules package-lock.json`,
        `printf '%s\\n' '{"name":"botflow-codex","version":"1.0.0","private":true,"type":"module"}' > package.json`,
        `npm install --no-audit --no-fund --silent @openai/codex@${CODEX_VERSION} @modelcontextprotocol/sdk@${MCP_SDK_VERSION}`,
      ].join(" && "),
    ],
  });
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
  await sandbox.runCommand({ cmd: "sh", args: ["-c", `printf '%s' '${expected}' > ${paths.installMarker}`] });
  return { ok: true };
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
  await sandbox.runCommand({ cmd: "sh", args: ["-c", `mkdir -p ${paths.dir} ${paths.codexHome}`] });
  await sandbox.writeFiles([
    { path: paths.bridgePath, content: Buffer.from(CODEX_BRIDGE_SOURCE, "utf-8") },
    { path: paths.mcpScriptPath, content: Buffer.from(OPENCODE_MCP_SCRIPT_SOURCE, "utf-8") },
    { path: paths.scriptsVersionMarker, content: Buffer.from(CODEX_SCRIPTS_VERSION, "utf-8") },
  ]);
}
