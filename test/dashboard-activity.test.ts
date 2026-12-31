import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";
import {
  activityBodyLines,
  activityCommandLine,
  activityHint,
  activityOverlayLines,
  appendActivityLine,
  appendActivityOutput,
  applyActivityOverlay,
  finishActivity,
  startActivity,
} from "../src/lib/dashboard/activity.ts";

function plain(lines: readonly string[]): string {
  return lines.map(stripVTControlCharacters).join("\n");
}

test("activity: output streams, survives split lines and strips ANSI", () => {
  let activity = startActivity("fader challenge");
  activity = appendActivityOutput(activity, "\x1b[32mchallenge: start\x1b[0m\nverdict: ");
  activity = appendActivityOutput(activity, "\x1b[31mbroken\x1b[0m\n");
  activity = finishActivity(activity, "done");
  assert.deepEqual(activity.lines, ["challenge: start", "verdict: broken"]);
  assert.equal(activity.status, "done");
  assert.equal(activity.partial, "");
  assert.equal(activityHint(activity), "Enter or Esc close");
});

test("activity: failure keeps an explicit error and cancelled is distinct", () => {
  let activity = startActivity("fader retry");
  activity = appendActivityOutput(activity, "partial output");
  activity = finishActivity(activity, "failed", "exit 2");
  assert.equal(activity.status, "failed");
  assert.equal(activity.error, "exit 2");
  const body = plain(activityBodyLines(activity, 80, 10));
  assert.match(body, /partial output/);
  assert.match(body, /exit 2/);

  const cancelled = finishActivity(startActivity("fader sync-pr"), "cancelled");
  assert.equal(cancelled.status, "cancelled");
});

test("activity: command headers are recorded and output is bounded", () => {
  let activity = appendActivityLine(startActivity("fader spawn"), activityCommandLine(["spawn", "x"]));
  for (let index = 0; index < 1000; index++) {
    activity = appendActivityOutput(activity, `line ${index}\n`);
  }
  activity = finishActivity(activity, "done");
  assert.ok(activity.lines.length <= 400);
  assert.equal(activity.lines[0], "line 600");
  assert.equal(activity.lines.at(-1), "line 999");
});

test("activity overlay: centered, width-exact, with status and hints", () => {
  let activity = startActivity("fader challenge");
  activity = appendActivityOutput(activity, "challenge: mutation phase\nverdict: weak_tests\n");
  activity = finishActivity(activity, "done");
  const overlay = activityOverlayLines(activity, 80, 24);
  assert.ok(overlay.top > 0);
  for (const line of overlay.lines) assert.equal(visibleLength(line), 80);
  const text = plain(overlay.lines);
  assert.match(text, /Command/);
  assert.match(text, /DONE/);
  assert.match(text, /fader challenge/);
  assert.match(text, /verdict: weak_tests/);
  assert.match(text, /Enter or Esc close/);

  const frame = Array.from({ length: 24 }, () => "x".repeat(80));
  const composed = applyActivityOverlay(frame, 80, 24, activity);
  assert.equal(composed.length, 24);
  for (const line of composed) assert.equal(visibleLength(line), 80);
});

test("activity overlay: running state advertises Esc cancel and tail output", () => {
  let activity = startActivity("fader spawn");
  for (let index = 0; index < 30; index++) {
    activity = appendActivityOutput(activity, `line ${index}\n`);
  }
  const text = plain(activityOverlayLines(activity, 70, 16).lines);
  assert.match(text, /RUNNING/);
  assert.match(text, /Esc cancel/);
  assert.match(text, /line 29/);
  assert.doesNotMatch(text, /line 0\n/);
});
