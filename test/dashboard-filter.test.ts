import { test } from "node:test";
import { strict as assert } from "node:assert";
import type { Task } from "../src/lib/state.ts";
import type { DashboardEntry } from "../src/lib/dashboard/model.ts";
import {
  appendFilterText,
  backspaceFilterText,
  beginFilter,
  clearFilter,
  commitFilter,
  filterBadge,
  filterEntries,
  isFilterActive,
  matchesFilter,
  repoName,
  taskPaneTitle,
} from "../src/lib/dashboard/filter.ts";
import { keyToAction } from "../src/lib/dashboard/input.ts";

function entry(slug: string, repoRoot: string): DashboardEntry {
  const task: Task = {
    id: slug,
    branch: `fader/${slug}`,
    worktree: `/tmp/${slug}`,
    base: "main",
    status: "stopped",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    task,
    repoRoot,
    projectDir: "/state/project",
    usage: null,
    outcome: null,
    live: null,
  };
}

const alpha = entry("alpha-feature", "/repos/checkout-service");
const beta = entry("beta-fix", "/repos/billing");
const gamma = entry("gamma-docs", "/repos/checkout-service/");

test("dashboard filter: matches task slug or repo name, case-insensitively", () => {
  assert.equal(repoName(alpha), "checkout-service");
  assert.equal(repoName(gamma), "checkout-service");
  assert.equal(matchesFilter(alpha, "ALPHA"), true);
  assert.equal(matchesFilter(alpha, "checkout"), true);
  assert.equal(matchesFilter(beta, "checkout"), false);
  assert.equal(matchesFilter(beta, ""), true);
  assert.deepEqual(filterEntries([alpha, beta, gamma], "checkout"), [alpha, gamma]);
  assert.deepEqual(filterEntries([alpha, beta, gamma], "billing"), [beta]);
  assert.deepEqual(filterEntries([alpha, beta, gamma], "missing"), []);
  assert.deepEqual(filterEntries([alpha, beta, gamma], "   "), [alpha, beta, gamma]);
});

test("dashboard filter: header badge and matched/total title", () => {
  assert.equal(isFilterActive(""), false);
  assert.equal(isFilterActive("   "), false);
  assert.equal(isFilterActive("alpha"), true);
  assert.equal(filterBadge("alpha"), "[filter: alpha]");
  assert.equal(filterBadge(""), "");
  assert.equal(taskPaneTitle(3, 3, ""), "Tasks (3)");
  assert.equal(taskPaneTitle(1, 3, "alpha"), "Tasks (1/3) [filter: alpha]");
});

test("dashboard filter: editing, committing and clearing state", () => {
  let state = beginFilter("");
  assert.deepEqual(state, { query: "", editing: true });
  state = { ...state, query: appendFilterText(state.query, "check") };
  state = { ...state, query: appendFilterText(state.query, "out") };
  assert.equal(state.query, "checkout");
  state = { ...state, query: backspaceFilterText(state.query) };
  assert.equal(state.query, "checkou");
  assert.deepEqual(commitFilter(state), { query: "checkou", editing: false });
  const cleared = clearFilter();
  assert.deepEqual(cleared, { query: "", editing: false });
  assert.deepEqual(filterEntries([alpha, beta, gamma], cleared.query), [alpha, beta, gamma]);

  // Refining an existing query starts from the active filter.
  assert.deepEqual(beginFilter(" billing "), { query: "billing", editing: true });
  assert.equal(backspaceFilterText("é"), "");
  assert.equal(backspaceFilterText("ab"), "a");
});

test("dashboard filter: / types live, Enter keeps the filter, Esc clears it", () => {
  assert.deepEqual(keyToAction({ sequence: "/" }, "logs"), { type: "filter-start" });
  assert.deepEqual(keyToAction({ sequence: "c" }, "logs", { filterEditing: true }), {
    type: "filter-input",
    text: "c",
  });
  assert.deepEqual(keyToAction({ sequence: "h" }, "logs", { filterEditing: true }), {
    type: "filter-input",
    text: "h",
  });
  assert.deepEqual(keyToAction({ name: "backspace" }, "logs", { filterEditing: true }), {
    type: "filter-backspace",
  });
  assert.deepEqual(keyToAction({ sequence: "\r" }, "logs", { filterEditing: true }), {
    type: "filter-commit",
  });
  assert.deepEqual(keyToAction({ sequence: "\u001b" }, "logs", { filterEditing: true }), {
    type: "filter-clear",
  });
  assert.deepEqual(keyToAction({ sequence: "\u001b" }, "logs", { filterActive: true }), {
    type: "filter-clear",
  });
  // With a committed filter, normal keys still work; Esc is the exception.
  assert.deepEqual(keyToAction({ sequence: "j" }, "logs", { filterActive: true }), {
    type: "select",
    delta: 1,
  });
  assert.deepEqual(keyToAction({ sequence: "q" }, "logs", { filterActive: true }), {
    type: "quit",
  });
  // Overlays own `/`: the fix picker and help must not start a filter.
  assert.deepEqual(keyToAction({ sequence: "/" }, "logs", { fixPicker: true }), {
    type: "none",
  });
  assert.deepEqual(keyToAction({ sequence: "/" }, "logs", { helpOpen: true }), {
    type: "none",
  });
  // A `d` prefix still owns Escape (cancel the diff selection, not the filter).
  assert.deepEqual(
    keyToAction({ sequence: "\u001b" }, "logs", { filterActive: true, diffPrefix: true }),
    { type: "diff-cancel" },
  );
});
