import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";
import { startActivity } from "../src/lib/dashboard/activity.ts";
import { startLauncher } from "../src/lib/dashboard/launcher-form.ts";
import { renderDashboard, type DashboardSnapshot, type DashboardViewState } from "../src/lib/dashboard/render.ts";

const view: DashboardViewState = {
  selectedIndex: 0,
  listOffset: 0,
  previewOffset: 0,
  tab: "logs",
  lastRefreshed: new Date("2026-01-01T12:34:56Z"),
};

function text(snapshot: DashboardSnapshot, columns = 90, rows = 24): string {
  const frame = renderDashboard(snapshot, view, { columns, rows });
  assert.equal(frame.length, rows);
  for (const line of frame) assert.equal(visibleLength(line), columns);
  return stripVTControlCharacters(frame.join("\n"));
}

test("dashboard overlays: the launcher renders over an empty home screen", () => {
  const snapshot: DashboardSnapshot = {
    entries: [],
    preview: { tab: "logs", lines: [] },
    launcher: startLauncher([]),
  };
  const output = text(snapshot);
  assert.match(output, /New task · Mode/);
  assert.match(output, /╭─ fader ui /);
});

test("dashboard overlays: confirm/text modal is opaque and visible", () => {
  const snapshot: DashboardSnapshot = {
    entries: [],
    preview: { tab: "logs", lines: [] },
    modal: {
      title: "Clean task",
      body: ["Remove demo, its worktree and branch?", "This cannot be undone."],
      hint: "Enter confirm · Esc cancel",
      badge: "CONFIRM",
      tone: "amber",
    },
  };
  const output = text(snapshot, 80, 20);
  assert.match(output, /Clean task/);
  assert.match(output, /CONFIRM/);
  assert.match(output, /This cannot be undone/);
});

test("dashboard overlays: activity takes precedence over other modals", () => {
  const snapshot: DashboardSnapshot = {
    entries: [],
    preview: { tab: "logs", lines: [] },
    launcher: startLauncher([]),
    modal: {
      title: "Should not show",
      body: ["hidden"],
      hint: "hidden",
    },
    activity: startActivity("fader spawn"),
  };
  const output = text(snapshot);
  assert.match(output, /Command/);
  assert.match(output, /RUNNING/);
  assert.match(output, /fader spawn/);
  assert.doesNotMatch(output, /Should not show/);
  assert.doesNotMatch(output, /New task · Mode/);
});
