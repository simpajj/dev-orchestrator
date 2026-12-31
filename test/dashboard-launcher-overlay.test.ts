import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";
import {
  launcherFormKey,
  startLauncher,
  type LauncherFormState,
} from "../src/lib/dashboard/launcher-form.ts";
import {
  applyLauncherOverlay,
  launcherFormBody,
  launcherOverlayLines,
} from "../src/lib/dashboard/launcher-overlay.ts";
import type { LauncherProfileOption } from "../src/lib/dashboard/launcher.ts";

const profiles: LauncherProfileOption[] = [
  {
    name: "bug-fix",
    promptSupplied: false,
    plan: false,
    readOnly: false,
    params: [{ name: "target", required: false, default: "src", description: "Files to change" }],
  },
  {
    name: "audit",
    promptSupplied: true,
    plan: false,
    readOnly: true,
    params: [],
  },
];

function press(state: LauncherFormState, sequence: string): LauncherFormState {
  return launcherFormKey(state, { sequence }).state;
}

function type(state: LauncherFormState, text: string): LauncherFormState {
  let next = state;
  for (const char of text) next = press(next, char);
  return next;
}

function plain(lines: readonly string[]): string {
  return lines.map(stripVTControlCharacters).join("\n");
}

test("launcher overlay: mode step is centered, bounded and actionable", () => {
  const state = startLauncher(profiles);
  const overlay = launcherOverlayLines(state, 80, 24);
  assert.ok(overlay.top > 0);
  for (const line of overlay.lines) assert.equal(visibleLength(line), 80);
  const text = plain(overlay.lines);
  assert.match(text, /New task · Mode/);
  assert.match(text, /\[1\] Headless worker/);
  assert.match(text, /\[2\] Interactive session/);
  assert.match(text, /Esc cancel/);
});

test("launcher overlay: profile list marks none and the selected profile", () => {
  let state = startLauncher(profiles);
  state = press(state, "\r"); // headless
  state = press(state, "\r"); // no issue
  state = type(state, "my-task");
  state = press(state, "\r"); // profile
  state = press(state, "j"); // select bug-fix
  const text = plain(launcherOverlayLines(state, 90, 24).lines);
  assert.match(text, /▸ 1\) bug-fix/);
  assert.match(text, /params: target/);
  assert.match(text, /  0\) none/);
});

test("launcher overlay: param step shows description and default", () => {
  let state = startLauncher(profiles);
  state = press(state, "\r");
  state = press(state, "\r");
  state = type(state, "my-task");
  state = press(state, "\r");
  state = press(state, "j");
  state = press(state, "\r");
  const text = plain(launcherFormBody(state, 70));
  assert.match(text, /Param: target/);
  assert.match(text, /Files to change/);
  assert.match(text, /default: src/);
});

test("launcher overlay: confirm shows the exact fader command", () => {
  let state = startLauncher(profiles);
  state = press(state, "\r"); // headless
  state = type(state, "ENG-1");
  state = press(state, "\r"); // slug
  state = type(state, "eng-1-fix");
  state = press(state, "\r"); // profile
  state = press(state, "1"); // bug-fix
  state = press(state, "\r"); // param
  state = press(state, "\r"); // default target
  state = type(state, "Fix it");
  state = press(state, "\r"); // options
  state = press(state, "\r"); // confirm
  assert.equal(state.step, "confirm");
  const text = plain(launcherFormBody(state, 90));
  assert.match(text, /Ready to launch/);
  assert.match(text, /\$ fader spawn eng-1-fix --issue ENG-1 --profile bug-fix/);
  assert.match(text, /--param target=src/);
  assert.match(text, /--prompt Fix it/);
});

test("launcher overlay: composition is opaque, width-exact and keeps errors visible", () => {
  let state = startLauncher(profiles);
  state = press(state, "\r"); // headless
  state = press(state, "\r"); // slug, empty
  state = press(state, "\r"); // invalid: no issue or slug
  assert.match(state.error!, /Linear issue/);
  const frame = Array.from({ length: 20 }, () => "x".repeat(70));
  const composed = applyLauncherOverlay(frame, 70, 20, state);
  assert.equal(composed.length, 20);
  for (const line of composed) assert.equal(visibleLength(line), 70);
  assert.match(plain(composed), /Enter a Linear issue ID\/URL or a task slug/);
});
