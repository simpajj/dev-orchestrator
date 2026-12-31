import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPolicy, checkMergePolicy } from "../src/lib/policy.ts";
import type { Task } from "../src/lib/state.ts";

function fakeTask(overrides?: Partial<Task>): Task {
  return {
    id: "task-1",
    branch: "fader/task-1",
    worktree: "/tmp/repo.worktrees/task-1",
    base: "main",
    status: "stopped",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

test("policy: missing file returns permissive defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-policy-"));
  process.env.FADER_STATE_ROOT = dir;
  try {
    const policy = loadPolicy();
    assert.equal(policy.requireReview, false);
    assert.equal(policy.forbidYes, false);
    assert.deepEqual(policy.allowedHosts, []);
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("policy: forbidYes blocks --yes merges", () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-policy-"));
  process.env.FADER_STATE_ROOT = dir;
  try {
    writeFileSync(join(dir, "policy.json"), JSON.stringify({ forbidYes: true }));
    const task = fakeTask();
    const check = checkMergePolicy(task, true);
    assert.equal(check.allowed, false);
    assert.ok(check.reason?.includes("forbids merges with --yes"));
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("policy: requireReview blocks merge without completed review", () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-policy-"));
  process.env.FADER_STATE_ROOT = dir;
  try {
    writeFileSync(join(dir, "policy.json"), JSON.stringify({ requireReview: true }));
    const task = fakeTask();
    const check = checkMergePolicy(task, false);
    assert.equal(check.allowed, false);
    assert.ok(check.reason?.includes("requires a completed review workflow"));
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("policy: requireReview passes when review completed", () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-policy-"));
  process.env.FADER_STATE_ROOT = dir;
  try {
    writeFileSync(join(dir, "policy.json"), JSON.stringify({ requireReview: true }));
    const task = fakeTask({
      workflow: { review: true, stage: "done", reviewStatus: "done" },
      workers: [
        {
          dir: "/tmp/run",
          startedAt: new Date().toISOString(),
          role: "review",
          outcome: "completed",
        },
      ],
    });
    const check = checkMergePolicy(task, false);
    assert.equal(check.allowed, true);
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(dir, { recursive: true, force: true });
  }
});
