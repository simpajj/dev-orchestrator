import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import {
  emptyStateContent,
  emptyStateFooter,
  emptyStateKind,
} from "../src/lib/dashboard/empty-state.ts";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";

function plain(lines: readonly string[]): string {
  return lines.map(stripVTControlCharacters).join("\n");
}

test("dashboard empty state: 0 tasks is a centered home panel with launch CTAs", () => {
  assert.equal(emptyStateKind({ totalTasks: 0 }), "home");
  assert.equal(emptyStateKind({ totalTasks: 2, filter: "" }), null);
  assert.equal(emptyStateKind({ totalTasks: 2, filter: "x" }), "filter");

  const lines = emptyStateContent({ width: 90, height: 16, totalTasks: 0 });
  assert.equal(lines.length, 16);
  for (const line of lines) assert.equal(visibleLength(line), 90);
  const text = plain(lines);
  assert.match(text, /Welcome to fader ui/);
  assert.match(text, /\[n\] Start a new task \(Linear issue or prompt\)/);
  assert.match(text, /\[h\] View all shortcuts/);

  // Centered: the title is not flush against either edge.
  const title = lines.find((line) => stripVTControlCharacters(line).includes("Welcome"))!;
  assert.ok(title.startsWith(" "), "title is horizontally centered");
});

test("dashboard empty state: an active filter with no matches offers Esc to clear", () => {
  const lines = emptyStateContent({
    width: 80,
    height: 12,
    totalTasks: 4,
    filter: "missing",
  });
  assert.equal(lines.length, 12);
  for (const line of lines) assert.equal(visibleLength(line), 80);
  const text = plain(lines);
  assert.match(text, /No tasks matching "missing"/);
  assert.match(text, /\[Esc\] Clear filter/);
  assert.doesNotMatch(text, /Welcome to fader ui/);
});

test("dashboard empty state: short terminals keep the calls to action", () => {
  const home = emptyStateContent({ width: 40, height: 4, totalTasks: 0 });
  assert.equal(home.length, 4);
  const homeText = plain(home);
  assert.match(homeText, /\[n\] Start a new task/);
  assert.match(homeText, /\[h\] View all shortcuts/);

  const filtered = emptyStateContent({
    width: 30,
    height: 3,
    totalTasks: 1,
    filter: "nope",
  });
  assert.equal(filtered.length, 3);
  const filteredText = plain(filtered);
  assert.match(filteredText, /No tasks matching "nope"/);
  assert.match(filteredText, /\[Esc\] Clear filter/);
});

test("dashboard empty state: footer only advertises keys that work without a task", () => {
  const home = stripVTControlCharacters(emptyStateFooter(80, null, "home"));
  assert.match(home, /n new/);
  assert.match(home, /\/ filter/);
  assert.match(home, /h help/);
  assert.match(home, /q quit/);
  assert.doesNotMatch(home, /\ba\b attach/);

  const filtered = stripVTControlCharacters(emptyStateFooter(80, null, "filter"));
  assert.match(filtered, /esc clear filter/);
  assert.equal(visibleLength(emptyStateFooter(80, null, "filter")), 80);
});
