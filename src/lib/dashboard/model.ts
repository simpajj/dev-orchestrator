import type { Task } from "../state.ts";
import type { LiveSignals } from "../workers/live.ts";
import type { WorkerStatus } from "../workers/classify.ts";
import { formatCost, formatTokens, hasUsageEvidence, type UsageSummary } from "../workers/usage.ts";
import {
  bold,
  colorEnabled,
  colorizeMarker,
  colorizeSpinner,
  dim,
  inverse,
  padAnsi,
  selectedBackground,
  truncateAnsi,
  visibleLength,
} from "./ansi.ts";
import { formatPill, taskPill } from "./pill.ts";

/** Every task card occupies exactly two terminal lines. */
export const TASK_CARD_HEIGHT = 2;
export const TASK_CARD_LINES = TASK_CARD_HEIGHT;
const CARD_PREFIX_WIDTH = 4; // marker + space + status glyph + space
const META_INDENT = "    "; // aligned under the slug
const META_SEPARATOR = " · ";

/** One task plus the evidence the dashboard needs to render it. */
export interface DashboardEntry {
  task: Task;
  /** Repo used as the working directory when dispatching CLI actions. */
  repoRoot: string;
  /** Project state directory (~/.fader/projects/<repo-key>). */
  projectDir: string;
  usage: UsageSummary | null;
  /** Latest implementation run's classified outcome, when known. */
  outcome: WorkerStatus | null;
  /** Live signals for an active worker; null otherwise. */
  live: LiveSignals | null;
  /** Blocking findings in the latest review run's findings.md (0 when none). */
  blockingFindings?: number;
}

export function entryKey(entry: DashboardEntry): string {
  return `${entry.repoRoot}\u0000${entry.task.id}`;
}

/** True while a task has a live or launching agent (including one blocked
 *  on ask_human — starting another agent would collide with it). */
export function isTaskActive(task: Pick<Task, "status">): boolean {
  return task.status === "running" || task.status === "starting" || task.status === "needs_input";
}

/** True while the worker is blocked awaiting a human answer. */
export function isTaskAwaitingInput(task: Pick<Task, "status">): boolean {
  return task.status === "needs_input";
}

/**
 * True when the latest adversarial challenge produced something actionable.
 * A `survived` verdict is a clean bill of health; broken/weak tests should
 * drive the next action (`fader retry <slug> --from-challenge`).
 */
export function isChallengeFixable(
  challenge: Pick<NonNullable<Task["challenge"]>, "verdict"> | null | undefined,
): boolean {
  const verdict = challenge?.verdict;
  return verdict === "broken" || verdict === "weak_tests";
}

/** True when the latest implementation run was an interactive session. */
export function isTaskInteractive(task: Pick<Task, "workers">): boolean {
  const run = (task.workers ?? [])
    .filter((w) => (w.role ?? "implementation") === "implementation")
    .at(-1);
  return run?.mode === "interactive";
}

/** Single-width status glyphs (no emoji/wide symbols — columns stay stable). */
export const STATUS_MARKERS = {
  running: "●",
  completed: "✓",
  failed: "✗",
  other: "◌",
  input: "?",
  selected: "▸",
} as const;

export interface TaskStatusView {
  marker: string;
  label: string;
}

/**
 * Collapse task status + run outcome + live health into one marker/label.
 * Running workers stay `●`; incomplete/interrupted states are yellow `◌`;
 * failed/stalled states are red `✗`.
 */
export function taskStatusView(
  entry: Pick<DashboardEntry, "task" | "outcome" | "live">,
): TaskStatusView {
  const { task, outcome, live } = entry;
  if (task.status === "needs_input") return { marker: STATUS_MARKERS.input, label: "needs input" };
  if (task.execution?.interventionRequired) return { marker: STATUS_MARKERS.other, label: "unhealthy" };
  if (task.status === "running" || task.status === "starting") {
    if (live?.stalled) return { marker: STATUS_MARKERS.failed, label: "stalled" };
    if (live?.runaway) return { marker: STATUS_MARKERS.other, label: "runaway" };
    return {
      marker: task.status === "starting" ? STATUS_MARKERS.other : STATUS_MARKERS.running,
      label: task.status,
    };
  }
  if (task.status === "merged") return { marker: STATUS_MARKERS.completed, label: "merged" };
  if (outcome === "completed") return { marker: STATUS_MARKERS.completed, label: "completed" };
  if (outcome === "failed") return { marker: STATUS_MARKERS.failed, label: "failed" };
  if (outcome === "interrupted") return { marker: STATUS_MARKERS.other, label: "interrupted" };
  if (outcome === "unknown") return { marker: STATUS_MARKERS.other, label: "unknown" };
  if (task.status === "awaiting_approval") return { marker: STATUS_MARKERS.other, label: "awaiting" };
  if (task.status === "stopped") return { marker: STATUS_MARKERS.other, label: "stopped" };
  if (task.status === "new") return { marker: STATUS_MARKERS.other, label: "new" };
  return { marker: STATUS_MARKERS.other, label: task.status };
}

/** Review workflow status; an en dash for tasks without a review workflow. */
export function reviewStatusLabel(task: Task): string {
  return task.workflow?.reviewStatus ?? "–";
}

/** Challenge verdict; an en dash until the task has been challenged. */
export function challengeStatusLabel(task: Task): string {
  return task.challenge?.verdict ?? "–";
}

/** Compact cost/token column: "$0.42 51.3k", "14t", or "-". */
export function compactUsage(usage: UsageSummary | null): string {
  if (!usage) return "-";
  if (!hasUsageEvidence(usage)) return usage.turns > 0 ? `${usage.turns}t` : "-";
  return `${formatCost(usage.costUsd)} ${formatTokens(usage.totalTokens)}`;
}

