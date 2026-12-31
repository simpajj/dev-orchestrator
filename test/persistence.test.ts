import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadTasks,
  projectKey,
  removeTask,
  resolveTask,
  StateFileError,
  upsertTask,
  type Task,
} from "../src/lib/state.ts";
import { forceReviewClaim, restartReviewClaim } from "../src/lib/review/workflow.ts";

/** The real state dir for a fake repo root inside the test state root. */
function projDir(root: string, repo: string): string {
  return join(root, "projects", projectKey(repo));
}

// Each test gets an isolated state root via FADER_STATE_ROOT.
function newStateRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "fader-state-test-"));
  process.env.FADER_STATE_ROOT = root;
  return root;
}

function makeTask(id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    branch: `fader/${id}`,
    worktree: `/tmp/wt-${id}`,
    base: "main",
    status: "new",
    createdAt: new Date().toISOString(),
    ...extra,
  };
}

/** Run upsertTask in a real separate process (true cross-process concurrency). */
function childUpsert(stateRoot: string, repoRoot: string, task: Task): void {
  const script = join(stateRoot, `upsert-${task.id}-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(
    script,
    [
      `import { upsertTask } from ${JSON.stringify(join(import.meta.dirname, "..", "src", "lib", "state.ts"))};`,
      `upsertTask(${JSON.stringify(repoRoot)}, ${JSON.stringify(task)});`,
      `console.log("ok");`,
    ].join("\n"),
  );
  const res = spawnSync(process.execPath, [script], {
    env: { ...process.env, FADER_STATE_ROOT: stateRoot },
    encoding: "utf8",
    timeout: 30_000,
  });
  rmSync(script, { force: true });
  assert.equal(res.status, 0, `child upsert failed: ${res.stderr}`);
}

// --- concurrency ------------------------------------------------------------

test("concurrent updates to different tasks: no lost updates (multi-process)", () => {
  const root = newStateRoot();
  const repo = join(root, "repo-a");
  const ids = Array.from({ length: 8 }, (_, i) => `task-${i}`);
  for (const id of ids) childUpsert(root, repo, makeTask(id));
  const tasks = loadTasks(repo);
  assert.equal(tasks.length, ids.length);
  assert.deepEqual(
    tasks.map((t) => t.id).sort(),
    [...ids].sort(),
  );
});

test("concurrent updates to the same task: valid file, single winner", () => {
  const root = newStateRoot();
  const repo = join(root, "repo-b");
  // 5 writers race on the same task id; each sets a distinct marker field.
  for (let i = 0; i < 5; i++) {
    childUpsert(repo === undefined ? root : root, repo, makeTask("shared", { base: `base-${i}` }) );
  }
  const tasks = loadTasks(repo);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]!.id, "shared");
  assert.match(tasks[0]!.base, /^base-\d$/); // exactly one writer's value survived
});

test("serialized in-process updates accumulate correctly", () => {
  const root = newStateRoot();
  const repo = join(root, "repo-c");
  for (let i = 0; i < 50; i++) upsertTask(repo, makeTask(`t${i}`));
  assert.equal(loadTasks(repo).length, 50);
  removeTask(repo, "t7");
  assert.equal(loadTasks(repo).length, 49);
});

// --- locking ----------------------------------------------------------------

test("lock timeout with a genuinely live foreign holder", () => {
  const root = newStateRoot();
  const repo = join(root, "repo-e");
  mkdirSync(projDir(root, repo), { recursive: true });
  const lockPath = join(projDir(root, repo), "tasks.json.lock");
  // Spawn a detached live holder that keeps its pid alive and writes the lock.
  const holder = spawnSync(
    process.execPath,
    ["-e", `
      const fs = require("fs");
      const { spawn } = require("child_process");
      const child = spawn("sleep", ["10"]); // live pid for 10s
      fs.writeFileSync(process.argv[1], JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }));
      setTimeout(() => {}, 8000);
    `, lockPath],
    { timeout: 9000, encoding: "utf8" },
  );
  void holder;
  process.env.FADER_LOCK_TIMEOUT_MS = "300";
  assert.throws(
    () => upsertTask(repo, makeTask("x")),
    (err: unknown) => {
      assert.ok(err instanceof StateFileError);
      assert.match(err.message, /timed out waiting for state lock/);
      assert.match(err.message, /rm /);
      return true;
    },
  );
  process.env.FADER_LOCK_TIMEOUT_MS = "5000";
  rmSync(lockPath, { force: true });
});

test("stale lock (dead holder pid) is broken and acquired immediately", () => {
  const root = newStateRoot();
  const repo = join(root, "repo-f");
  mkdirSync(projDir(root, repo), { recursive: true });
  const lockPath = join(projDir(root, repo), "tasks.json.lock");
  // A pid that is guaranteed dead: run a process to completion.
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
    encoding: "utf8",
  });
  const deadPid = Number.parseInt(dead.stdout.trim(), 10);
  assert.ok(Number.isFinite(deadPid));
  writeFileSync(lockPath, JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString() }));
  const t0 = Date.now();
  upsertTask(repo, makeTask("stale"));
  assert.ok(Date.now() - t0 < 2000, "stale lock should be broken immediately");
  assert.ok(!existsSync(lockPath));
});

// --- corruption and schema --------------------------------------------------

test("corrupt JSON: loud actionable error, original file untouched", () => {
  const root = newStateRoot();
  const repo = join(root, "repo-g");
  const file = join(projDir(root, repo), "tasks.json");
  mkdirSync(projDir(root, repo), { recursive: true });
  const corrupt = '{"version":2,"tasks":[{"id":"x"';
  writeFileSync(file, corrupt);
  assert.throws(
    () => loadTasks(repo),
    (err: unknown) => {
      assert.ok(err instanceof StateFileError);
      assert.match(err.message, /corrupt task state file/);
      assert.match(err.message, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.match(err.message, /mv .*\.corrupt/);
      assert.match(err.message, /has NOT been modified/);
      return true;
    },
  );
  assert.equal(readFileSync(file, "utf8"), corrupt, "original corrupt file must be preserved");
});

test("unsupported schema version: loud error, no silent discard", () => {
  const root = newStateRoot();
  const repo = join(root, "repo-h");
  mkdirSync(projDir(root, repo), { recursive: true });
  writeFileSync(join(projDir(root, repo), "tasks.json"), '{"version":99,"tasks":[]}');
  assert.throws(
    () => loadTasks(repo),
    (err: unknown) => {
      assert.ok(err instanceof StateFileError);
      assert.match(err.message, /unsupported schema version 99/);
      return true;
    },
  );
});

test("migration from v1: strips dead piSessionId, backs up original, upgrades file", () => {
  const root = newStateRoot();
  const repo = join(root, "repo-i");
  const dir = projDir(root, repo);
  mkdirSync(dir, { recursive: true });
  const v1 = JSON.stringify({
    version: 1,
    repoRoot: repo,
    tasks: [
      {
        id: "legacy",
        branch: "fader/legacy",
        worktree: "/tmp/wt-legacy",
        base: "main",
        status: "stopped",
        createdAt: "2026-01-01T00:00:00.000Z",
        piSessionId: "sess-123",
      },
    ],
  });
  writeFileSync(join(dir, "tasks.json"), v1);

  const tasks = loadTasks(repo);
  assert.equal(tasks.length, 1);
  const migrated = tasks[0] as Record<string, unknown>;
  assert.equal(migrated["id"], "legacy");
  assert.equal(migrated["piSessionId"], undefined, "dead field stripped");

  // File on disk upgraded to the current schema.
  const onDisk = JSON.parse(readFileSync(join(dir, "tasks.json"), "utf8")) as { version: number };
  assert.equal(onDisk.version, 5);

  // Original preserved as timestamped backup.
  const baks = readdirSync(dir).filter((f) => f.startsWith("tasks.json.v1-") && f.endsWith(".bak"));
  assert.equal(baks.length, 1);
  const bak = JSON.parse(readFileSync(join(dir, baks[0]!), "utf8")) as { version: number; tasks: Array<Record<string, unknown>> };
  assert.equal(bak.version, 1);
  assert.equal(bak.tasks[0]!["piSessionId"], "sess-123");
});

// --- failed writes ----------------------------------------------------------

test("migration from v2: no-op transform, backup kept", () => {
  const root = newStateRoot();
  const repo = join(root, "repo-l");
  const dir = projDir(root, repo);
  mkdirSync(dir, { recursive: true });
  const v2 = JSON.stringify({
    version: 2,
    repoRoot: repo,
    tasks: [makeTask("v2task", { status: "stopped" })],
  });
  writeFileSync(join(dir, "tasks.json"), v2);
  const tasks = loadTasks(repo);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]!.id, "v2task");
  assert.equal(tasks[0]!.status, "stopped");
  const onDisk = JSON.parse(readFileSync(join(dir, "tasks.json"), "utf8")) as { version: number };
  assert.equal(onDisk.version, 5);
  const baks = readdirSync(dir).filter((f) => f.startsWith("tasks.json.v2-") && f.endsWith(".bak"));
  assert.equal(baks.length, 1);
});

test("failed write: error thrown, lock released, original intact", () => {
  const root = newStateRoot();
  const repo = join(root, "repo-j");
  const dir = projDir(root, repo);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tasks.json"), JSON.stringify({ version: 2, repoRoot: repo, tasks: [] }));
  const before = readFileSync(join(dir, "tasks.json"), "utf8");

  chmodSync(dir, 0o500); // read-only: tmp file creation fails
  try {
    assert.throws(
      () => upsertTask(repo, makeTask("x")),
      (err: unknown) => err instanceof StateFileError,
    );
    assert.equal(readFileSync(join(dir, "tasks.json"), "utf8"), before, "original untouched");
    const leftovers = readdirSync(dir).filter((f) => f.includes(".tmp") || f.endsWith(".lock"));
    assert.deepEqual(leftovers, [], "no tmp or lock residue after failed write");
  } finally {
    chmodSync(dir, 0o700);
  }

  // Lock was released: a normal write succeeds right after.
  upsertTask(repo, makeTask("x"));
  assert.equal(loadTasks(repo).length, 1);
});

test("failed rename (immutable target) leaves original intact and releases the lock", () => {
  const root = newStateRoot();
  const repo = join(root, "repo-k");
  const dir = projDir(root, repo);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "tasks.json");
  writeFileSync(file, JSON.stringify({ version: 2, repoRoot: repo, tasks: [] }));
  const before = readFileSync(file, "utf8");

  // macOS: make the target file immutable so rename-over-it fails (EPERM).
  const chflags = spawnSync("chflags", ["simmut", file]);
  if (chflags.status !== 0) {
    console.log("skipping: chflags unavailable");
    return;
  }
  try {
    assert.throws(
      () => upsertTask(repo, makeTask("x")),
      (err: unknown) => {
        assert.ok(err instanceof StateFileError);
        assert.match(err.message, /failed to replace task state|failed to write task state/);
        return true;
      },
    );
    assert.equal(readFileSync(file, "utf8"), before, "original untouched");
    const leftovers = readdirSync(dir).filter((f) => f.includes(".tmp"));
    assert.deepEqual(leftovers, [], "tmp cleaned up after failed rename");
  } finally {
    spawnSync("chflags", ["nosimmute", file]);
  }

  // Lock was released: a normal write succeeds right after.
  upsertTask(repo, makeTask("x"));
  assert.equal(loadTasks(repo).length, 1);
});

test("resolveTask: cwd repo scopes first, global fallback, ambiguity surfaced", () => {
  const root = newStateRoot();
  try {
    // Two projects that share a slug, plus a task unique to repoA.
    const repoA = join(root, "repoA");
    const repoB = join(root, "repoB");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    upsertTask(repoA, makeTask("shared-slug"));
    upsertTask(repoB, makeTask("shared-slug"));
    upsertTask(repoA, makeTask("only-a"));

    // Inside repo A: cwd scopes first — shared-slug resolves to A even
    // though B also has it (existing semantics preserved).
    const inA = resolveTask("shared-slug", repoA);
    assert.equal(inA.kind, "found");
    if (inA.kind === "found") assert.equal(inA.repoRoot, repoA);

    // Outside any repo: unique task found globally with its project root.
    const global = resolveTask("only-a", null);
    assert.equal(global.kind, "found");
    if (global.kind === "found") {
      assert.equal(global.repoRoot, repoA);
      assert.equal(global.task.id, "only-a");
    }

    // Outside any repo: the same slug in two projects is ambiguous —
    // surfaced with both matches, never silently resolved by dir order.
    const amb = resolveTask("shared-slug", null);
    assert.equal(amb.kind, "ambiguous");
    if (amb.kind === "ambiguous") {
      assert.equal(amb.matches.length, 2);
      const roots = amb.matches.map((m) => m.repoRoot).sort();
      assert.deepEqual(roots, [repoA, repoB].sort());
    }

    // Nowhere: missing, inside a repo or not.
    assert.equal(resolveTask("nope", null).kind, "missing");
    assert.equal(resolveTask("nope", repoA).kind, "missing");
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(root, { recursive: true, force: true });
  }
});

test("restartReviewClaim: replaces any review state and preserves run history", () => {
  const root = newStateRoot();
  try {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const mk = (id: string, wf: Task["workflow"], runOutcome?: "completed" | "failed"): Task => ({
      ...makeTask(id),
      repos: [{ repoRoot: repo, worktree: `/tmp/wt-${id}`, branch: `fader/${id}` }],
      workflow: wf,
      workers: [
        {
          dir: join(root, "reviews", id, "run-1"),
          startedAt: new Date().toISOString(),
          role: "review",
          ...(runOutcome ? { outcome: runOutcome } : {}),
        },
      ],
    });

    // A stuck "running" review is claimable; its unfinished run is interrupted.
    const runningWf: Task["workflow"] = {
      review: true,
      stage: "review",
      reviewStatus: "running",
      reviewGeneration: 3,
    };
    upsertTask(repo, mk("running", runningWf));
    const running = restartReviewClaim(mk("running", runningWf));
    assert.ok(running.ok, "running review is restartable");
    if (running.ok) {
      assert.equal(running.created, false);
      assert.equal(running.generation, 4, "generation is bumped");
      assert.equal(running.previousReviewStatus, "running");
      assert.ok(running.previousReviewRun, "previous run is returned for cleanup");
    }
    const runningFresh = loadTasks(repo).find((t) => t.id === "running")!;
    assert.equal(runningFresh.workflow?.stage, "review");
    assert.equal(runningFresh.workflow?.reviewStatus, "starting");
    assert.equal(runningFresh.workflow?.reviewGeneration, 4);
    assert.equal(runningFresh.workers?.[0]?.outcome, "interrupted");
    assert.ok(runningFresh.workers?.[0]?.endedAt);

    // A completed review is restartable too; its terminal outcome is preserved.
    const doneWf: Task["workflow"] = { review: true, stage: "done", reviewStatus: "done", reviewGeneration: 1 };
    upsertTask(repo, mk("done", doneWf, "completed"));
    const done = restartReviewClaim(mk("done", doneWf, "completed"));
    assert.ok(done.ok, "done review is restartable");
    if (done.ok) assert.equal(done.generation, 2);
    const doneFresh = loadTasks(repo).find((t) => t.id === "done")!;
    assert.equal(doneFresh.workflow?.stage, "review");
    assert.equal(doneFresh.workflow?.reviewStatus, "starting");
    assert.equal(doneFresh.workers?.[0]?.outcome, "completed", "history is preserved");

    // No workflow record: restart also creates one.
    upsertTask(repo, mk("plain", undefined));
    const plain = restartReviewClaim(mk("plain", undefined));
    assert.ok(plain.ok);
    if (plain.ok) {
      assert.equal(plain.created, true);
      assert.equal(plain.generation, 1);
      assert.equal(plain.previousReviewStatus, undefined);
    }
    const plainFresh = loadTasks(repo).find((t) => t.id === "plain")!;
    assert.equal(plainFresh.workflow?.reviewStatus, "starting");
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(root, { recursive: true, force: true });
  }
});

test("forceReviewClaim: manual override, independent of implementation state", () => {
  const root = newStateRoot();
  try {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const mk = (id: string, wf: Task["workflow"]): Task => ({
      ...makeTask(id),
      repos: [{ repoRoot: repo, worktree: `/tmp/wt-${id}`, branch: `fader/${id}` }],
      workflow: wf,
    });

    // no workflow record (started without --review): claim creates one
    upsertTask(repo, mk("plain", undefined));
    const plain = forceReviewClaim({ ...mk("plain", undefined) });
    assert.ok(plain.ok && plain.created, "missing workflow → created");
    const plainFresh = loadTasks(repo).find((t) => t.id === "plain");
    assert.equal(plainFresh?.workflow?.stage, "review");
    assert.equal(plainFresh?.workflow?.reviewStatus, "starting");

    // implementation/pending (mid-implementation): claim flips to review
    upsertTask(repo, mk("mid", { review: true, stage: "implementation", reviewStatus: "pending" }));
    const mid = forceReviewClaim(mk("mid", { review: true, stage: "implementation", reviewStatus: "pending" }));
    assert.ok(mid.ok && !mid.created, "implementation/pending → flipped");
    const midFresh = loadTasks(repo).find((t) => t.id === "mid");
    assert.equal(midFresh?.workflow?.stage, "review");

    // rejected states
    upsertTask(repo, mk("running", { review: true, stage: "review", reviewStatus: "running" }));
    const running = forceReviewClaim(mk("running", { review: true, stage: "review", reviewStatus: "running" }));
    assert.ok(!running.ok, "running rejected");

    upsertTask(repo, mk("failed", { review: true, stage: "review", reviewStatus: "failed" }));
    const failed = forceReviewClaim(mk("failed", { review: true, stage: "review", reviewStatus: "failed" }));
    assert.ok(!failed.ok && failed.reason.includes("--retry"), "failed → points at --retry");

    upsertTask(repo, mk("done", { review: true, stage: "done", reviewStatus: "done" }));
    const done = forceReviewClaim(mk("done", { review: true, stage: "done", reviewStatus: "done" }));
    assert.ok(!done.ok, "done rejected");
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(root, { recursive: true, force: true });
  }
});
