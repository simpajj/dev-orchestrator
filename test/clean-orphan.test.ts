import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/lib/tasks.ts";
import { findTaskAnywhere } from "../src/lib/state.ts";
import { cmdClean } from "../src/commands/clean.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("cmdClean: task whose repoRoot (a worktree) was deleted out from under it", async () => {
  const parent = mkdtempSync(join(tmpdir(), "clean-orphan-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "clean-orphan-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const corePath = join(parent, "core");
  mkdirSync(corePath, { recursive: true });
  const core = realpathSync(corePath);
  git(core, ["init", "-q", "-b", "main"]);
  execFileSync("touch", [join(core, "f.js")]);
  git(core, ["add", "."]);
  git(core, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"]);

  // A parent task worktree (as `fader new` would create inside core), then a
  // child task created from inside it — the child's recorded repoRoot is the
  // parent worktree.
  const wtA = join(parent, "core.worktrees", "parent-task");
  git(core, ["worktree", "add", "-q", "-b", "fader/parent-task", wtA, "main"]);
  const child = await createTask(wtA, "child-task");
  assert.equal(child.worktree, join(parent, "core.worktrees", "parent-task.worktrees", "child-task"));

  // Delete the parent worktree and the child worktree out from under git.
  rmSync(join(parent, "core.worktrees"), { recursive: true, force: true });
  assert.ok(git(core, ["branch", "--list", "fader/child-task"]), "child branch still registered in core");

  // clean used to die here with `spawn git ENOENT` (git spawned with a
  // nonexistent cwd = the deleted repoRoot).
  const prevCwd = process.cwd();
  process.chdir(core);
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (m) => logs.push(String(m));
  try {
    await cmdClean({ slug: "child-task", yes: true, force: true });
  } finally {
    console.log = origLog;
    process.chdir(prevCwd);
  }
  assert.ok(logs.some((l) => /Task child-task removed/.test(l)), logs.join("\n"));
  assert.equal(git(core, ["branch", "--list", "fader/child-task"]), "", "branch deleted via fallback repo");
  assert.equal(findTaskAnywhere("child-task"), undefined, "record removed");
  assert.ok(git(core, ["branch", "--list", "fader/parent-task"]), "unrelated branch untouched");

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
  assert.ok(!existsSync(join(parent, "core.worktrees")));
});
