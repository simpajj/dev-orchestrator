import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import type { Task } from "../src/lib/state.ts";
import { emptyUsage } from "../src/lib/workers/usage.ts";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";
import type { DashboardEntry } from "../src/lib/dashboard/model.ts";
import { renderDashboard, type DashboardSnapshot, type DashboardViewState } from "../src/lib/dashboard/render.ts";

function task(id: string, status: Task["status"] = "stopped"): Task {
  return {
    id,
    branch: `dev/${id}`,
    worktree: `/tmp/${id}`,
    base: "main",
    status,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function entry(id: string, status: Task["status"] = "stopped"): DashboardEntry {
  return {
    task: task(id, status),
    repoRoot: "/repo",
    projectDir: "/state/project",
    usage: { ...emptyUsage(), costUsd: 0.1, totalTokens: 1200, turns: 2 },
    outcome: status === "running" ? null : "completed",
    live: null,
  };
}

function view(overrides: Partial<DashboardViewState> = {}): DashboardViewState {
  return {
    selectedIndex: 0,
    listOffset: 0,
    previewOffset: 0,
    tab: "logs",
    lastRefreshed: new Date("2026-01-01T12:34:56Z"),
    ...overrides,
  };
}

test("dashboard render: every frame line has the terminal width and row count", () => {
  const previewLines = Array.from({ length: 30 }, (_, i) =>
    i === 6 ? "\x1b[31mred line that is intentionally much longer than the preview pane width\x1b[0m" : `preview line ${i}`,
  );
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha", "running"), entry("beta")],
    preview: { tab: "logs", lines: previewLines },
  };
  const frame = renderDashboard(snapshot, view({ previewOffset: 5 }), { columns: 80, rows: 24 });

  assert.equal(frame.length, 24);
  for (const line of frame) assert.equal(visibleLength(line), 80);
  assert.match(stripVTControlCharacters(frame[0]!), /Tasks \(2\)/);
  assert.match(stripVTControlCharacters(frame[0]!), /Preview: Logs/);
  assert.match(stripVTControlCharacters(frame[23]!), /updated \d\d:\d\d:\d\d/);
  assert.match(stripVTControlCharacters(frame[23]!), /q quit/);
  assert.match(stripVTControlCharacters(frame[23]!), /s stop/);
  assert.match(stripVTControlCharacters(frame[1]!), /6-/);

  const red = frame.find((line) => stripVTControlCharacters(line).includes("red line"));
  assert.ok(red, "preview content should be visible");
  assert.ok(red!.startsWith("│"));
  assert.ok(red!.endsWith("│"), "ANSI reset must protect the right pane border");
  assert.equal(visibleLength(red!), 80);
});

test("dashboard render: tab title follows the active preview tab", () => {
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "diff", lines: ["diff --stat output"] },
  };
  const frame = renderDashboard(snapshot, view({ tab: "diff" }), { columns: 70, rows: 12 });
  assert.match(stripVTControlCharacters(frame[0]!), /Preview: Diff/);
  assert.match(stripVTControlCharacters(frame[1]!), /▸2 Diff/);
  assert.match(stripVTControlCharacters(frame[11]!), /s start/);
});

test("dashboard render: small terminals still produce bounded frames", () => {
  const snapshot: DashboardSnapshot = {
    entries: [],
    preview: { tab: "review", lines: [] },
  };
  const frame = renderDashboard(snapshot, view({ tab: "review" }), { columns: 30, rows: 6 });
  assert.equal(frame.length, 6);
  for (const line of frame) assert.equal(visibleLength(line), 30);
});

test("dashboard render: no tasks shows an actionable empty state", () => {
  const snapshot: DashboardSnapshot = {
    entries: [],
    preview: { tab: "logs", lines: [] },
  };
  const frame = renderDashboard(snapshot, view(), { columns: 90, rows: 16 });
  const text = stripVTControlCharacters(frame.join("\n"));
  assert.match(text, /No tasks\./);
  assert.match(text, /Create one: dev new <slug>/);
  assert.match(text, /\(no output\)/);
});
