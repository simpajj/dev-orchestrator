import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, bool, str } from "../src/lib/args.ts";
import { createTask } from "../src/lib/tasks.ts";
import { upsertTask, type Task } from "../src/lib/state.ts";
import { latestReviewFixPlan } from "../src/lib/review/findings.ts";
import { waitForReview } from "../src/lib/review/wait.ts";
import type { WorkflowDeps } from "../src/lib/review/workflow.ts";
import { interactiveRunSh } from "../src/lib/launcher.ts";

const FINDINGS_BLOCKING = `# Review: rwait-1

## Summary
The change works but retries are broken.

## Findings

### [blocking] Retry drops the original error
- File: src/sync.ts:42
- Rationale: failures become undebuggable.
- Suggested remediation: rethrow with the cause attached.

### [minor] Inline retry constant
- File: src/sync.ts:30
- Rationale: magic number.
- Suggested remediation: hoist it.
`;

const FINDINGS_CLEAN = `# Review: rwait-clean

## Summary
Looks good.

## Findings
None.
`;

function writeReviewEvents(runDir: string, status: "completed" | "failed" = "completed"): void {
  mkdirSync(runDir, { recursive: true });
  const stopReason = status === "completed" ? "stop" : "error";
  const lines = [
    '{"type":"session","version":3,"id":"pisess-rwait","cwd":"/x"}',
    `{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"${stopReason}"${
      status === "failed" ? ',"errorMessage":"boom"' : ""
    }}}`,
    '{"type":"agent_settled","aborted":false}',
    "",
  ];
  writeFileSync(join(runDir, "events.jsonl"), lines.join("\n"));
  writeFileSync(join(runDir, "exit-code"), status === "completed" ? "0" : "1");
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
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

function runCli(
  args: string[],
  cwd: string,
  stateRoot: string,
): { status: number; stdout: string; stderr: string } {
  const cli = join(import.meta.dirname, "..", "src", "cli.ts");
  try {
    const stdout = execFileSync("node", [cli, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, FADER_STATE_ROOT: stateRoot },
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

/** Fabricate a task with one completed review run and its findings file. */
async function fabricateReviewedTask(
  core: string,
  slug: string,
  findings: string | null,
  status: "completed" | "failed" = "completed",
): Promise<{ task: Task; reviewDir: string }> {
  const stateRoot = process.env.FADER_STATE_ROOT!;
  const reviewDir = join(stateRoot, "reviews", slug, "2026-12-04T10-00-00");
  writeReviewEvents(reviewDir, status);
  if (findings !== null) writeFileSync(join(reviewDir, "findings.md"), findings);
  const task = await createTask(core, slug);
  task.status = "stopped";
  task.workflow = {
    review: true,
    stage: status === "completed" ? "done" : "review",
    reviewStatus: status === "completed" ? "done" : "failed",
  };
  task.workers = [
    ...(task.workers ?? []),
    {
      dir: reviewDir,
      startedAt: "2026-12-04T10:00:00.000Z",
      role: "review" as const,
      outcome: status,
    },
  ];
  upsertTask(core, task);
  return { task, reviewDir };
}

// --- CLI parsing -------------------------------------------------------------

test("fader review --wait parsing: --wait, --timeout, --force and --retry coexist", () => {
  const parsed = parseArgs(["review", "rwait-1", "--wait", "--timeout", "7", "--force"]);
  assert.equal(bool(parsed.flags, "wait"), true);
  assert.equal(str(parsed.flags, "timeout"), "7");
  assert.equal(bool(parsed.flags, "force"), true);
  assert.deepEqual(parsed.positional, ["review", "rwait-1"]);

  const retry = parseArgs(["review", "rwait-1", "--retry", "--wait", "--timeout=90"]);
  assert.equal(bool(retry.flags, "retry"), true);
  assert.equal(bool(retry.flags, "wait"), true);
  assert.equal(str(retry.flags, "timeout"), "90");

  const restart = parseArgs(["review", "rwait-1", "--restart", "--wait"]);
  assert.equal(bool(restart.flags, "restart"), true);
  assert.equal(bool(restart.flags, "wait"), true);
});

test("fader start/restart --from-review parsing", () => {
  const start = parseArgs(["start", "rwait-1", "--from-review", "--fresh"]);
  assert.equal(bool(start.flags, "from-review"), true);
  assert.equal(bool(start.flags, "fresh"), true);

  const restart = parseArgs(["restart", "rwait-1", "--from-review"]);
  assert.equal(bool(restart.flags, "from-review"), true);
});

// --- wait machinery ----------------------------------------------------------

interface FakeDeps {
  deps: WorkflowDeps;
  waits: Array<number | undefined>;
}

function fakeDeps(
  task: Task,
  opts: {
    onWait?: (call: number) => void;
    load?: (call: number) => Task | undefined;
    advanceOnSleep?: number;
  } = {},
): FakeDeps {
  let now = 1_000;
  let loads = 0;
  let waits = 0;
  const waitsList: Array<number | undefined> = [];
  const deps: WorkflowDeps = {
    now: () => now,
    sleep: async (ms) => {
      now += opts.advanceOnSleep ?? ms;
    },
    log: () => {},
    loadTask: () => {
      loads++;
      return opts.load ? opts.load(loads) : task;
    },
    save: () => {},
    launchReview: async () => {},
    awaitWorkerExit: async (_sessionId, _paneId, timeoutSeconds) => {
      waits++;
      waitsList.push(timeoutSeconds);
      opts.onWait?.(waits);
      return { ok: true, exitCode: 0 };
    },
  };
  return { deps, waits: waitsList };
}

test("waitForReview: blocks on the review worker, then returns findings", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "rwait-unit-"));
  const task: Task = {
    id: "rwait-unit",
    branch: "fader/rwait-unit",
    worktree: "/tmp/rwait-unit",
    base: "main",
    status: "stopped",
    createdAt: "2026-01-01T00:00:00.000Z",
    workflow: { review: true, stage: "review", reviewStatus: "running" },
    workers: [
      {
        dir: runDir,
        startedAt: "2026-01-01T00:00:00.000Z",
        role: "review",
        sessionId: "session:review",
        agentPaneId: "pane:review",
      },
    ],
  };
  writeFileSync(join(runDir, "findings.md"), FINDINGS_BLOCKING);
  const fake = fakeDeps(task, {
    onWait: () => writeReviewEvents(runDir, "completed"),
  });

  const result = await waitForReview(task.id, 30, fake.deps);

  assert.equal(result.status, "completed");
  assert.equal(result.timedOut, false);
  assert.equal(result.findingsText, FINDINGS_BLOCKING);
  assert.equal(result.exitCode, 0);
  // The remaining budget is handed to the backend wait.
  assert.equal(fake.waits.length, 1);
  assert.equal(typeof fake.waits[0], "number");
  assert.ok((fake.waits[0] ?? 0) <= 30 && (fake.waits[0] ?? 0) >= 29);

  rmSync(runDir, { recursive: true, force: true });
});

test("waitForReview: --force/--retry waits for a NEW run, not the previous one", async () => {
  const oldDir = mkdtempSync(join(tmpdir(), "rwait-old-"));
  const newDir = mkdtempSync(join(tmpdir(), "rwait-new-"));
  writeReviewEvents(oldDir, "failed");
  writeFileSync(join(oldDir, "findings.md"), "old");
  writeReviewEvents(newDir, "completed");
  writeFileSync(join(newDir, "findings.md"), FINDINGS_CLEAN);

  const base: Task = {
    id: "rwait-retry",
    branch: "fader/rwait-retry",
    worktree: "/tmp/rwait-retry",
    base: "main",
    status: "stopped",
    createdAt: "2026-01-01T00:00:00.000Z",
    workflow: { review: true, stage: "implementation", reviewStatus: "pending" },
    workers: [
      { dir: oldDir, startedAt: "2026-01-01T00:00:00.000Z", role: "review", outcome: "failed" },
    ],
  };
  const withNew: Task = {
    ...base,
    workflow: { review: true, stage: "review", reviewStatus: "running" },
    workers: [
      ...base.workers!,
      {
        dir: newDir,
        startedAt: "2026-01-01T00:01:00.000Z",
        role: "review",
        sessionId: "session:new",
        agentPaneId: "pane:new",
      },
    ],
  };
  const fake = fakeDeps(base, {
    load: (call) => (call >= 2 ? withNew : base),
    onWait: () => {},
  });

  const result = await waitForReview(base.id, 30, fake.deps, { minReviewRuns: 1 });

  assert.equal(result.status, "completed");
  assert.equal(result.findingsText, FINDINGS_CLEAN);
  assert.equal(result.run?.dir, newDir);

  rmSync(oldDir, { recursive: true, force: true });
  rmSync(newDir, { recursive: true, force: true });
});

test("waitForReview: times out while the review is still pending", async () => {
  const task: Task = {
    id: "rwait-timeout",
    branch: "fader/rwait-timeout",
    worktree: "/tmp/rwait-timeout",
    base: "main",
    status: "stopped",
    createdAt: "2026-01-01T00:00:00.000Z",
    workflow: { review: true, stage: "implementation", reviewStatus: "pending" },
  };
  const fake = fakeDeps(task, { advanceOnSleep: 1_000 });
  const result = await waitForReview(task.id, 2, fake.deps);
  assert.equal(result.timedOut, true);
  assert.equal(result.status, "pending");
  assert.equal(result.findingsText, null);
});

// --- CLI: stdout and exit codes ---------------------------------------------

test("fader review --wait (CLI): prints status, counts and findings; exit 2 on blocking", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rwait-cli1-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "rwait-cli1-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  await fabricateReviewedTask(core, "rwait-blocking", FINDINGS_BLOCKING);

  const res = runCli(["review", "rwait-blocking", "--wait", "--timeout", "5"], core, stateRoot);
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stdout, /Review: completed \(exit 0\)/);
  assert.match(res.stdout, /Assessment: 1 blocking, 1 minor, 0 info/);
  assert.ok(res.stdout.includes("### [blocking] Retry drops the original error"), res.stdout);
  assert.ok(res.stdout.includes("### [minor] Inline retry constant"), res.stdout);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("fader review --wait (CLI): clean review exits 0 and prints findings", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rwait-cli2-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "rwait-cli2-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  await fabricateReviewedTask(core, "rwait-clean", FINDINGS_CLEAN);

  const res = runCli(["review", "rwait-clean", "--wait"], core, stateRoot);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Assessment: 0 blocking, 0 minor, 0 info/);
  assert.match(res.stdout, /## Findings\nNone\./);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("fader review --wait (CLI): failed review exits 1", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rwait-cli3-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "rwait-cli3-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  await fabricateReviewedTask(core, "rwait-failed", FINDINGS_BLOCKING, "failed");

  const res = runCli(["review", "rwait-failed", "--wait"], core, stateRoot);
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stdout, /Review: failed/);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("fader review --wait (CLI): completed review without findings.md exits 1 with a clear message", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rwait-cli4-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "rwait-cli4-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  await fabricateReviewedTask(core, "rwait-nofile", null);

  const res = runCli(["review", "rwait-nofile", "--wait"], core, stateRoot);
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stdout, /Assessment: no findings file written/);
  assert.match(res.stdout, /\(no findings were written\)/);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

// --- interactive --from-review ----------------------------------------------

test("latestReviewFixPlan: interactive mode skips the headless attempt cap and active-worker guard", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rwait-plan-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "rwait-plan-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const { task, reviewDir } = await fabricateReviewedTask(core, "rwait-plan", FINDINGS_BLOCKING);
  task.status = "running";
  task.reviewFixAttempts = 99;

  const headless = latestReviewFixPlan(task, 2);
  assert.equal(headless.ok, false);
  if (!headless.ok) assert.match(headless.reason, /appears active/);

  const interactive = latestReviewFixPlan(task, Number.POSITIVE_INFINITY, {
    allowActive: true,
  });
  assert.equal(interactive.ok, true);
  if (interactive.ok) {
    assert.ok(interactive.prompt.includes("### [blocking] Retry drops the original error"));
    assert.ok(interactive.prompt.includes("## Minor findings (non-blocking)"));
    assert.ok(interactive.prompt.includes("### [minor] Inline retry constant"));
    assert.ok(interactive.prompt.includes(join(reviewDir, "findings.md")));
  }

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("interactiveRunSh: --from-review prompt is seeded as the next interactive turn", () => {
  const dir = mkdtempSync(join(tmpdir(), "rwait-launcher-"));
  const prompt = "Address the blocking finding:\n- it's in src/a.ts\n- starts with -dash";
  const path = interactiveRunSh(dir, {
    extPath: "/ext/lifecycle.ts",
    worktree: "/tmp/worktree",
    piSessionRef: "/tmp/session.jsonl",
    prompt,
  });
  const content = readFileSync(path, "utf8");
  // Positional message after `--` (never parsed as a pi flag).
  assert.ok(content.includes(" -- 'Address the blocking finding:"), content);
  assert.ok(content.includes("it'\\''s in src/a.ts"), content);
  assert.ok(content.endsWith("\n"));
  // No prompt → no empty initial message.
  const plain = interactiveRunSh(dir, { extPath: "/ext/lifecycle.ts", worktree: "/tmp/worktree" });
  assert.ok(!readFileSync(plain, "utf8").includes(" -- '"), "launcher without a prompt has no message");
  rmSync(dir, { recursive: true, force: true });
});

test("fader start/restart --from-review (CLI): refuses when no review exists", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rwait-cli5-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "rwait-cli5-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  await createTask(core, "rwait-noreview");

  for (const command of ["start", "restart"]) {
    const res = runCli([command, "rwait-noreview", "--from-review"], core, stateRoot);
    assert.equal(res.status, 1, `${command}: ${res.stderr}`);
    assert.match(res.stderr, /has no review run/, `${command}: ${res.stderr}`);
  }

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("fader start/restart --from-review (CLI): refuses when the review has no blocking findings", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rwait-cli6-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "rwait-cli6-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  await fabricateReviewedTask(core, "rwait-noblock", FINDINGS_CLEAN);

  for (const command of ["start", "restart"]) {
    const res = runCli([command, "rwait-noblock", "--from-review"], core, stateRoot);
    assert.equal(res.status, 1, `${command}: ${res.stderr}`);
    assert.match(res.stderr, /no blocking findings/, `${command}: ${res.stderr}`);
  }

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("fader review --wait (CLI): timeout is nonzero and does not hang", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rwait-cli7-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "rwait-cli7-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const task = await createTask(core, "rwait-pending");
  task.workflow = { review: true, stage: "implementation", reviewStatus: "pending" };
  upsertTask(core, task);
  assert.equal(existsSync(join(stateRoot, "reviews", "rwait-pending")), false);

  const res = runCli(["review", "rwait-pending", "--wait", "--timeout", "1"], core, stateRoot);
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stdout, /Review wait timed out after 1s \(status: pending\)/);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});
