import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";
import {
  HELP_SECTIONS,
  applyHelpOverlay,
  helpBodyLines,
  helpOverlayLines,
} from "../src/lib/dashboard/help-overlay.ts";
import { keyToAction } from "../src/lib/dashboard/input.ts";

test("dashboard help: h toggles the overlay and h/Esc/q dismiss it without quitting", () => {
  assert.deepEqual(keyToAction({ sequence: "h" }, "logs"), { type: "help-toggle" });
  assert.deepEqual(keyToAction({ name: "h" }, "logs"), { type: "help-toggle" });
  assert.deepEqual(keyToAction({ sequence: "H" }, "logs"), { type: "none" });

  for (const key of [
    { sequence: "h" },
    { name: "h" },
    { sequence: "\u001b" },
    { name: "escape" },
    { sequence: "q" },
    { name: "q" },
  ]) {
    assert.deepEqual(keyToAction(key, "logs", { helpOpen: true }), { type: "help-close" });
  }

  // q closes the overlay instead of quitting; Ctrl-C still exits.
  assert.deepEqual(keyToAction({ sequence: "q" }, "logs", { helpOpen: true }), { type: "help-close" });
  assert.deepEqual(keyToAction({ sequence: "\u0003" }, "logs", { helpOpen: true }), { type: "quit" });

  // Other dashboard actions are inert while the overlay is open.
  for (const sequence of ["j", "1", "a", "?", "d", "p"]) {
    assert.deepEqual(keyToAction({ sequence }, "logs", { helpOpen: true }), { type: "none" });
  }
});

test("dashboard help: all four categories and every keybinding are present", () => {
  const titles = HELP_SECTIONS.map((section) => section.title);
  assert.deepEqual(titles, ["Navigation", "Task Actions", "Review & Walkthrough", "Plan & Input"]);
  const body = stripVTControlCharacters(helpBodyLines().join("\n"));
  for (const title of titles) assert.match(body, new RegExp(title.replace("&", "\\&")));
  for (const key of ["j/k", "J/K", "1/2/3/4", "/", "h, R", "q, Ctrl-C", "n", "a", "m", "s", "r", "c", "v", "f", "x, S", "w", "d, d<N>", "?", "p, P", "A", "Esc"]) {
    assert.ok(body.includes(key), `help body must mention ${key}`);
  }
});

test("dashboard help: overlay is centered, bounded and ANSI-safe", () => {
  const overlay = helpOverlayLines(80, 30);
  assert.ok(overlay.top > 0, "overlay has vertical breathing room");
  assert.equal(overlay.lines.length, 24 + 0, "four sections + entries + borders");
  for (const line of overlay.lines) {
    assert.equal(visibleLength(line), 80);
    assert.ok(line.startsWith(" "), "centered horizontally");
  }
  const plain = overlay.lines.map(stripVTControlCharacters);
  assert.match(plain[0]!, /╭─ Help /);
  assert.match(plain.at(-1)!, /╰─+╯/);
  assert.match(plain.join("\n"), /Navigation/);
  assert.match(plain.join("\n"), /Plan & Input/);

  const frame = Array.from({ length: 30 }, () => "x".repeat(80));
  const composed = applyHelpOverlay(frame, 80, 30);
  assert.equal(composed.length, 30);
  for (const line of composed) assert.equal(visibleLength(line), 80);
  assert.match(composed.map(stripVTControlCharacters).join("\n"), /╭─ Help /);
});

test("dashboard help: small terminals truncate body but never overflow", () => {
  const overlay = helpOverlayLines(40, 10);
  assert.ok(overlay.lines.length <= 10);
  for (const line of overlay.lines) assert.equal(visibleLength(line), 40);
  const body = stripVTControlCharacters(overlay.lines.join("\n"));
  assert.match(body, /Navigation/);
  assert.match(body, /more keybindings/);
});
