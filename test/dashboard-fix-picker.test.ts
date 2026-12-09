import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  fixPickerFromFindings,
  ignoredFixPickerIndexes,
  moveFixPickerCursor,
  selectedBlockingFixPickerCount,
  selectedFixPickerCount,
  toggleAllFixPickerItems,
  toggleFixPickerItem,
} from "../src/lib/dashboard/fix-picker.ts";
import { parseFindings } from "../src/lib/review/findings.ts";

const DOC = parseFindings(`# Review: picker

## Summary
Two blockers and a nit.

## Findings

### [blocking] First blocker
- File: a.ts:1
- Suggested remediation: Add the missing guard.

### [minor] A nit
- File: b.ts:1
- Suggested remediation: Name the constant.

### [blocking] Second blocker
- File: c.ts:1
- Suggested remediation: Use ceil instead of floor.

### [info] Observation only
- File: d.ts:1
`);

test("fix picker: lists blocking and minor findings with all selected", () => {
  const picker = fixPickerFromFindings(DOC);
  assert.ok(picker);
  assert.deepEqual(
    picker.items.map((item) => [
      item.index,
      item.severity,
      item.title,
      item.suggestion,
      item.selected,
    ]),
    [
      [1, "blocking", "First blocker", "Add the missing guard.", true],
      [2, "minor", "A nit", "Name the constant.", true],
      [3, "blocking", "Second blocker", "Use ceil instead of floor.", true],
    ],
  );
  assert.equal(selectedFixPickerCount(picker), 3);
  assert.equal(selectedBlockingFixPickerCount(picker), 2);
  assert.deepEqual(ignoredFixPickerIndexes(picker), []);
});

test("fix picker: null when the review has no blocking findings", () => {
  const doc = parseFindings("## Findings\n\n### [minor] Nit\n- File: a.ts:1\n");
  assert.equal(fixPickerFromFindings(doc), null);
});

test("fix picker: movement clamps, toggles produce --ignore indexes", () => {
  const picker = fixPickerFromFindings(DOC)!;
  assert.equal(moveFixPickerCursor(picker, 9).cursor, 2);
  assert.equal(moveFixPickerCursor(picker, -9).cursor, 0);

  let next = toggleFixPickerItem(picker);
  assert.deepEqual(next.items.map((item) => item.selected), [false, true, true]);
  assert.equal(selectedFixPickerCount(next), 2);
  assert.equal(selectedBlockingFixPickerCount(next), 1);
  assert.deepEqual(ignoredFixPickerIndexes(next), [1]);

  // Minor findings can be excluded independently.
  next = moveFixPickerCursor(next, 1);
  next = toggleFixPickerItem(next);
  assert.deepEqual(ignoredFixPickerIndexes(next), [1, 2]);
  assert.equal(selectedBlockingFixPickerCount(next), 1);

  next = toggleFixPickerItem(next);
  assert.deepEqual(ignoredFixPickerIndexes(next), [1]);
});

test("fix picker: select-all toggles between every and none", () => {
  const picker = fixPickerFromFindings(DOC)!;
  const none = toggleAllFixPickerItems(picker);
  assert.equal(selectedFixPickerCount(none), 0);
  assert.equal(selectedBlockingFixPickerCount(none), 0);
  assert.deepEqual(ignoredFixPickerIndexes(none), [1, 2, 3]);

  const all = toggleAllFixPickerItems(none);
  assert.equal(selectedFixPickerCount(all), 3);
  assert.equal(selectedBlockingFixPickerCount(all), 2);
  assert.deepEqual(ignoredFixPickerIndexes(all), []);
});

test("fix picker: moving or toggling clears a validation notice", () => {
  const picker = { ...fixPickerFromFindings(DOC)!, notice: "Select at least one" };
  assert.equal(moveFixPickerCursor(picker, 1).notice, undefined);
  assert.equal(toggleFixPickerItem(picker).notice, undefined);
  assert.equal(toggleAllFixPickerItems(picker).notice, undefined);
});
