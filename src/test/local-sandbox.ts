/**
 * A stand-in for a project sandbox that runs commands on this machine,
 * inside a temp directory. Tests use it to run the real sandbox scripts
 * (checkpoints, steering) against real files and processes.
 *
 * Sandbox paths are remapped: `/vercel/sandbox` is the temp workspace and
 * `/tmp/botflow-cc` the temp run directory.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export interface LocalSandbox {
  root: string;
  workspace: string;
  runDir: string;
  checkpointDir: string;
  /** Sandbox path → local path. */
  local: (sandboxPath: string) => string;
  sandbox: {
    runCommand: (opts: { cmd: string; args?: string[]; cwd?: string }) => Promise<{
      exitCode: number;
      stdout: () => Promise<string>;
      stderr: () => Promise<string>;
    }>;
    writeFiles: (files: Array<{ path: string; content: Buffer }>) => Promise<void>;
  };
  cleanup: () => void;
}

export function createLocalSandbox(): LocalSandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-sandbox-'));
  const workspace = path.join(root, 'workspace');
  const runDir = path.join(root, 'run');
  const checkpointDir = path.join(root, 'checkpoints.git');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });

  const remap = (text: string) => text.split('/tmp/botflow-cc').join(runDir).split('/vercel/sandbox').join(workspace);
  const env = { ...process.env, HOME: root, BOTFLOW_WORKSPACE: workspace, BOTFLOW_CHECKPOINT_DIR: checkpointDir };

  return {
    root,
    workspace,
    runDir,
    checkpointDir,
    local: remap,
    sandbox: {
      async runCommand({ cmd, args = [], cwd }) {
        try {
          const { stdout, stderr } = await promisify(execFile)(cmd === 'node' ? process.execPath : cmd, args.map(remap), {
            cwd: cwd ? remap(cwd) : workspace,
            env,
            encoding: 'utf8',
          });
          return { exitCode: 0, stdout: async () => stdout, stderr: async () => stderr };
        } catch (e) {
          const err = e as { code?: number; stdout?: string; stderr?: string };
          return { exitCode: typeof err.code === 'number' ? err.code : 1, stdout: async () => err.stdout ?? '', stderr: async () => err.stderr ?? '' };
        }
      },
      async writeFiles(files) {
        for (const file of files) {
          const target = remap(file.path);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, file.content);
        }
      },
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
