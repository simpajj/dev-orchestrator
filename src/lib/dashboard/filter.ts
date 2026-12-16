import { basename } from "node:path";
import type { DashboardEntry } from "./model.ts";

/**
 * Pure live-filter state and matching for the dashboard task list.
 *
 * `/` enters editing mode, every keystroke re-filters the visible entries
 * (task slug or repo name, case-insensitive), Enter keeps the filter active
 * and Esc clears it. No TTY access: the command layer only applies these
 * values and redraws.
 */
export interface FilterState {
  /** Current query, including while the user is still typing. */
  query: string;
  /** True while `/` owns the keyboard. */
  editing: boolean;
}

export const CLEARED_FILTER: FilterState = { query: "", editing: false };

export function normalizeFilterQuery(query: string | null | undefined): string {
  return (query ?? "").trim();
}

export function isFilterActive(query: string | null | undefined): boolean {
  return normalizeFilterQuery(query) !== "";
}

/** Start editing, preserving the current query so it can be refined. */
export function beginFilter(query: string): FilterState {
  return { query: normalizeFilterQuery(query), editing: true };
}

/** Enter keeps the filter applied but returns the keyboard to the dashboard. */
export function commitFilter(state: FilterState): FilterState {
  return { query: normalizeFilterQuery(state.query), editing: false };
}

/** Esc clears the filter completely. */
export function clearFilter(): FilterState {
  return { ...CLEARED_FILTER };
}

/** Append a printable keypress to a filter query. */
export function appendFilterText(query: string, text: string): string {
  return `${query}${text}`;
}

/** Backspace removes one code point (never half a surrogate pair). */
export function backspaceFilterText(query: string): string {
  return Array.from(query).slice(0, -1).join("");
}

/** The repo directory name shown on cards (basename, trailing slashes safe). */
export function repoName(entry: Pick<DashboardEntry, "repoRoot">): string {
  return basename(entry.repoRoot.replace(/[\\/]+$/, "")) || entry.repoRoot;
}

/** Every repo directory name on the task (primary first, then siblings). */
function entryRepoNames(entry: DashboardEntry): string[] {
  const roots = [entry.repoRoot, ...(entry.task.repos ?? []).map((repo) => repo.repoRoot)];
  return [...new Set(roots.map((root) => repoName({ repoRoot: root })))];
}

/** Case-insensitive substring match on the task slug or any repo name. */
export function matchesFilter(entry: DashboardEntry, query: string): boolean {
  const needle = normalizeFilterQuery(query).toLowerCase();
  if (needle === "") return true;
  return (
    entry.task.id.toLowerCase().includes(needle) ||
    entryRepoNames(entry).some((name) => name.toLowerCase().includes(needle))
  );
}

/** Visible entries for the current query; a copy when inactive. */
export function filterEntries(
  entries: readonly DashboardEntry[],
  query: string,
): DashboardEntry[] {
  if (!isFilterActive(query)) return entries.slice();
  return entries.filter((entry) => matchesFilter(entry, query));
}

/** Compact header badge while a filter is applied ("" when inactive). */
export function filterBadge(query: string | null | undefined): string {
  const normalized = normalizeFilterQuery(query);
  return normalized === "" ? "" : `[filter: ${normalized}]`;
}

/** Task-pane header: active filters show matched/total plus a badge. */
export function taskPaneTitle(
  visibleCount: number,
  totalCount: number,
  query: string | null | undefined,
): string {
  const visible = Math.max(0, Math.floor(visibleCount));
  const total = Math.max(0, Math.floor(totalCount));
  const badge = filterBadge(query);
  return badge === "" ? `Tasks (${total})` : `Tasks (${visible}/${total}) ${badge}`;
}
