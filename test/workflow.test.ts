import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  restartReviewClaim,
  runWorkflow,
  type WorkflowDeps,
  type WorkflowResult,
  type WorkerExitResult,
} from "../src/lib/review/workflow.ts";
import { findTask, upsertTask } from "../src/lib/state.ts";
import type { Task } from "../src/lib/state.ts";

// --- fixture -----------------------------------------------------------------

class WorkflowFixture {
  logs: string[] = [];
  launches = 0;
  saved = 0;
  roots = new Map<string, string>(); // taskId -> owning repo root
  exits = new Map<string, Array<WorkerExitResult>>(); // per awaitWorkerExit call

  constructor(tasks: Task[]) {
    // Tasks live in a real state file (isolated state root) so CAS
    // transitions exercise the actual persistence layer.
    const root = mkdtempSync(join(tmpdir(), "wf-state-"));
    process.env.FADER_STATE_ROOT = root;
    for (const t of tasks) {
      this.roots.set(t.id, t.repos![0]!.repoRoot);
      upsertTask(t.repos![0]!.repoRoot, t);
    }
  }

  deps(): WorkflowDeps {
    const self = this;
    return {
      now: () => Date.now(),
      sleep: () => Promise.resolve(),
      log: (line) => self.logs.push(line),
      loadTask: (id) => {
        const root = self.roots.get(id);
        return root ? findTask(root, id) : undefined;
      },
      save: (task) => {
        self.saved++;
        upsertTask(task.repos![0]!.repoRoot, task);
      },
      launchReview: () => {
        self.launches++;
        return Promise.resolve();
      },
      awaitWorkerExit: (sessionId) => {
        const queue = self.exits.get(sessionId) ?? [{ ok: true, exitCode: 0 }];
        const r = queue.shift() ?? { ok: true, exitCode: 0 };
        return Promise.resolve(r);
      },
    };
  }

  // Write a terminal event log for a worker run so classification works.
  // Synthesizes the run entry if the (mocked) launcher didn't create one.
  giveEvents(taskId: string, role: "implementation" | "review", status: "completed" | "failed" | "interrupted" | "unknown"): void {
    const root = this.roots.get(taskId)!;
    const task = findTask(root, taskId)!;
    let runs = (task.workers ?? []).filter((w) => (w.role ?? "implementation") === role);
    if (runs.length === 0) {
      const dir = join(mkdtempSync(join(tmpdir(), "wf-run-")));
      task.workers = [...(task.workers ?? []), { dir, startedAt: new Date().toISOString(), role }];
      upsertTask(root, task);
      runs = (task.workers ?? []).filter((w) => w.role === role);
    }
    const run = runs.at(-1)!;
    const stopReason =
      status === "completed" ? "stop" : status === "failed" ? "error" : status === "interrupted" ? "aborted" : null;
    const lines = [
      '{"type":"session","version":3,"id":"pisess-1","cwd":"/x"}',
      ...(stopReason
        ? [`{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"${stopReason}"${status === "failed" ? ',"errorMessage":"boom"' : ""}}}`]
        : ['{"type":"tool_execution_start","toolCallId":"c1","toolName":"bash","args":{}}']),
      `{"type":"agent_settled","aborted":${status === "interrupted"}}`,
      "",
    ];
    mkdirSync(run.dir, { recursive: true });
    writeFileSync(join(run.dir, "events.jsonl"), lines.join("\n"));
    writeFileSync(join(run.dir, "exit-code"), "0");
  }

  task(id: string): Task {
    const root = this.roots.get(id)!;
    return findTask(root, id)!;
  }
}

function reviewTask(opts: {
  id: string;
  stage?: "implementation" | "review" | "done";
  reviewStatus?: "pending" | "starting" | "running" | "done" | "failed" | "skipped";
  implOutcome?: "completed" | "failed" | "interrupted" | undefined;
}): Task {
  const dir = join(mkdtempSync(join(tmpdir(), "wf-")), "run");
  return {
    id: opts.id,
    branch: `fader/${opts.id}`,
    worktree: `/tmp/wt-${opts.id}`,
    base: "main",
    status: "running",
    createdAt: new Date().toISOString(),
    repos: [{ repoRoot: `/tmp/repo-${opts.id}`, worktree: `/tmp/wt-${opts.id}`, branch: `fader/${opts.id}` }],
    sessionId: `session:${opts.id}`,
    agentPaneId: `block:${opts.id}`,
    workflow: { review: true, stage: opts.stage ?? "implementation", reviewStatus: opts.reviewStatus ?? "pending" },
    workers: [
      {
        dir,
        startedAt: new Date().toISOString(),
        role: "implementation",
        sessionId: `session:${opts.id}`,
        agentPaneId: `block:${opts.id}`,
        outcome: opts.implOutcome,
      },
    ],
  };
}

