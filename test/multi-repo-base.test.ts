import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  baseForRepo,
  createMultiRepoTask,
  createTask,
  parseBaseEntries,
} from "../src/lib/tasks.ts";
import { cmdNew } from "../src/commands/new.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Two sibling repos named core and web-app under a tmp parent. Returns the
 *  real path (macOS tmpdir() is under /var, a symlink to /private/var — git
 *  resolves it, and state keys must match what repoRootFrom() resolves). */
function initRepo(parent: string, name: string): string {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  const root = realpathSync(path);
  git(root, ["init", "-q", "-b", "main"]);
  execFileSync("touch", [join(root, "f.js")]);
  git(root, ["add", "."]);
  git(root, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"]);
  return root;
}

/** Freshly `git init`-ed repo: unborn HEAD, no commits, no refs. */
function initEmptyRepo(parent: string, name: string): string {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  const root = realpathSync(path);
  git(root, ["init", "-q", "-b", "main"]);
  return root;
}

test("parseBaseEntries: bare, scoped, mixed, and malformed input", () => {
  assert.deepEqual(parseBaseEntries(undefined), { scoped: new Map() });

  const bare = parseBaseEntries("fader/x");
  assert.equal(bare.bare, "fader/x");
  assert.equal(bare.scoped.size, 0);

  const scoped = parseBaseEntries("core:fader/stack");
  assert.equal(scoped.bare, undefined);
  assert.equal(scoped.scoped.get("core"), "fader/stack");

  const mixed = parseBaseEntries("core:fader/x,web-app:fader/y");
  assert.deepEqual([...mixed.scoped.entries()].sort(), [["core", "fader/x"], ["web-app", "fader/y"]]);

  const both = parseBaseEntries("fader/base,core:fader/x");
  assert.equal(both.bare, "fader/base");
  assert.equal(both.scoped.get("core"), "fader/x");

  assert.throws(() => parseBaseEntries("fader/a,fader/b"), /multiple unscoped/);
  assert.throws(() => parseBaseEntries("core:fader/a,core:fader/b"), /duplicate/);
  assert.throws(() => parseBaseEntries("core:"), /empty ref/);
  assert.throws(() => parseBaseEntries(":fader/a"), /empty repo name/);
});

test("baseForRepo: scoped beats bare, unmatched repo gets the bare ref", () => {
  const parsed = parseBaseEntries("fader/base,core:fader/x");
  assert.equal(baseForRepo("/tmp/x/core", parsed), "fader/x");
  assert.equal(baseForRepo("/tmp/x/web-app", parsed), "fader/base");
});

test("createMultiRepoTask: scoped base applies per repo, others default", async () => {
  const parent = mkdtempSync(join(tmpdir(), "mr-base-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "mr-base-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const web = initRepo(parent, "web-app");
  git(core, ["branch", "fader/stack", "main"]);

  const task = await createMultiRepoTask([core, web], "mr-base-1", "core:fader/stack");
  assert.equal(task.repos!.length, 2);
  // core sits on fader/stack; web-app keeps its own default merge target.
  assert.equal(git(task.repos![0]!.worktree, ["rev-parse", "HEAD"]), git(core, ["rev-parse", "fader/stack"]));
  assert.equal(git(task.repos![1]!.worktree, ["rev-parse", "HEAD"]), git(web, ["rev-parse", "main"]));

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createMultiRepoTask: invalid base fails ATOMICALLY (core-only stacked branch)", async () => {
  const parent = mkdtempSync(join(tmpdir(), "mr-miss-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "mr-miss-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const web = initRepo(parent, "web-app");
  git(core, ["branch", "fader/stack", "main"]); // exists ONLY in core

  await assert.rejects(
    () => createMultiRepoTask([core, web], "mr-miss-1", "fader/stack"),
    (err: Error) =>
      /--base validation failed/.test(err.message) && /web-app: fader\/stack does not exist/.test(err.message),
  );
  // Nothing was created — no worktrees, no branches, no task record.
  assert.equal(existsSync(join(parent, "core.worktrees", "mr-miss-1")), false);
  assert.equal(existsSync(join(parent, "web-app.worktrees", "mr-miss-1")), false);
  assert.equal(git(core, ["branch", "--list", "fader/mr-miss-1"]).trim(), "");

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createMultiRepoTask: unknown --base scope fails before creation", async () => {
  const parent = mkdtempSync(join(tmpdir(), "mr-scope-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "mr-scope-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const web = initRepo(parent, "web-app");

  await assert.rejects(
    () => createMultiRepoTask([core, web], "mr-scope-1", "nosuch:fader/x"),
    /matches no repo \(repos: core, web-app\)/,
  );
  assert.equal(existsSync(join(parent, "core.worktrees", "mr-scope-1")), false);
  assert.equal(existsSync(join(parent, "web-app.worktrees", "mr-scope-1")), false);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createTask: missing base ref fails with a clear error before any mutation", async () => {
  const parent = mkdtempSync(join(tmpdir(), "sr-base-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "sr-base-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");

  await assert.rejects(
    () => createTask(core, "sr-base-1", "fader/nope"),
    /base ref does not exist \(local or remote\): fader\/nope/,
  );
  assert.equal(existsSync(join(parent, "core.worktrees", "sr-base-1")), false);

  // Success path: an existing base is honored.
  git(core, ["branch", "fader/stack", "main"]);
  const task = await createTask(core, "sr-base-2", "fader/stack");
  assert.equal(git(task.worktree, ["rev-parse", "HEAD"]), git(core, ["rev-parse", "fader/stack"]));

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createTask: adopts an orphan branch — checks out a worktree, records the fork point", async () => {
  const parent = mkdtempSync(join(tmpdir(), "adopt-br-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "adopt-br-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");

  // Branch created outside fader — one commit ahead of main.
  git(core, ["branch", "fader/adopted", "main"]);
  const wt = join(parent, "core.worktrees", "adopted");
  git(core, ["worktree", "add", "-q", wt, "fader/adopted"]);
  writeFileSync(join(wt, "w.txt"), "wip\n");
  git(wt, ["add", "w.txt"]);
  git(wt, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "wip"]);
  rmSync(wt, { recursive: true, force: true });
  git(core, ["worktree", "prune"]);

  const task = await createTask(core, "adopted");
  // Checked out the existing branch — HEAD is its tip, not a fresh commit.
  assert.equal(git(task.worktree, ["rev-parse", "HEAD"]), git(core, ["rev-parse", "fader/adopted"]));
  // Recorded base is the fork point (parent of the branch's own commit).
  assert.equal(task.base, git(core, ["rev-parse", "fader/adopted~1"]));

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createTask: adopts branch + existing worktree at the standard path as-is", async () => {
  const parent = mkdtempSync(join(tmpdir(), "adopt-wt-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "adopt-wt-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");

  git(core, ["branch", "fader/adopted", "main"]);
  const wt = join(parent, "core.worktrees", "adopted");
  git(core, ["worktree", "add", "-q", wt, "fader/adopted"]);
  writeFileSync(join(wt, "wip.txt"), "uncommitted\n"); // user WIP must survive

  const task = await createTask(core, "adopted");
  assert.equal(realpathSync(task.worktree), realpathSync(wt));
  assert.equal(git(task.worktree, ["rev-parse", "HEAD"]), git(core, ["rev-parse", "fader/adopted"]));
  assert.ok(existsSync(join(wt, "wip.txt")), "uncommitted work untouched");

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createTask: refuses a foreign worktree at the standard path", async () => {
  const parent = mkdtempSync(join(tmpdir(), "adopt-fn-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "adopt-fn-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");

  const wt = join(parent, "core.worktrees", "adopted");
  git(core, ["worktree", "add", "-q", "-b", "other/branch", wt, "main"]);

  await assert.rejects(() => createTask(core, "adopted"), /worktree path already exists/);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createMultiRepoTask: mixed adopt/create — orphan in core, fresh in web-app", async () => {
  const parent = mkdtempSync(join(tmpdir(), "adopt-mr-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "adopt-mr-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const web = initRepo(parent, "web-app");

  // Orphan branch only in core (like a partial previous run).
  git(core, ["branch", "fader/adopt-mixed", "main"]);

  const task = await createMultiRepoTask([core, web], "adopt-mixed");
  assert.equal(task.repos!.length, 2);
  // core: adopted — HEAD is the orphan branch tip.
  assert.equal(git(task.repos![0]!.worktree, ["rev-parse", "HEAD"]), git(core, ["rev-parse", "fader/adopt-mixed"]));
  // web-app: created fresh on its default merge target.
  assert.equal(git(task.repos![1]!.worktree, ["rev-parse", "HEAD"]), git(web, ["rev-parse", "main"]));

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createMultiRepoTask: invalid base still fails atomically when a repo has an orphan branch", async () => {
  const parent = mkdtempSync(join(tmpdir(), "adopt-atomic-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "adopt-atomic-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const web = initRepo(parent, "web-app");
  git(core, ["branch", "fader/adopt-atomic", "main"]); // orphan in core

  // web-app has no such branch — base validation must fail before the core
  // checkout happens (mutations are deferred until all checks pass).
  await assert.rejects(
    () => createMultiRepoTask([core, web], "adopt-atomic", "fader/missing-base"),
    /--base validation failed/,
  );
  assert.equal(existsSync(join(parent, "core.worktrees", "adopt-atomic")), false);
  assert.equal(existsSync(join(parent, "web-app.worktrees", "adopt-atomic")), false);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createMultiRepoTask: empty repo (no commits) gets an orphan worktree", async () => {
  const parent = mkdtempSync(join(tmpdir(), "mr-empty-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "mr-empty-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const fresh = initEmptyRepo(parent, "data-extractors");

  const task = await createMultiRepoTask([core, fresh], "mr-empty-1");
  assert.equal(task.repos!.length, 2);
  // core: created fresh on its default merge target.
  assert.equal(git(task.repos![0]!.worktree, ["rev-parse", "HEAD"]), git(core, ["rev-parse", "main"]));
  // data-extractors: no commits — task branch starts empty (unborn).
  assert.equal(task.repos![1]!.unborn, true);
  assert.match(git(task.repos![1]!.worktree, ["status", "--porcelain", "--branch"]), /^## No commits yet on fader\/mr-empty-1/);
  assert.equal(git(task.repos![1]!.worktree, ["symbolic-ref", "--short", "HEAD"]), "fader/mr-empty-1");
  // First commit in the orphan worktree creates the branch's history.
  const wt = task.repos![1]!.worktree;
  execFileSync("touch", [join(wt, "a.txt")]);
  git(wt, ["add", "."]);
  git(wt, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"]);
  assert.equal(git(wt, ["rev-parse", "--abbrev-ref", "HEAD"]), "fader/mr-empty-1");

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createMultiRepoTask: explicit --base on an empty repo fails atomically", async () => {
  const parent = mkdtempSync(join(tmpdir(), "mr-empty-base-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "mr-empty-base-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const fresh = initEmptyRepo(parent, "data-extractors");

  await assert.rejects(
    () => createMultiRepoTask([core, fresh], "mr-empty-2", "main"),
    /--base main \(data-extractors\): repo has no commits yet/,
  );
  // Nothing was created.
  assert.equal(existsSync(join(parent, "core.worktrees", "mr-empty-2")), false);
  assert.equal(existsSync(join(parent, "data-extractors.worktrees", "mr-empty-2")), false);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createTask: empty repo creates an orphan worktree; explicit --base fails", async () => {
  const parent = mkdtempSync(join(tmpdir(), "sr-empty-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "sr-empty-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const fresh = initEmptyRepo(parent, "fresh");

  const task = await createTask(fresh, "sr-empty-1");
  assert.equal(task.base, "main");
  assert.equal(task.repos![0]!.unborn, true);
  assert.equal(git(task.worktree, ["symbolic-ref", "--short", "HEAD"]), "fader/sr-empty-1");
  assert.match(git(task.worktree, ["status", "--porcelain", "--branch"]), /^## No commits yet on fader\/sr-empty-1/);

  await assert.rejects(
    () => createTask(fresh, "sr-empty-2", "fader/anything"),
    /--base fader\/anything: repo has no commits yet/,
  );

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createTask: base missing locally resolves to origin/<ref> automatically", async () => {
  const parent = mkdtempSync(join(tmpdir(), "remote-base-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "remote-base-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;

  // A remote repo + core with it configured as origin.
  const originRepo = initRepo(parent, "origin-core");
  const core = initRepo(parent, "core");
  git(core, ["remote", "add", "origin", originRepo]);
  git(core, ["fetch", "-q", "origin"]);
  git(core, ["branch", "--set-upstream-to=origin/main", "main"]);

  // The stacked branch exists only on the remote (teammate pushed it).
  git(originRepo, ["branch", "fader/stack", "main"]);
  git(core, ["fetch", "-q", "origin"]);
  assert.equal(git(core, ["branch", "--list", "fader/stack"]), "", "no local fader/stack");

  const task = await createTask(core, "remote-base-1", "fader/stack");
  assert.equal(task.base, "origin/fader/stack");
  assert.equal(git(task.worktree, ["rev-parse", "HEAD"]), git(core, ["rev-parse", "origin/fader/stack"]));

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createTask: base missing everywhere fails with a fetch hint", async () => {
  const parent = mkdtempSync(join(tmpdir(), "no-base-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "no-base-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");

  await assert.rejects(
    () => createTask(core, "no-base-1", "fader/nowhere"),
    /does not exist \(local or remote\)/,
  );

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("cmdNew: an already-registered task is reported, not a branch conflict", async () => {
  const parent = mkdtempSync(join(tmpdir(), "cmdnew-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "cmdnew-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const prevCwd = process.cwd();
  process.chdir(core);

  await createTask(core, "cmdnew-1");
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (msg) => logs.push(String(msg));
  try {
    await cmdNew({ slug: "cmdnew-1" });
  } finally {
    console.log = origLog;
    process.chdir(prevCwd);
  }
  assert.ok(logs.some((l) => /Task cmdnew-1 already exists/.test(l)), logs.join("\n"));

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});
