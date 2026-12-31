import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMultiRepoTask, createTask } from "../src/lib/tasks.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

function initRepo(parent: string, name: string): string {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  const root = realpathSync(path);
  git(root, ["init", "-q", "-b", "main"]);
  writeFileSync(join(root, "f.js"), "x\n");
  git(root, ["add", "."]);
  git(root, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"]);
  return root;
}

/** Commit a change in `repo` and push it to `branch` on its origin. */
function commitAndPush(repo: string, name: string, message: string, branch = "main"): string {
  writeFileSync(join(repo, name), `${message}\n`);
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message]);
  git(repo, ["push", "-q", "origin", `HEAD:${branch}`]);
  return git(repo, ["rev-parse", "HEAD"]);
}

/** Bare origin (main) + a `core` clone whose local main tracks origin/main. */
function originWithClone(parent: string): { origin: string; core: string } {
  const seed = initRepo(parent, "seed");
  const origin = join(parent, "origin.git");
  git(parent, ["clone", "-q", "--bare", seed, origin]);
  git(origin, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  const core = join(parent, "core");
  git(parent, ["clone", "-q", origin, core]);
  return { origin, core: realpathSync(core) };
}

test("createTask: fetches first; a stale local default base resolves to origin/main", async () => {
  const parent = mkdtempSync(join(tmpdir(), "fetch-default-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "fetch-default-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const { origin, core } = originWithClone(parent);

  // A teammate advances origin/main after core was cloned.
  const teammate = join(parent, "teammate");
  git(parent, ["clone", "-q", origin, teammate]);
  const latest = commitAndPush(teammate, "a.txt", "advance main");
  const staleLocal = git(core, ["rev-parse", "main"]);
  assert.notEqual(staleLocal, latest, "core's local main is stale before creation");

  const task = await createTask(core, "fetch-default-1");
  assert.equal(task.base, "origin/main", "fresh remote ref becomes the recorded base");
  assert.equal(git(task.worktree, ["rev-parse", "HEAD"]), latest, "worktree starts at the remote tip");
  // Refreshing remote-tracking refs never moves the user's local branch.
  assert.equal(git(core, ["rev-parse", "main"]), staleLocal);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createTask: an explicit --base behind its remote resolves to origin/<ref>", async () => {
  const parent = mkdtempSync(join(tmpdir(), "fetch-stack-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "fetch-stack-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const { origin, core } = originWithClone(parent);
  const teammate = join(parent, "teammate");
  git(parent, ["clone", "-q", origin, teammate]);

  // The stacked branch exists on origin; core gets a local tracking branch.
  git(teammate, ["checkout", "-q", "-b", "fader/stack"]);
  commitAndPush(teammate, "stack-1.txt", "stack one", "fader/stack");
  git(core, ["fetch", "-q", "origin"]);
  git(core, ["branch", "fader/stack", "origin/fader/stack"]);
  git(core, ["branch", "--set-upstream-to=origin/fader/stack", "fader/stack"]);
  const staleStack = git(core, ["rev-parse", "fader/stack"]);

  // Teammate advances origin/fader/stack; core has not fetched since.
  const latest = commitAndPush(teammate, "stack-2.txt", "stack two", "fader/stack");

  const task = await createTask(core, "fetch-stack-1", "fader/stack");
  assert.equal(task.base, "origin/fader/stack");
  assert.equal(git(task.worktree, ["rev-parse", "HEAD"]), latest);
  assert.notEqual(latest, staleStack);
  assert.equal(git(core, ["rev-parse", "fader/stack"]), staleStack, "local branch is not moved");

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createTask: unpushed local commits still win over a behind remote", async () => {
  const parent = mkdtempSync(join(tmpdir(), "fetch-ahead-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "fetch-ahead-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const { origin, core } = originWithClone(parent);

  // core's main gains a local commit that origin does not have.
  writeFileSync(join(core, "local.txt"), "local\n");
  git(core, ["add", "."]);
  git(core, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "local work"]);
  const localTip = git(core, ["rev-parse", "main"]);
  assert.equal(git(origin, ["rev-parse", "main"]), git(core, ["rev-parse", "origin/main"]));

  const task = await createTask(core, "fetch-ahead-1");
  assert.equal(task.base, "main");
  assert.equal(git(task.worktree, ["rev-parse", "HEAD"]), localTip);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createTask: a failed fetch warns and falls back to local refs", async () => {
  const parent = mkdtempSync(join(tmpdir(), "fetch-fail-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "fetch-fail-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const { core } = originWithClone(parent);
  git(core, ["remote", "set-url", "origin", join(parent, "missing-origin.git")]);

  const errors: string[] = [];
  const origError = console.error;
  console.error = (msg) => errors.push(String(msg));
  try {
    const task = await createTask(core, "fetch-fail-1");
    assert.equal(task.base, "main");
    assert.equal(git(task.worktree, ["rev-parse", "HEAD"]), git(core, ["rev-parse", "main"]));
  } finally {
    console.error = origError;
  }
  assert.ok(errors.some((e) => /\[fetch\] WARNING: origin fetch failed/.test(e)), errors.join("\n"));

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createMultiRepoTask: every repo is fetched and gets its own fresh base", async () => {
  const parent = mkdtempSync(join(tmpdir(), "fetch-multi-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "fetch-multi-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;

  const origins: string[] = [];
  const cores: string[] = [];
  const latest: string[] = [];
  for (const name of ["core", "web-app"]) {
    const seed = initRepo(parent, `${name}-seed`);
    const origin = join(parent, `${name}-origin.git`);
    git(parent, ["clone", "-q", "--bare", seed, origin]);
    git(origin, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    const clone = join(parent, name);
    git(parent, ["clone", "-q", origin, clone]);
    origins.push(origin);
    cores.push(realpathSync(clone));

    const teammate = join(parent, `${name}-teammate`);
    git(parent, ["clone", "-q", origin, teammate]);
    latest.push(commitAndPush(teammate, "change.txt", `${name} advance`));
  }

  const task = await createMultiRepoTask(cores, "fetch-multi-1");
  assert.equal(task.repos!.length, 2);
  for (let i = 0; i < 2; i++) {
    assert.equal(task.repos![i]!.base, "origin/main", `${task.repos![i]!.repoRoot} base`);
    assert.equal(git(task.repos![i]!.worktree, ["rev-parse", "HEAD"]), latest[i], `${task.repos![i]!.repoRoot} HEAD`);
  }
  assert.equal(task.base, "origin/main");

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});
