import { test } from "node:test";
import { strict as assert } from "node:assert";
import type { Task } from "../src/lib/state.ts";
import { emptyUsage } from "../src/lib/workers/usage.ts";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";
import {
  compactUsage,
  formatTaskHeader,
  formatTaskRow,
  taskStatusView,
  type DashboardEntry,
} from "../src/lib/dashboard/model.ts";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "demo",
    branch: "dev/demo",
    worktree: "/tmp/demo",
    base: "main",
    status: "running",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function entry(overrides: Partial<DashboardEntry> = {}): DashboardEntry {
  return {
    task: task(),
    repoRoot: "/repo",
    projectDir: "/state/project",
    usage: null,
    outcome: null,
    live: null,
    ...overrides,
  };
}

const usage = { ...emptyUsage(), costUsd: 0.42, totalTokens: 51_300, turns: 14 };

test("dashboard row: running task shows selection, status marker, slug, review and usage", () => {
  const row = formatTaskRow(
    entry({
      task: task({ id: "alpha", workflow: { review: true, stage: "review", reviewStatus: "done" } }),
      usage,
    }),
    64,
    true,
  );
  assert.equal(visibleLength(row), 64);
  assert.ok(row.startsWith("▸ ● alpha"));
  assert.match(row, /running/);
  assert.match(row, /done/);
  assert.match(row, /\$0\.42/);
  assert.match(row, /51\.3k/);
});

test("dashboard row: completed, failed, stalled and unhealthy states use distinct markers", () => {
  const completed = entry({ task: task({ status: "stopped" }), outcome: "completed" });
  assert.deepEqual(taskStatusView(completed), { marker: "✓", label: "completed" });

  const failed = entry({ task: task({ status: "stopped" }), outcome: "failed" });
  assert.deepEqual(taskStatusView(failed), { marker: "✗", label: "failed" });

  const stalled = entry({
    task: task({ status: "running" }),
    live: { silentMs: 11 * 60_000, toolErrorCount: 0, stalled: true, runaway: false },
  });
  assert.deepEqual(taskStatusView(stalled), { marker: "◌", label: "stalled" });

  const unhealthy = entry({
    task: task({ status: "running", execution: { interventionRequired: true } }),
  });
  assert.deepEqual(taskStatusView(unhealthy), { marker: "◌", label: "unhealthy" });
});

test("dashboard row: header aligns with data columns and rows keep exact width", () => {
  const header = formatTaskHeader(60);
  const first = formatTaskRow(entry({ task: task({ id: "one" }) }), 60, false);
  const second = formatTaskRow(entry({ task: task({ id: "a-much-longer-task-slug" }) }), 60, true);
  assert.equal(visibleLength(header), 60);
  assert.equal(visibleLength(first), 60);
  assert.equal(visibleLength(second), 60);
  assert.equal(header.indexOf("TASK"), first.indexOf("one"));
  assert.equal(header.indexOf("TASK"), second.indexOf("a-much-longer"));
  assert.equal(header.indexOf("STATUS"), first.indexOf("running"));
  assert.equal(header.indexOf("STATUS"), second.indexOf("running"));
});

test("dashboard row: long slugs truncate without exceeding the pane width", () => {
  const row = formatTaskRow(entry({ task: task({ id: "x".repeat(200) }) }), 42, false);
  assert.equal(visibleLength(row), 42);
  assert.match(row, /…/);
});

test("dashboard row: compact usage distinguishes evidence, turns-only and none", () => {
  assert.equal(compactUsage(null), "-");
  assert.equal(compactUsage({ ...emptyUsage(), turns: 3 }), "3t");
  assert.equal(compactUsage(usage), "$0.4200 51.3k");
});
