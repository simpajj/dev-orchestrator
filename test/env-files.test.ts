import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyEnvFiles, untrackedEnvFiles } from "../src/lib/env-files.ts";
import { createTask } from "../src/lib/tasks.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("/usr/bin/git", args, { cwd, encoding: "utf8" });
}

test("untrackedEnvFiles: finds .env*, ignores tracked and non-env files", () => {
  const root = mkdtempSync(join(tmpdir(), "env-"));
  writeFileSync(join(root, ".env"), "SECRET=1\n");
  writeFileSync(join(root, ".env.local"), "SECRET_LOCAL=1\n");
  writeFileSync(join(root, ".env.example"), "TEMPLATE=1\n");
  writeFileSync(join(root, ".envrc"), "not an env file? starts with .env\n"); // .envrc — matches prefix; fine
  writeFileSync(join(root, ".notenv"), "nope\n");
  const found = untrackedEnvFiles(root);
  assert.ok(found.includes(".env"));
  assert.ok(found.includes(".env.local"));
  assert.ok(!found.includes(".notenv"));
  rmSync(root, { recursive: true, force: true });
});

test("copyEnvFiles: copies + excludes from staging (git add -A cannot commit secrets)", async () => {
  const root = mkdtempSync(join(tmpdir(), "env-copy-"));
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "f.js"), "code\n");
  writeFileSync(join(root, ".env"), "SECRET=1\n");
  writeFileSync(join(root, ".env.local"), "LOCAL=1\n");
  git(root, ["init", "-q", "-b", "main"]);
  // Track only f.js — .env* stays untracked (like a real repo).
  git(root, ["add", "f.js"]);
  git(root, ["commit", "-q", "-m", "i"]);

  const wt = join(root, "wt-x");
  git(root, ["worktree", "add", "-q", "-b", "dev/x", wt, "main"]);
  const copied = await copyEnvFiles(root, wt);
  assert.deepEqual(copied.sort(), [".env", ".env.local"].sort());

  // Files present in the worktree…
  assert.ok(existsSync(join(wt, ".env")));
  // …but NOT staged by git add -A…
  execFileSync("git", ["add", "-A"], { cwd: wt });
  const staged = git(wt, ["status", "--porcelain"]);
  assert.equal(staged.trim(), "", "env files must never be staged");
  // …and not tracked.
  assert.equal(git(wt, ["ls-files"]).includes(".env"), false);

  // Refresh semantics: a second run re-copies (picks up main-repo edits)
  // but the exclude stays single — no duplicate markers.
  const again = await copyEnvFiles(root, wt);
  assert.deepEqual(again.sort(), [".env", ".env.local"].sort());
  const exclude = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
  const exclContent = execFileSync("cat", [join(exclude, "info", "exclude")], { encoding: "utf8" });
  assert.equal(exclContent.split("dev-orchestrator").length - 1, 2, "one marker per file, no duplicates");
  rmSync(wt, { recursive: true, force: true });
  git(root, ["worktree", "prune"]);
  rmSync(root, { recursive: true, force: true });
});

test("copyEnvFiles: skips TRACKED env files (worktree has them via git)", async () => {
  const root = mkdtempSync(join(tmpdir(), "env-tracked-"));
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, ".env.example"), "TEMPLATE=1\n");
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["add", ".env.example"]);
  git(root, ["commit", "-q", "-m", "i"]);
  const wt = join(root, "wt");
  git(root, ["worktree", "add", "-q", "-b", "dev/x", wt, "main"]);
  const copied = await copyEnvFiles(root, wt);
  assert.deepEqual(copied, [], "tracked env files come via git — no copy, no exclude");
  rmSync(root, { recursive: true, force: true });
});

test("dev new propagates env files into the created worktree", async () => {
  const root = mkdtempSync(join(tmpdir(), "env-new-"));
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "f.js"), "code\n");
  writeFileSync(join(root, ".env"), "SECRET=1\n");
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["add", "f.js"]);
  git(root, ["commit", "-q", "-m", "i"]);

  // Isolate state: task records must not leak into the user's real state
  // (learned: unisolated runs left orphan records + worktrees behind).
  process.env.DEV_STATE_ROOT = mkdtempSync(join(tmpdir(), "env-state-"));
  process.chdir(root);
  const task = await createTask(root, "env-e2e");
  assert.ok(existsSync(join(task.worktree, ".env")));
  assert.match(readEnv(join(task.worktree, ".env"), "utf8"), /SECRET=1/);
  // excluded from staging:
  execFileSync("git", ["add", "-A"], { cwd: task.worktree });
  assert.equal(git(task.worktree, ["status", "--porcelain"]).trim(), "");

  // cleanup
  git(root, ["worktree", "remove", "--force", task.worktree]);
  git(root, ["branch", "-D", task.branch]);
  rmSync(root, { recursive: true, force: true });
  rmSync(join(root, "..", "env-new-.worktrees"), { recursive: true, force: true });
});

import { readFileSync as readEnv } from "node:fs";
