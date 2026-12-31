/**
 * Pure state for the `fader ui` review-fix checklist (the `f` key).
 *
 * The picker lists blocking and minor findings (info findings are never sent
 * to the fix prompt). Every item starts selected; unchecked findings are
 * passed back to the CLI as `--ignore <indexes>`. At least one blocking
 * finding must remain checked for the dispatch to be allowed.
 */

import type { FindingsDoc } from "../review/findings.ts";

export interface FixPickerItem {
  /** 1-based document-order index across every finding in findings.md. */
  index: number;
  title: string;
  severity: "blocking" | "minor";
  /** Short suggested remediation shown under the title. */
  suggestion?: string;
  selected: boolean;
}

export interface FixPickerState {
  items: FixPickerItem[];
  cursor: number;
  /** Transient validation message (e.g. committing with nothing selected). */
  notice?: string;
}

/**
 * Build a picker with every blocking and minor finding selected. Null when
 * the review has no blocking findings: `f` is only actionable for a fix pass.
 */
export function fixPickerFromFindings(doc: FindingsDoc): FixPickerState | null {
  const items: FixPickerItem[] = [];
  doc.findings.forEach((finding, index) => {
    if (finding.severity === "blocking" || finding.severity === "minor") {
      items.push({
        index: index + 1,
        title: finding.title,
        severity: finding.severity,
        ...(finding.suggestion !== undefined ? { suggestion: finding.suggestion } : {}),
        selected: true,
      });
    }
  });
  return items.some((item) => item.severity === "blocking") ? { items, cursor: 0 } : null;
}

/** Move the cursor within the list, clamped at both ends. */
export function moveFixPickerCursor(state: FixPickerState, delta: number): FixPickerState {
  const cursor = Math.min(state.items.length - 1, Math.max(0, state.cursor + delta));
  return { items: state.items, cursor };
}

/** Toggle the finding under the cursor. */
export function toggleFixPickerItem(state: FixPickerState): FixPickerState {
  return {
    items: state.items.map((item, index) =>
      index === state.cursor ? { ...item, selected: !item.selected } : item,
    ),
    cursor: state.cursor,
  };
}

/** Select all when any are unchecked; clear all when every item is checked. */
export function toggleAllFixPickerItems(state: FixPickerState): FixPickerState {
  const allSelected = state.items.every((item) => item.selected);
  return {
    items: state.items.map((item) => ({ ...item, selected: !allSelected })),
    cursor: state.cursor,
  };
}

export function selectedFixPickerCount(state: FixPickerState): number {
  return state.items.filter((item) => item.selected).length;
}

/** Selected blocking findings; a fix pass needs at least one. */
export function selectedBlockingFixPickerCount(state: FixPickerState): number {
  return state.items.filter((item) => item.selected && item.severity === "blocking").length;
}

/** Unchecked findings (blocking and minor), as document-order `--ignore` indexes. */
export function ignoredFixPickerIndexes(state: FixPickerState): number[] {
  return state.items.filter((item) => !item.selected).map((item) => item.index);
}