// --- the ten required cases --------------------------------------------------

test("1. successful implementation triggers exactly one review (duplicates idempotent)", async () => {
  const fix = new WorkflowFixture([reviewTask({ id: "t1" })]);
  fix.deps().awaitWorkerExit; // noop
  // impl worker exits ok; events say completed.
  const deps = fix.deps();
  fix.exits.set("session:t1", [{ ok: true, exitCode: 0 }]);
  fix.giveEvents("t1", "implementation", "completed");
  const r1 = await runWorkflow("t1", deps);
  assert.equal(fix.launches, 1);
  // Review launched; its (absent) events classify unknown → stays in review.
  assert.equal(r1.stage, "review");

  // Duplicate/restarted supervisor: no second launch (stage already review).
  const r2 = await runWorkflow("t1", fix.deps());
  assert.equal(fix.launches, 1);
  assert.equal(r2.stage, "review");
});

test("1b. review worker with unknown events → workflow stays review, no optimistic done", async () => {
  const t = reviewTask({ id: "t1b", stage: "review", reviewStatus: "running", implOutcome: "completed" });
  const fix = new WorkflowFixture([t]);
  const deps = fix.deps();
  fix.exits.set("session:t1b", [{ ok: true, exitCode: 0 }]); // process exited 0
  // no events written → classification unknown → not "done".
  const r = await runWorkflow("t1b", deps);
  assert.equal(r.reviewOutcome, "unknown");
  assert.equal(r.stopped, true);
  assert.equal(fix.task("t1b")!.workflow!.stage, "review");
});

test("2. implementation failure does not trigger review", async () => {
  const fix = new WorkflowFixture([reviewTask({ id: "t2" })]);
  fix.exits.set("session:t2", [{ ok: true, exitCode: 1 }]);
  fix.giveEvents("t2", "implementation", "failed");
  const r = await runWorkflow("t2", fix.deps());
  assert.equal(fix.launches, 0);
  assert.equal(r.implOutcome, "failed");
  assert.equal(r.stopped, true);
});

test("3. implementation interruption does not trigger review", async () => {
  const fix = new WorkflowFixture([reviewTask({ id: "t3" })]);
  fix.exits.set("session:t3", [{ ok: true, exitCode: 130 }]);
  fix.giveEvents("t3", "implementation", "interrupted");
  const r = await runWorkflow("t3", fix.deps());
  assert.equal(fix.launches, 0);
  assert.equal(r.implOutcome, "interrupted");
});

test("4. unknown implementation outcome does not trigger review", async () => {
  const fix = new WorkflowFixture([reviewTask({ id: "t4" })]);
  // Process exits 0 but no event log content → unknown.
  const r = await runWorkflow("t4", fix.deps());
  assert.equal(fix.launches, 0);
  assert.equal(r.implOutcome, "unknown");
});

test("5. orchestrator restart between implementation and review: no duplicate", async () => {
  // Simulate: first run completed impl, CAS flipped stage, launch failed mid-way.
  const t = reviewTask({ id: "t5", stage: "review", reviewStatus: "starting", implOutcome: "completed" });
  const fix = new WorkflowFixture([t]);
  fix.giveEvents("t5", "implementation", "completed");
  // Restarted supervisor drives: starting → launch (once) → review.
  const deps = fix.deps();
  fix.exits.set("session:t5", [{ ok: true, exitCode: 0 }]);
  fix.giveEvents("t5", "review", "completed");
  const r = await runWorkflow("t5", deps);
  assert.equal(fix.launches, 1, "recovered launch happens exactly once");
  assert.equal(r.stage, "done");
});

test("6. crash during review-worker creation (starting) recovered by driver", async () => {
  const t = reviewTask({ id: "t6", stage: "review", reviewStatus: "starting", implOutcome: "completed" });
  const fix = new WorkflowFixture([t]);
  fix.exits.set("session:t6", [{ ok: true, exitCode: 0 }]);
  fix.giveEvents("t6", "review", "completed");
  const r = await runWorkflow("t6", fix.deps());
  assert.equal(fix.launches, 1);
  assert.equal(r.stage, "done");
});

