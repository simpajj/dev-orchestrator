import type { Task } from "../state.ts";
import type { LiveSignals } from "../workers/live.ts";
import type { WorkerStatus } from "../workers/classify.ts";
import { formatCost, formatTokens, hasUsageEvidence, type UsageSummary } from "../workers/usage.ts";
import { fitAnsi } from "./ansi.ts";

/** One task plus the evidence the dashboard needs to render it. */
export interface DashboardEntry {
  task: Task;
  /** Repo used as the working directory when dispatching CLI actions. */
  repoRoot: string;
  /** Project state directory (~/.dev/projects/<repo-key>). */
  projectDir: string;
  usage: UsageSummary | null;
  /** Latest implementation run's classified outcome, when known. */
  outcome: WorkerStatus | null;
  /** Live signals for an active worker; null otherwise. */
  live: LiveSignals | null;
}

export function entryKey(entry: DashboardEntry): string {
  return `${entry.repoRoot}\u0000${entry.task.id}`;
}

/** True while a task has a live or launching agent. */
export function isTaskActive(task: Pick<Task, "status">): boolean {
  return task.status === "running" || task.status === "starting";
}

/** Single-width status glyphs (no emoji/wide symbols — columns stay stable). */
export const STATUS_MARKERS = {
  running: "●",
  completed: "✓",
  failed: "✗",
  other: "◌",
  selected: "▸",
} as const;

export interface TaskStatusView {
  marker: string;
  label: string;
}

/**
 * Collapse task status + run outcome + live health into one marker/label.
 * Running workers stay `●`; stalled/runaway/intervention cases use `◌` with
 * an explicit label so the list remains one row per task.
 */
export function taskStatusView(
  entry: Pick<DashboardEntry, "task" | "outcome" | "live">,
): TaskStatusView {
  const { task, outcome, live } = entry;
  if (task.execution?.interventionRequired) return { marker: STATUS_MARKERS.other, label: "unhealthy" };
  if (task.status === "running" || task.status === "starting") {
    if (live?.stalled) return { marker: STATUS_MARKERS.other, label: "stalled" };
    if (live?.runaway) return { marker: STATUS_MARKERS.other, label: "runaway" };
    return { marker: STATUS_MARKERS.running, label: task.status };
  }
  if (task.status === "merged") return { marker: STATUS_MARKERS.completed, label: "merged" };
  if (outcome === "completed") return { marker: STATUS_MARKERS.completed, label: "completed" };
  if (outcome === "failed") return { marker: STATUS_MARKERS.failed, label: "failed" };
  if (outcome === "interrupted") return { marker: STATUS_MARKERS.failed, label: "interrupted" };
  if (outcome === "unknown") return { marker: STATUS_MARKERS.other, label: "unknown" };
  if (task.status === "awaiting_approval") return { marker: STATUS_MARKERS.other, label: "awaiting" };
  if (task.status === "stopped") return { marker: STATUS_MARKERS.other, label: "stopped" };
  if (task.status === "new") return { marker: STATUS_MARKERS.other, label: "new" };
  return { marker: STATUS_MARKERS.other, label: task.status };
}

/** Review workflow status; "-" for tasks without a review workflow. */
export function reviewStatusLabel(task: Task): string {
  return task.workflow?.reviewStatus ?? "-";
}

/** Compact cost/token column: "$0.42 51.3k", "14t", or "-". */
export function compactUsage(usage: UsageSummary | null): string {
  if (!usage) return "-";
  if (!hasUsageEvidence(usage)) return usage.turns > 0 ? `${usage.turns}t` : "-";
  return `${formatCost(usage.costUsd)} ${formatTokens(usage.totalTokens)}`;
}

export interface TaskColumns {
  selection: number;
  marker: number;
  slug: number;
  status: number;
  review: number;
  usage: number;
}

/**
 * Allocate task-row columns from the available width. Fixed-ish evidence
 * columns are capped; the slug absorbs the remaining space. Tiny widths are
 * still returned as non-negative widths (the final fit clamps the row).
 */
export function taskColumnWidths(width: number): TaskColumns {
  const total = Math.max(0, Math.floor(width));
  const selection = 1;
  const marker = 1;
  const gaps = 5; // six cells → five single-space separators
  const remaining = Math.max(0, total - selection - marker - gaps);
  let status = Math.min(10, Math.max(3, Math.floor(remaining * 0.16)));
  let review = Math.min(9, Math.max(2, Math.floor(remaining * 0.12)));
  let usage = Math.min(14, Math.max(3, Math.ceil(remaining * 0.24)));
  let slug = remaining - status - review - usage;

  // Keep at least a few slug characters before spending space on evidence.
  while (slug < 4 && (usage > 3 || review > 2 || status > 3)) {
    if (usage > 3) usage--;
    else if (review > 2) review--;
    else if (status > 3) status--;
    slug++;
  }
  if (slug < 0) slug = 0;
  return { selection, marker, slug, status, review, usage };
}

function rowCells(entry: DashboardEntry, width: number, selected: boolean): string[] {
  const cols = taskColumnWidths(width);
  const status = taskStatusView(entry);
  return [
    selected ? STATUS_MARKERS.selected : " ",
    status.marker,
    fitAnsi(entry.task.id, cols.slug),
    fitAnsi(status.label, cols.status),
    fitAnsi(reviewStatusLabel(entry.task), cols.review),
    fitAnsi(compactUsage(entry.usage), cols.usage),
  ];
}

/** One task row, exactly `width` visible columns (ANSI-safe). */
export function formatTaskRow(entry: DashboardEntry, width: number, selected: boolean): string {
  return fitAnsi(rowCells(entry, width, selected).join(" "), width);
}

/** Header aligned with formatTaskRow's columns. */
export function formatTaskHeader(width: number): string {
  const cols = taskColumnWidths(width);
  return fitAnsi(
    [
      " ",
      " ",
      fitAnsi("TASK", cols.slug),
      fitAnsi("STATUS", cols.status),
      fitAnsi("REVIEW", cols.review),
      fitAnsi("USAGE", cols.usage),
    ].join(" "),
    width,
  );
}
