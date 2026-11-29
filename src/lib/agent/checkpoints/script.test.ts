/**
 * Runs the generated checkpoint script for real against a temp workspace:
 * snapshot before and after a "turn", list what changed, rewind, redo.
 */
import { test, describe, afterAll } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CHECKPOINT_CLI_SOURCE, CHECKPOINT_LIB_SOURCE } from "./script";

const root = mkdtempSync(path.join(tmpdir(), "botflow-ckpt-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const workspace = path.join(root, "workspace");
const gitDir = path.join(root, "checkpoints.git");
mkdirSync(workspace, { recursive: true });

const cli = path.join(root, "checkpoint.mjs");
writeFileSync(cli, CHECKPOINT_CLI_SOURCE);

// What a bridge does: snapshot under a name, and diff two snapshots.
const harness = path.join(root, "harness.mjs");
writeFileSync(
  harness,
  `${CHECKPOINT_LIB_SOURCE}
const [command, a, b] = process.argv.slice(2);
if (command === "snapshot") process.stdout.write(JSON.stringify({ commit: ckptSnapshot(a) }));
if (command === "diff") process.stdout.write(JSON.stringify(ckptChangedFiles(ckptResolve(a), ckptResolve(b))));
if (command === "prune") { ckptPrune(); process.stdout.write("{}"); }
`,
);

const env = { ...process.env, BOTFLOW_WORKSPACE: workspace, BOTFLOW_CHECKPOINT_DIR: gitDir };
function run(file: string, ...args: string[]) {
  return JSON.parse(execFileSync(process.execPath, [file, ...args], { env, encoding: "utf8" }));
}
function write(rel: string, content: string) {
  const file = path.join(workspace, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}
function read(rel: string) {
  return readFileSync(path.join(workspace, rel), "utf8");
}

const UNDO = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("workspace checkpoints", () => {
  test("both forms of the script are valid ESM", () => {
    execFileSync(process.execPath, ["--check", cli]);
    execFileSync(process.execPath, ["--check", harness]);
  });

  test("a turn's changed files come from its before and after snapshots", () => {
    write("src/app.ts", "one\ntwo\nthree\n");
    write("src/old.ts", "going away\n");
    write(".gitignore", "secret.env\n");
    write("secret.env", "TOKEN=1\n");
    write("node_modules/pkg/index.js", "module.exports = 1;\n");
    assert.ok(run(harness, "snapshot", "turn/turn0001/pre").commit);

    // The "turn": edit one file, add one, delete one, touch ignored files.
    write("src/app.ts", "one\nTWO\nthree\nfour\n");
    write("src/new.ts", "hello\nworld\n");
    rmSync(path.join(workspace, "src/old.ts"));
    write("secret.env", "TOKEN=2\n");
    write("node_modules/pkg/index.js", "module.exports = 2;\n");
    assert.ok(run(harness, "snapshot", "turn/turn0001/post").commit);

    const diff = run(harness, "diff", "turn/turn0001/pre", "turn/turn0001/post");
    const byPath = Object.fromEntries(diff.files.map((f: { path: string }) => [f.path, f]));
    assert.deepEqual(Object.keys(byPath).sort(), ["src/app.ts", "src/new.ts", "src/old.ts"]);
    assert.deepEqual(byPath["src/app.ts"], { path: "src/app.ts", status: "modified", additions: 2, deletions: 1 });
    assert.deepEqual(byPath["src/new.ts"], { path: "src/new.ts", status: "added", additions: 2, deletions: 0 });
    assert.deepEqual(byPath["src/old.ts"], { path: "src/old.ts", status: "deleted", additions: 0, deletions: 1 });
  });

  test("the user's own repository is left alone", () => {
    // A project with its own .git: checkpoints must not write into it.
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    const before = execFileSync("git", ["status", "--porcelain"], { cwd: workspace, encoding: "utf8" });
    assert.ok(run(harness, "snapshot", "turn/turn0002/pre").commit);
    const after = execFileSync("git", ["status", "--porcelain"], { cwd: workspace, encoding: "utf8" });
    assert.equal(after, before);
    assert.equal(existsSync(path.join(workspace, ".git", "refs", "botflow")), false);
  });

  test("rewind restores the files from before the turn, and redo brings the turn back", () => {
    assert.deepEqual(run(cli, "has", "turn0001"), { ok: true, exists: true });
    assert.deepEqual(run(cli, "has", "nosuchturn"), { ok: true, exists: false });

    const rewound = run(cli, "rewind", "turn0001", UNDO);
    assert.equal(rewound.ok, true);
    assert.equal(read("src/app.ts"), "one\ntwo\nthree\n");
    assert.equal(read("src/old.ts"), "going away\n");
    assert.equal(existsSync(path.join(workspace, "src/new.ts")), false);
    // Ignored files are not part of a checkpoint: they keep their current content.
    assert.equal(read("secret.env"), "TOKEN=2\n");
    assert.equal(read("node_modules/pkg/index.js"), "module.exports = 2;\n");

    const redone = run(cli, "redo", UNDO);
    assert.equal(redone.ok, true);
    assert.equal(read("src/app.ts"), "one\nTWO\nthree\nfour\n");
    assert.equal(read("src/new.ts"), "hello\nworld\n");
    assert.equal(existsSync(path.join(workspace, "src/old.ts")), false);
  });

  test("a turn with no checkpoint cannot be rewound, and bad ids are refused", () => {
    assert.deepEqual(run(cli, "rewind", "missing1", UNDO), { ok: false, error: "no_checkpoint" });
    assert.deepEqual(run(cli, "rewind", "../etc", UNDO), { ok: false, error: "bad_arguments" });
    assert.deepEqual(run(cli, "redo", "not-a-uuid"), { ok: false, error: "bad_arguments" });
  });

  test("pruning keeps recent checkpoints", () => {
    run(harness, "prune");
    assert.deepEqual(run(cli, "has", "turn0001"), { ok: true, exists: true });
  });
});
