import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  clampViewport,
  ensureSelectionVisible,
  moveSelection,
  nextTab,
  previewBodyHeight,
  previewBodyRows,
  scrollViewport,
  tabForKey,
  taskCardViewportHeight,
  viewportSlice,
} from "../src/lib/dashboard/view.ts";

test("dashboard viewport: offsets clamp to content and never go negative", () => {
  assert.equal(clampViewport(0, 100, 10), 0);
  assert.equal(clampViewport(90, 100, 10), 90);
  assert.equal(clampViewport(95, 100, 10), 90);
  assert.equal(clampViewport(-5, 100, 10), 0);
  assert.equal(clampViewport(10, 5, 10), 0);
});

test("dashboard viewport: relative scrolling respects both bounds", () => {
  assert.equal(scrollViewport(0, 5, 100, 10), 5);
  assert.equal(scrollViewport(90, 20, 100, 10), 90);
  assert.equal(scrollViewport(4, -20, 100, 10), 0);
  assert.equal(scrollViewport(0, 1, 0, 10), 0);
});

test("dashboard viewport: slice returns the visible window", () => {
  const lines = Array.from({ length: 8 }, (_, i) => `line-${i}`);
  assert.deepEqual(viewportSlice(lines, 2, 3), ["line-2", "line-3", "line-4"]);
  assert.deepEqual(viewportSlice(lines, 100, 3), ["line-5", "line-6", "line-7"]);
  assert.deepEqual(viewportSlice(lines, 0, 0), []);
});

test("dashboard preview: CTA banner + tab/divider chrome reduce the scroll body", () => {
  // contentRows is already inside the two rounded terminal borders.
  assert.equal(previewBodyHeight(0), 0);
  assert.equal(previewBodyHeight(2), 0);
  assert.equal(previewBodyHeight(3), 0);
  assert.equal(previewBodyHeight(4), 1);
  assert.equal(previewBodyHeight(22), 19);
  assert.equal(previewBodyRows(24), 19);
  assert.equal(previewBodyRows(24, 2), 20);
  assert.equal(previewBodyRows(2), 0);
});

test("dashboard list: 2-line cards halve the visible task count", () => {
  assert.equal(taskCardViewportHeight(0), 0);
  assert.equal(taskCardViewportHeight(1), 0);
  assert.equal(taskCardViewportHeight(2), 1);
  assert.equal(taskCardViewportHeight(7), 3);
  assert.equal(taskCardViewportHeight(8), 4);

  // A 7-line viewport fits 3 complete cards; selecting row 5 scrolls by cards.
  assert.equal(ensureSelectionVisible(0, 5, taskCardViewportHeight(7), 10), 3);
});

test("dashboard list: selection moves clamp and stay visible while scrolling", () => {
  assert.equal(moveSelection(0, 1, 5), 1);
  assert.equal(moveSelection(4, 1, 5), 4);
  assert.equal(moveSelection(0, -1, 5), 0);
  assert.equal(moveSelection(3, 2, 0), 0);

  assert.equal(ensureSelectionVisible(0, 4, 3, 10), 2);
  assert.equal(ensureSelectionVisible(6, 2, 3, 10), 2);
  assert.equal(ensureSelectionVisible(6, 7, 3, 10), 6);
  assert.equal(ensureSelectionVisible(6, 9, 3, 10), 7);
  assert.equal(ensureSelectionVisible(0, 0, 0, 10), 0);
});

test("dashboard tabs: 1/2/3/4 select directly and Tab cycles", () => {
  assert.equal(tabForKey("1", "review"), "logs");
  assert.equal(tabForKey("2", "logs"), "diff");
  assert.equal(tabForKey("3", "diff"), "review");
  assert.equal(tabForKey("4", "logs"), "walkthrough");
  assert.equal(tabForKey("tab", "logs"), "diff");
  assert.equal(tabForKey("\t", "diff"), "review");
  assert.equal(tabForKey("\t", "review"), "walkthrough");
  assert.equal(tabForKey("\t", "walkthrough"), "logs");
  assert.equal(tabForKey("x", "logs"), null);

  assert.equal(nextTab("logs"), "diff");
  assert.equal(nextTab("diff"), "review");
  assert.equal(nextTab("review"), "walkthrough");
  assert.equal(nextTab("walkthrough"), "logs");
});
