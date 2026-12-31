import { test } from "node:test";
import { strict as assert } from "node:assert";
import { planRetry } from "../src/commands/retry.ts";
import { applyProfileToTask } from "../src/commands/spawn.ts";
import type { Task } from "../src/lib/state.ts";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "fix-login",
    branch: "fader/fix-login",
    worktree: "/repo/.worktrees/fix-login",
    base: "main",
    status: "stopped",
    createdAt: "2025-01-01T00:00:00.000Z",
    repos: [{ repoRoot: "/repo", worktree: "/repo/.worktrees/fix-login", branch: "fader/fix-login", base: "main" }],
    ...overrides,
  };
}

test("planRetry: failed run with recorded prompt → retry with that prompt", () => {
  const t = task({
    workers: [{ dir: "/runs/a", startedAt: "t1", role: "implementation", outcome: "failed", prompt: "Fix the bug" }],
  });
  const plan = planRetry(t, "failed");
  assert.deepEqual(plan, { ok: true, prompt: "Fix the bug", review: false, planOnly: false });
});

test("planRetry: a plan-only run re-enters plan mode — it must never retry into implementation", () => {
  const t = task({
    status: "stopped",
    plan: { file: "/plans/fix-login.md" },
    workers: [{ dir: "/runs/a", startedAt: "t1", role: "implementation", outcome: "failed", prompt: "Fix the bug", planOf: "/plans/fix-login.md" }],
  });
  const plan = planRetry(t, "failed");
  assert.ok(plan.ok);
  assert.equal(plan.planOnly, true, "a failed planning run retries as a PLAN run");
});

test("planRetry: a completed planning run belongs to fader approve, not fader spawn", () => {
  const t = task({
    status: "awaiting_approval",
    plan: { file: "/plans/fix-login.md" },
    workers: [{ dir: "/runs/a", startedAt: "t1", role: "implementation", outcome: "completed", prompt: "p", planOf: "/plans/fix-login.md" }],
  });
  const plan = planRetry(t, "completed");
  assert.ok(!plan.ok);
  assert.match(plan.reason, /fader approve/);
});

test("planRetry: workflow enabled → retry keeps the review flag", () => {
  const t = task({
    workers: [{ dir: "/runs/a", startedAt: "t1", role: "implementation", outcome: "interrupted", prompt: "p" }],
    workflow: { review: true, stage: "implementation", reviewStatus: "pending" },
  });
  const plan = planRetry(t, "interrupted");
  assert.ok(plan.ok);
  assert.equal(plan.review, true);
});

test("planRetry: refuses completed runs — new work belongs to spawn", () => {
  const t = task({
    workers: [{ dir: "/runs/a", startedAt: "t1", role: "implementation", outcome: "completed", prompt: "p" }],
  });
  const plan = planRetry(t, "completed");
  assert.ok(!plan.ok);
  assert.match(plan.reason, /completed/);
  assert.match(plan.reason, /fader spawn/);
});

test("planRetry: refuses active workers and running reviews", () => {
  const running = task({ status: "running", workers: [{ dir: "/runs/a", startedAt: "t1", prompt: "p" }] });
  assert.ok(!planRetry(running, "unknown").ok);
  const starting = task({ status: "starting", workers: [{ dir: "/runs/a", startedAt: "t1", prompt: "p" }] });
  assert.ok(!planRetry(starting, null).ok);
  const reviewing = task({
    workers: [{ dir: "/runs/a", startedAt: "t1", role: "implementation", outcome: "completed", prompt: "p" }],
    workflow: { review: true, stage: "review", reviewStatus: "running" },
  });
  const plan = planRetry(reviewing, null);
  assert.ok(!plan.ok);
  assert.match(plan.reason, /review is running/);
});

test("planRetry: refuses merged tasks and legacy runs without a recorded prompt", () => {
  const merged = task({ status: "merged" });
  assert.match(planRetry(merged, null).reason ?? "", /already merged/);

  const legacy = task({
    workers: [{ dir: "/runs/a", startedAt: "t1", role: "implementation", outcome: "failed" }],
  });
  const plan = planRetry(legacy, "failed");
  assert.ok(!plan.ok);
  assert.match(plan.reason, /prompt not recorded/);
});

test("planRetry: unknown outcome evidence still allows recovery", () => {
  const t = task({
    workers: [{ dir: "/runs/a", startedAt: "t1", role: "implementation", outcome: "unknown", prompt: "p" }],
  });
  assert.ok(planRetry(t, "unknown").ok);
  assert.ok(planRetry(t, null).ok);
});


test("planRetry: reuses the task's profile and persisted resolved params", () => {
  const t = task({
    profile: "pentest",
    params: { target: "target.example.test", port: "8080", scope: "authorization" },
    workers: [
      {
        dir: "/runs/a",
        startedAt: "t1",
        role: "implementation",
        outcome: "failed",
        prompt: "Probe target.example.test on port 8080",
      },
    ],
  });
  const plan = planRetry(t, "failed");
  assert.ok(plan.ok);
  assert.equal(plan.profile, "pentest");
  assert.deepEqual(plan.params, {
    target: "target.example.test",
    port: "8080",
    scope: "authorization",
  });
});

test("planRetry: a plan-first task falls back to the plan record's profile", () => {
  const t = task({
    plan: { file: "/plans/p.md", profile: "pentest" },
    params: { port: "8080" },
    workers: [{ dir: "/runs/a", startedAt: "t1", outcome: "failed", prompt: "p", planOf: "/plans/p.md" }],
  });
  const plan = planRetry(t, "failed");
  assert.ok(plan.ok);
  assert.equal(plan.profile, "pentest");
  assert.deepEqual(plan.params, { port: "8080" });
});

test("applyProfileToTask: persists params and normalized hosts; a param-less profile clears them", () => {
  const t = task();
  const changed = applyProfileToTask(t, "pentest", { port: "8080" }, ["api.example.test:8080"]);
  assert.equal(changed, true);
  assert.equal(t.profile, "pentest");
  assert.deepEqual(t.params, { port: "8080" });
  assert.deepEqual(t.sandboxAllowedHosts, ["api.example.test:8080"]);

  // Re-applying identical values is a no-op write.
  assert.equal(applyProfileToTask(t, "pentest", { port: "8080" }, ["api.example.test:8080"]), false);

  // Switching to a plain profile must not leave the old privileged state.
  assert.equal(applyProfileToTask(t, "plain", {}, []), true);
  assert.equal(t.profile, "plain");
  assert.equal(t.params, undefined);
  assert.equal(t.sandboxAllowedHosts, undefined);
});
