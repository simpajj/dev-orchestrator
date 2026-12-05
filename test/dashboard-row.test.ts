import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import type { Task } from "../src/lib/state.ts";
import { emptyUsage } from "../src/lib/workers/usage.ts";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";
import {
  compactUsage,
  formatDuration,
  formatTaskCard,
  formatTaskHeader,
  formatTaskRow,
  reviewStatusLabel,
  taskMetadata,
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

function withNoColor<T>(enabled: boolean, run: () => T): T {
  const previous = process.env["NO_COLOR"];
  try {
    if (enabled) process.env["NO_COLOR"] = "1";
    else delete process.env["NO_COLOR"];
    return run();
  } finally {
    if (previous === undefined) delete process.env["NO_COLOR"];
    else process.env["NO_COLOR"] = previous;
  }
}

test("dashboard card: running task renders two lines with the full slug and metadata", () => {
  const card = formatTaskCard(
    entry({
      task: task({ id: "alpha", workflow: { review: true, stage: "review", reviewStatus: "done" } }),
      usage,
    }),
    64,
    true,
  );

  assert.equal(card.length, 2);
  for (const line of card) assert.equal(visibleLength(line), 64);

  const first = stripVTControlCharacters(card[0]!);
  const second = stripVTControlCharacters(card[1]!);
  assert.ok(first.startsWith("▸ ● alpha"));
  assert.ok(second.startsWith("    running · review: done · "));
  assert.match(second, / · \$0\.4200 · 51\.3k/);
  assert.ok(card[0]!.includes("\x1b[48;5;236m"), "selected card has a full-width highlight");
  assert.ok(card[0]!.includes("\x1b[1m"), "selected slug is bold");
  assert.ok(card[1]!.includes("\x1b[2m"), "metadata is dimmed");
});

test("dashboard card: completed, failed, stalled and interrupted states use distinct markers", () => {
  const completed = entry({ task: task({ status: "stopped" }), outcome: "completed" });
  assert.deepEqual(taskStatusView(completed), { marker: "✓", label: "completed" });

  const failed = entry({ task: task({ status: "stopped" }), outcome: "failed" });
  assert.deepEqual(taskStatusView(failed), { marker: "✗", label: "failed" });

  const stalled = entry({
    task: task({ status: "running" }),
    live: { silentMs: 11 * 60_000, toolErrorCount: 0, stalled: true, runaway: false },
  });
  assert.deepEqual(taskStatusView(stalled), { marker: "✗", label: "stalled" });

  const interrupted = entry({ task: task({ status: "stopped" }), outcome: "interrupted" });
  assert.deepEqual(taskStatusView(interrupted), { marker: "◌", label: "interrupted" });

  const starting = entry({ task: task({ status: "starting" }) });
  assert.deepEqual(taskStatusView(starting), { marker: "◌", label: "starting" });

  const unhealthy = entry({
    task: task({ status: "running", execution: { interventionRequired: true } }),
  });
  assert.deepEqual(taskStatusView(unhealthy), { marker: "◌", label: "unhealthy" });

  const needsInput = entry({
    task: task({
      status: "needs_input",
      needsInput: {
        requestId: "r1",
        taskId: "demo",
        question: "Which API shape?",
        askedAt: "2026-01-01T00:00:00.000Z",
        runDir: "/tmp/run",
      },
    }),
  });
  assert.deepEqual(taskStatusView(needsInput), { marker: "?", label: "needs input" });
});

test("dashboard card: only status icons get color and each state uses the expected hue", () => {
  withNoColor(false, () => {
    const completed = formatTaskCard(
      entry({ task: task({ status: "stopped" }), outcome: "completed" }),
      60,
      false,
    )[0]!;
    const running = formatTaskCard(entry({ task: task({ status: "running" }) }), 60, false)[0]!;
    const interrupted = formatTaskCard(
      entry({ task: task({ status: "stopped" }), outcome: "interrupted" }),
      60,
      false,
    )[0]!;
    const failed = formatTaskCard(
      entry({ task: task({ status: "stopped" }), outcome: "failed" }),
      60,
      false,
    )[0]!;

    assert.match(completed, /\x1b\[32m✓\x1b\[39m/);
    assert.match(running, /\x1b\[36m●\x1b\[39m/);
    assert.match(interrupted, /\x1b\[33m◌\x1b\[39m/);
    assert.match(failed, /\x1b\[31m✗\x1b\[39m/);
  });
});

test("dashboard card: NO_COLOR drops color/background but keeps bold/reverse/dim hierarchy", () => {
  withNoColor(true, () => {
    const card = formatTaskCard(entry({ task: task({ id: "alpha" }) }), 60, true);
    const first = card[0]!;
    const second = card[1]!;

    assert.ok(stripVTControlCharacters(first).startsWith("▸ ● alpha"));
    assert.ok(first.includes("\x1b[1m"), "selected slug stays bold");
    assert.ok(first.includes("\x1b[7m"), "selected slug falls back to inverse");
    assert.ok(second.includes("\x1b[2m"), "metadata stays dim");
    assert.ok(!first.includes("\x1b[48;5;236m"));
    assert.ok(!/\x1b\[(?:3[0-9]|4[0-9]|38;|48;)/.test(first + second));
  });
});

test("dashboard card: header row is gone while every card line keeps the exact width", () => {
  assert.equal(formatTaskHeader(60), "");

  const first = formatTaskCard(entry({ task: task({ id: "one" }) }), 60, false);
  const second = formatTaskCard(
    entry({ task: task({ id: "a-much-longer-task-slug" }) }),
    60,
    true,
  );
  assert.equal(visibleLength(first[0]!), 60);
  assert.equal(visibleLength(first[1]!), 60);
  assert.equal(visibleLength(second[0]!), 60);
  assert.equal(visibleLength(second[1]!), 60);
  assert.ok(stripVTControlCharacters(second[0]!).includes("a-much-longer-task-slug"));
});

test("dashboard card: long slugs truncate without exceeding the pane width", () => {
  const card = formatTaskCard(entry({ task: task({ id: "x".repeat(200) }) }), 42, false);
  assert.equal(visibleLength(card[0]!), 42);
  assert.equal(visibleLength(card[1]!), 42);
  assert.match(stripVTControlCharacters(card[0]!), /…/);
});

test("dashboard card: metadata uses duration when available and tokens otherwise", () => {
  const interrupted = entry({
    task: task({
      id: "alpha",
      status: "stopped",
      workers: [
        {
          dir: "/tmp/run",
          startedAt: "2026-01-01T00:00:00.000Z",
          endedAt: "2026-01-01T01:27:36.000Z",
          outcome: "interrupted",
        },
      ],
    }),
    outcome: "interrupted",
    usage: { ...emptyUsage(), costUsd: 3.42, totalTokens: 87_600_000, turns: 4 },
  });
  assert.equal(taskMetadata(interrupted), "interrupted · review: – · $3.42 · 87.6m");
  assert.equal(formatDuration(87.6 * 60_000), "87.6m");

  const tokensOnly = entry({
    task: task({ id: "beta" }),
    usage: { ...emptyUsage(), costUsd: 0.5, totalTokens: 12_300, turns: 2 },
  });
  assert.equal(taskMetadata(tokensOnly), "running · review: – · $0.5000 · 12.3k");
});

test("dashboard card: newline-joined row and review label stay compatible", () => {
  const card = entry({ task: task({ id: "one" }) });
  assert.equal(formatTaskRow(card, 30, false).split("\n").length, 2);
  assert.equal(reviewStatusLabel(task()), "–");
});

test("dashboard card: compact usage distinguishes evidence, turns-only and none", () => {
  assert.equal(compactUsage(null), "-");
  assert.equal(compactUsage({ ...emptyUsage(), turns: 3 }), "3t");
  assert.equal(compactUsage(usage), "$0.4200 51.3k");
});
