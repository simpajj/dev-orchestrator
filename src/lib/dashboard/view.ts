/**
 * Pure viewport/tab/selection state for the dashboard. No TTY access: the
 * command layer feeds it keypresses and terminal dimensions, and tests can
 * exercise scrolling and tab cycling directly.
 */

import { TASK_CARD_HEIGHT } from "./model.ts";

export const PREVIEW_TABS = ["logs", "diff", "review", "walkthrough"] as const;
export type PreviewTab = (typeof PREVIEW_TABS)[number];

export function isPreviewTab(value: string): value is PreviewTab {
  return (PREVIEW_TABS as readonly string[]).includes(value);
}

/** Preview chrome rows above the scrollable body: tab bar, divider, CTA strip. */
export const PREVIEW_TAB_ROWS = 1;
export const PREVIEW_DIVIDER_ROWS = 1;
export const CTA_BANNER_ROWS = 1;
export const PREVIEW_HEADER_ROWS = PREVIEW_TAB_ROWS + PREVIEW_DIVIDER_ROWS + CTA_BANNER_ROWS;

/**
 * Scrollable preview body height inside the bordered content area. The CTA
 * banner directly below the tab divider is part of the fixed chrome, so it
 * must never be counted as a scrollable line.
 */
export function previewBodyHeight(
  contentRows: number,
  headerRows = PREVIEW_HEADER_ROWS,
): number {
  return Math.max(0, Math.floor(contentRows) - Math.max(0, Math.floor(headerRows)));
}

/** Same math from a full terminal height (`rows - top/bottom borders`). */
export function previewBodyRows(
  terminalRows: number,
  headerRows = PREVIEW_HEADER_ROWS,
): number {
  return previewBodyHeight(Math.max(0, Math.floor(terminalRows) - 2), headerRows);
}

export function tabLabel(tab: PreviewTab): string {
  switch (tab) {
    case "logs":
      return "Logs";
    case "diff":
      return "Diff";
    case "review":
      return "Review";
    case "walkthrough":
      return "Walkthrough";
  }
}

export function nextTab(tab: PreviewTab): PreviewTab {
  const index = PREVIEW_TABS.indexOf(tab);
  return PREVIEW_TABS[(index + 1) % PREVIEW_TABS.length]!;
}

/** Resolve `1`/`2`/`3`/`4`/Tab (or their key names) to a preview tab. */
export function tabForKey(key: string, current: PreviewTab): PreviewTab | null {
  if (key === "1") return "logs";
  if (key === "2") return "diff";
  if (key === "3") return "review";
  if (key === "4") return "walkthrough";
  if (key === "\t" || key === "tab") return nextTab(current);
  return null;
}

/** How many complete 2-line task cards fit in `height` terminal rows. */
export function taskCardViewportHeight(height: number): number {
  return Math.max(0, Math.floor(Math.max(0, height) / TASK_CARD_HEIGHT));
}

/** Alias describing the same card-aware list capacity. */
export const taskListViewportHeight = taskCardViewportHeight;

/** Move a list selection, clamping at both ends (never wrapping). */
export function moveSelection(index: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return Math.min(count - 1, Math.max(0, Math.floor(index + delta)));
}

/** Clamp a scroll offset so the viewport never scrolls past its content. */
export function clampViewport(offset: number, lineCount: number, height: number): number {
  const lines = Math.max(0, Math.floor(lineCount));
  const visible = Math.max(0, Math.floor(height));
  const maxOffset = Math.max(0, lines - visible);
  return Math.min(maxOffset, Math.max(0, Math.floor(offset)));
}

/** Apply a relative scroll, clamped to the viewport bounds. */
export function scrollViewport(
  offset: number,
  delta: number,
  lineCount: number,
  height: number,
): number {
  return clampViewport(offset + delta, lineCount, height);
}

/** The visible slice for a scroll offset, clamped defensively. */
export function viewportSlice<T>(lines: readonly T[], offset: number, height: number): T[] {
  const visible = Math.max(0, Math.floor(height));
  if (visible === 0) return [];
  const start = clampViewport(offset, lines.length, visible);
  return lines.slice(start, start + visible);
}

/**
 * Keep the selected list row visible. With no known total count the lower
 * bound is left to the caller's final clamp.
 */
export function ensureSelectionVisible(
  offset: number,
  selected: number,
  height: number,
  count = Number.MAX_SAFE_INTEGER,
): number {
  const visible = Math.max(0, Math.floor(height));
  if (visible === 0) return 0;
  let next = Math.max(0, Math.floor(offset));
  const row = Math.max(0, Math.floor(selected));
  if (row < next) next = row;
  else if (row >= next + visible) next = row - visible + 1;
  return clampViewport(next, count, visible);
}