/** Format a worker run duration. Minutes keep one decimal (e.g. "87.6m"). */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  return seconds < 60 ? `${seconds.toFixed(1)}s` : `${(seconds / 60).toFixed(1)}m`;
}

function latestRunDuration(entry: DashboardEntry): string | null {
  const runs = entry.task.workers ?? [];
  const run = runs[runs.length - 1];
  if (!run?.startedAt || !run.endedAt) return null;
  const start = Date.parse(run.startedAt);
  const end = Date.parse(run.endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return formatDuration(end - start);
}

function usageFields(entry: DashboardEntry): [string, string] {
  const usage = entry.usage;
  const evidence = usage !== null && hasUsageEvidence(usage);
  const cost =
    usage !== null && (evidence || usage.costUsd > 0) ? formatCost(usage.costUsd) : "–";
  const duration = latestRunDuration(entry);
  const measure =
    duration ??
    (evidence ? formatTokens(usage.totalTokens) : usage && usage.turns > 0 ? `${usage.turns}t` : "–");
  return [cost, measure];
}

/**
 * Secondary metadata for a card's second line: review state · challenge
 * verdict (when present) · cost · duration (or tokens). The state itself is
 * a pill badge, not plain text, so it is deliberately absent here.
 */
export function taskMetadata(entry: DashboardEntry): string {
  const [cost, measure] = usageFields(entry);
  const parts = [`review: ${reviewStatusLabel(entry.task)}`];
  if (entry.task.challenge) parts.push(`challenge: ${challengeStatusLabel(entry.task)}`);
  parts.push(cost, measure);
  return parts.join(META_SEPARATOR);
}

/** Aliases with explicit names for callers that format the metadata line. */
export const formatTaskMetadata = taskMetadata;
export const formatTaskMeta = taskMetadata;

function cardLineOne(
  entry: DashboardEntry,
  width: number,
  selected: boolean,
  spinner?: string,
): string {
  const status = taskStatusView(entry);
  const marker = selected ? STATUS_MARKERS.selected : " ";
  const statusGlyph =
    entry.task.status === "running" && spinner !== undefined
      ? colorizeSpinner(spinner)
      : colorizeMarker(status.marker);
  const prefix = `${marker} ${statusGlyph} `;
  if (width < CARD_PREFIX_WIDTH) return padAnsi(truncateAnsi(prefix, width), width);

  const slug = truncateAnsi(entry.task.id, width - CARD_PREFIX_WIDTH);
  const styledSlug = selected
    ? colorEnabled()
      ? bold(slug)
      : inverse(bold(slug))
    : slug;
  return padAnsi(prefix + styledSlug, width);
}

function cardLineTwo(entry: DashboardEntry, width: number, selected: boolean): string {
  if (width <= META_INDENT.length) return padAnsi(dim(truncateAnsi(META_INDENT, width)), width);
  const available = width - META_INDENT.length;
  const pill = formatPill(taskPill(entry), selected);
  const metadata = dim(taskMetadata(entry));
  const body = truncateAnsi(`${pill}  ${metadata}`, available);
  return padAnsi(META_INDENT + body, width);
}

/** Two-line task card; both lines are exactly `width` visible columns. */
export function formatTaskCard(
  entry: DashboardEntry,
  width: number,
  selected: boolean,
  spinnerFrame?: string,
): [string, string] {
  const usable = Math.max(0, Math.floor(width));
  const first = cardLineOne(entry, usable, selected, spinnerFrame);
  const second = cardLineTwo(entry, usable, selected);
  if (!selected || !colorEnabled()) return [first, second];
  return [selectedBackground(first), selectedBackground(second)];
}

/**
 * Newline-joined card. Kept as the row-oriented spelling for callers that
 * consume a task as one string.
 */
export function formatTaskRow(
  entry: DashboardEntry,
  width: number,
  selected: boolean,
  spinnerFrame?: string,
): string {
  return formatTaskCard(entry, width, selected, spinnerFrame).join("\n");
}

/** Alias that returns the two lines directly. */
export const formatTaskLines = formatTaskCard;

/** The old table header is gone; cards have no columns. */
export function formatTaskHeader(_width: number): string {
  return "";
}

// Kept for source compatibility with older callers/tests. The card renderer
// no longer allocates table columns. Prefer formatTaskCard().
export interface TaskColumns {
  selection: number;
  marker: number;
  slug: number;
  status: number;
  review: number;
  usage: number;
}

export function taskColumnWidths(width: number): TaskColumns {
  const total = Math.max(0, Math.floor(width));
  const selection = 1;
  const marker = 1;
  const gaps = 5;
  const remaining = Math.max(0, total - selection - marker - gaps);
  let status = Math.min(10, Math.max(3, Math.floor(remaining * 0.16)));
  let review = Math.min(9, Math.max(2, Math.floor(remaining * 0.12)));
  let usage = Math.min(14, Math.max(3, Math.ceil(remaining * 0.24)));
  let slug = remaining - status - review - usage;
  while (slug < 4 && (usage > 3 || review > 2 || status > 3)) {
    if (usage > 3) usage--;
    else if (review > 2) review--;
    else if (status > 3) status--;
    slug++;
  }
  if (slug < 0) slug = 0;
  return { selection, marker, slug, status, review, usage };
}

/** Compatibility helper: visible width of a single card line. */
export function taskCardWidth(line: string): number {
  return visibleLength(line);
}
