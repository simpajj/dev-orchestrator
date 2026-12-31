import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import type { Task } from "../src/lib/state.ts";
import { emptyUsage } from "../src/lib/workers/usage.ts";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";
import { formatPill, pillText, taskPill } from "../src/lib/dashboard/pill.ts";
import { formatTaskCard, type DashboardEntry } from "../src/lib/dashboard/model.ts";
import { spinnerFrame, hasRunningTask, SPINNER_FRAMES } from "../src/lib/dashboard/spinner.ts";

function task(status: Task["status"] = "stopped"): Task {
  return {
    id: "demo",
    branch: "fader/demo",
    worktree: "/tmp/demo",
    base: "main",
    status,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function entry(overrides: Partial<DashboardEntry> = {}): DashboardEntry {
  return {
    task: task(),
    repoRoot: "/repo",
    projectDir: "/state/project",
    usage: { ...emptyUsage(), costUsd: 0.42, totalTokens: 51_300, turns: 14 },
    outcome: "completed",
    live: null,
    ...overrides,
  };
}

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

test("dashboard pills: every task state gets one compact color-coded badge", () => {
  const cases: Array<[DashboardEntry, string, string]> = [
    [entry({ task: task("running") }), "RUNNING", "cyan"],
    [
      entry({
        task: task("running"),
        live: { silentMs: 700_000, toolErrorCount: 0, stalled: true, runaway: false },
      }),
      "STALLED",
      "red",
    ],
    [entry({ task: task("needs_input") }), "NEEDS INPUT", "magenta"],
    [entry({ task: task("awaiting_approval") }), "PLAN", "cyan"],
    [entry({ task: task("stopped"), outcome: "completed", blockingFindings: 2 }), "BLOCKING", "red"],
    [entry({ task: task("stopped"), outcome: "completed" }), "READY", "green"],
    [entry({ task: task("merged"), outcome: null }), "MERGED", "green"],
    [entry({ task: task("stopped"), outcome: "failed" }), "FAILED", "red"],
    [entry({ task: task("stopped"), outcome: "interrupted" }), "INTERRUPTED", "amber"],
    [entry({ task: task("new"), outcome: null }), "NEW", "neutral"],
    [entry({ task: task("stopped"), outcome: null }), "STOPPED", "neutral"],
  ];
  for (const [value, label, tone] of cases) {
    const pill = taskPill(value);
    assert.equal(pill.label, label);
    assert.equal(pill.tone, tone);
    assert.equal(pillText(pill), ` ${label} `);
  }
});

test("dashboard pills: filled background + bold text, with exact visible width", () => {
  withNoColor(false, () => {
    const rendered = formatPill({ label: "RUNNING", tone: "cyan" });
    assert.equal(stripVTControlCharacters(rendered), " RUNNING ");
    assert.equal(visibleLength(rendered), 9);
    assert.match(rendered, /\x1b\[48;5;\d+m/, "filled background");
    assert.match(rendered, /\x1b\[1m/, "bold text");
    assert.ok(!stripVTControlCharacters(rendered).includes("[") );
  });

  const restored = formatPill({ label: "READY", tone: "green" }, true);
  assert.ok(restored.includes("\x1b[48;5;236m"), "selected-card background is restored after the pill");
});

test("dashboard pills: NO_COLOR uses reverse + bold and emits zero color codes", () => {
  withNoColor(true, () => {
    const rendered = formatPill({ label: "NEEDS INPUT", tone: "magenta" });
    assert.equal(stripVTControlCharacters(rendered), " NEEDS INPUT ");
    assert.match(rendered, /\x1b\[7m/);
    assert.match(rendered, /\x1b\[1m/);
    assert.ok(!/\x1b\[(?:3[0-9]|4[0-9]|38;|48;)/.test(rendered));
  });
});

test("dashboard cards: line 2 starts with the pill, then secondary metadata only", () => {
  const card = formatTaskCard(
    entry({
      task: {
        ...task("stopped"),
        workflow: { review: true, stage: "done", reviewStatus: "done" },
        challenge: {
          verdict: "weak_tests",
          finishedAt: "2026-01-01T00:00:00.000Z",
          report: "/tmp/report.md",
        },
      },
      outcome: "completed",
    }),
    90,
    false,
  );
  assert.equal(visibleLength(card[0]!), 90);
  assert.equal(visibleLength(card[1]!), 90);
  const second = stripVTControlCharacters(card[1]!);
  assert.match(second, /^\s+READY\s+review: done · challenge: weak_tests · \$0\.4200 · 51\.3k/);
  assert.doesNotMatch(second, /\bcompleted\b/);
});

test("dashboard spinner: frames cycle in order and use single-width braille", () => {
  assert.deepEqual([...SPINNER_FRAMES], ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]);
  assert.equal(spinnerFrame(0), "⠋");
  assert.equal(spinnerFrame(1), "⠙");
  assert.equal(spinnerFrame(SPINNER_FRAMES.length), "⠋");
  assert.equal(spinnerFrame(-1), "⠏");
  for (const frame of SPINNER_FRAMES) assert.equal(visibleLength(frame), 1);
});

test("dashboard spinner: only running cards animate and the timer gate is pure", () => {
  assert.equal(hasRunningTask([]), false);
  assert.equal(hasRunningTask([{ task: { status: "stopped" } }]), false);
  assert.equal(hasRunningTask([{ task: { status: "starting" } }]), false);
  assert.equal(hasRunningTask([{ task: { status: "stopped" } }, { task: { status: "running" } }]), true);

  const running = formatTaskCard(entry({ task: task("running"), outcome: null }), 60, false, "⠹");
  assert.match(stripVTControlCharacters(running[0]!), /^  ⠹ demo/);
  const stopped = formatTaskCard(entry({ task: task("stopped") }), 60, false, "⠹");
  assert.match(stripVTControlCharacters(stopped[0]!), /^  ✓ demo/);
});