test("7. review failure and interruption keep workflow in review (explicit retry)", async () => {
  const t = reviewTask({ id: "t7a", stage: "review", reviewStatus: "running", implOutcome: "completed" });
  const fix = new WorkflowFixture([t]);
  fix.exits.set("session:t7a", [{ ok: true, exitCode: 1 }]);
  fix.giveEvents("t7a", "review", "failed");
  const r = await runWorkflow("t7a", fix.deps());
  assert.equal(r.reviewOutcome, "failed");
  assert.equal(fix.task("t7a")!.workflow!.reviewStatus, "failed");
  assert.equal(fix.task("t7a")!.workflow!.stage, "review", "not done — retry is explicit");

  const t2 = reviewTask({ id: "t7b", stage: "review", reviewStatus: "running", implOutcome: "completed" });
  const fix2 = new WorkflowFixture([t2]);
  fix2.exits.set("session:t7b", [{ ok: true, exitCode: 130 }]);
  fix2.giveEvents("t7b", "review", "interrupted");
  const r2 = await runWorkflow("t7b", fix2.deps());
  assert.equal(r2.reviewOutcome, "interrupted");
  assert.equal(fix2.task("t7b")!.workflow!.reviewStatus, "failed");
});

test("8. review completes with blocking findings: execution done ≠ approval", async () => {
  const t = reviewTask({ id: "t8", stage: "review", reviewStatus: "running", implOutcome: "completed" });
  const fix = new WorkflowFixture([t]);
  fix.exits.set("session:t8", [{ ok: true, exitCode: 0 }]);
  fix.giveEvents("t8", "review", "completed");
  // Write findings with a blocking issue (giveEvents synthesized the run).
  const reviewRun = fix.task("t8").workers!.find((w) => w.role === "review")!;
  mkdirSync(reviewRun.dir, { recursive: true });
  writeFileSync(
    join(reviewRun.dir, "findings.md"),
    "# Review\n\n## Findings\n\n### [blocking] NPE risk\n- File: a.ts:1\n",
  );
  const r = await runWorkflow("t8", fix.deps());
  // Workflow execution is done — the assessment is in findings, not the status.
  assert.equal(r.stage, "done");
  assert.equal(r.reviewOutcome, "completed");
});

test("9. review completes with no findings", async () => {
  const t = reviewTask({ id: "t9", stage: "review", reviewStatus: "running", implOutcome: "completed" });
  const fix = new WorkflowFixture([t]);
  fix.exits.set("session:t9", [{ ok: true, exitCode: 0 }]);
  fix.giveEvents("t9", "review", "completed");
  const r = await runWorkflow("t9", fix.deps());
  assert.equal(r.stage, "done");
  assert.equal(r.reviewOutcome, "completed");
});

test("11. a superseded supervisor cannot record over a restarted review", async () => {
  const t = reviewTask({ id: "t11", stage: "review", reviewStatus: "running", implOutcome: "completed" });
  t.workflow!.reviewGeneration = 1;
  const fix = new WorkflowFixture([t]);
  fix.giveEvents("t11", "review", "completed");

  const deps = fix.deps();
  // While the old supervisor waits on its worker, a restart claims a newer
  // generation (as `fader review --restart` / `v` does).
  deps.awaitWorkerExit = async () => {
    const claimed = restartReviewClaim(fix.task("t11"));
    assert.ok(claimed.ok);
    return { ok: true, exitCode: 0 };
  };

  const r = await runWorkflow("t11", deps);
  const fresh = fix.task("t11");
  assert.equal(fresh.workflow!.reviewStatus, "starting", "restart state survives the old outcome");
  assert.equal(fresh.workflow!.reviewGeneration, 2);
  assert.equal(r.stopped, true);
  assert.equal(r.reviewOutcome, null, "stale outcome is discarded");
  assert.equal(fresh.workers!.find((w) => w.role === "review")!.outcome, "interrupted");
});

test("10. wait timeout mid-workflow: surfaced, workflow still in progress", async () => {
  const fix = new WorkflowFixture([reviewTask({ id: "t10" })]);
  fix.exits.set("session:t10", [{ ok: false, exitCode: null, timedOut: true }]);
  const r = await runWorkflow("t10", fix.deps());
  assert.equal(r.timedOut, true);
  assert.equal(r.stopped, false, "timeout is not a terminal workflow state");
  assert.equal(fix.launches, 0);
});
