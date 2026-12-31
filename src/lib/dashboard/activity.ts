import { stripVTControlCharacters } from "node:util";
import {
  bold,
  dim,
  fitAnsi,
  padAnsi,
  tonePill,
  truncateAnsi,
  visibleLength,
  type AccentTone,
} from "./ansi.ts";

/**
 * In-dashboard command activity: a scrollback-style modal for a dispatched
 * `fader` command. The TTY layer streams child output into this pure state so
 * the dashboard never has to leave the alternate screen to show progress.
 */
export type ActivityStatus = "running" | "done" | "failed" | "cancelled";

export interface CommandActivity {
  title: string;
  status: ActivityStatus;
  lines: string[];
  /** Incomplete trailing stdout/stderr line carried across chunks. */
  partial: string;
  /** Final error line, when status is failed. */
  error: string | null;
  startedAt: number;
}

export const MAX_ACTIVITY_LINES = 400;
const MAX_ACTIVITY_LINE_CHARS = 8_192;

function capLine(line: string): string {
  return line.length > MAX_ACTIVITY_LINE_CHARS
    ? line.slice(-MAX_ACTIVITY_LINE_CHARS)
    : line;
}

export function startActivity(title: string): CommandActivity {
  return {
    title,
    status: "running",
    lines: [],
    partial: "",
    error: null,
    startedAt: Date.now(),
  };
}

/** Append raw child output, keeping only the most recent bounded lines. */
export function appendActivityOutput(
  activity: CommandActivity,
  chunk: string,
): CommandActivity {
  const text = activity.partial + stripVTControlCharacters(String(chunk)).replace(/\r/g, "");
  const parts = text.split("\n");
  const partial = capLine(parts.pop() ?? "");
  const lines = [...activity.lines, ...parts.map(capLine)].slice(-MAX_ACTIVITY_LINES);
  return { ...activity, lines, partial };
}

/** Append one complete line (used for `$ command` headers and notes). */
export function appendActivityLine(
  activity: CommandActivity,
  line: string,
): CommandActivity {
  const lines = [
    ...activity.lines,
    capLine(stripVTControlCharacters(line)),
  ].slice(-MAX_ACTIVITY_LINES);
  return { ...activity, lines };
}

/** Finish a run, flushing the partial line and recording an optional error. */
export function finishActivity(
  activity: CommandActivity,
  status: Exclude<ActivityStatus, "running">,
  error: string | null = null,
): CommandActivity {
  const lines =
    activity.partial === ""
      ? activity.lines
      : [...activity.lines, activity.partial].slice(-MAX_ACTIVITY_LINES);
  return {
    ...activity,
    status,
    lines,
    partial: "",
    error: error === null || error.trim() === "" ? null : error.trim(),
  };
}

const STATUS_TONE: Record<ActivityStatus, AccentTone> = {
  running: "cyan",
  done: "green",
  failed: "red",
  cancelled: "amber",
};

const STATUS_LABEL: Record<ActivityStatus, string> = {
  running: "RUNNING",
  done: "DONE",
  failed: "FAILED",
  cancelled: "CANCELLED",
};

/** Last complete output lines that fit in `height` rows. */
export function activityBodyLines(
  activity: CommandActivity,
  width: number,
  height: number,
): string[] {
  const visible = Math.max(0, Math.floor(height));
  if (visible === 0) return [];
  const all = [
    ...activity.lines,
    ...(activity.partial === "" ? [] : [activity.partial]),
    ...(activity.error === null ? [] : [activity.error]),
  ];
  return all.slice(-visible).map((line) => truncateAnsi(line, Math.max(0, width)));
}

function joinSides(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  const rightWidth = visibleLength(right);
  if (rightWidth >= width) return truncateAnsi(right, width);
  const leftWidth = Math.max(0, width - rightWidth - 1);
  const clipped = truncateAnsi(left, leftWidth).trimEnd();
  const gap = Math.max(1, width - visibleLength(clipped) - rightWidth);
  return fitAnsi(clipped + " ".repeat(gap) + right, width);
}

const BOX_MIN_WIDTH = 44;

/**
 * Centered modal rows for the running/finished command. Every returned line
 * is exactly `columns` visible cells, like the help overlay.
 */
export function activityOverlayLines(
  activity: CommandActivity,
  columns: number,
  rows: number,
): { top: number; lines: string[] } {
  const cols = Math.max(1, Math.floor(columns));
  const availableRows = Math.max(0, Math.floor(rows));
  if (availableRows === 0) return { top: 0, lines: [] };

  const widest = Math.max(
    visibleLength(activity.title) + 12,
    ...activity.lines.slice(-40).map((line) => visibleLength(line) + 4),
  );
  const wanted = Math.max(BOX_MIN_WIDTH, widest + 6);
  const boxWidth = Math.max(1, Math.min(cols, wanted));
  const innerWidth = Math.max(0, boxWidth - 4);
  // Border (2) + status row (1) + hint row (1) + at least one output row.
  const boxHeight = Math.max(5, Math.min(availableRows, 18));
  const outputHeight = Math.max(0, boxHeight - 2 - 2);
  const top = Math.max(0, Math.floor((availableRows - boxHeight) / 2));
  const left = Math.max(0, Math.floor((cols - boxWidth) / 2));

  const status = tonePill(` ${STATUS_LABEL[activity.status]} `, STATUS_TONE[activity.status]);
  const title = bold(truncateAnsi(activity.title, Math.max(0, innerWidth - visibleLength(STATUS_LABEL[activity.status]) - 5)));
  const statusRow = fitAnsi(`${status} ${title}`, innerWidth);
  const hint =
    activity.status === "running"
      ? dim("Esc cancel · output updates live")
      : dim("Enter or Esc close");
  const output = activityBodyLines(activity, innerWidth, outputHeight);
  const body: string[] = [statusRow, ...output];
  while (body.length < 1 + outputHeight) body.push(fitAnsi("", innerWidth));
  body.push(fitAnsi(hint, innerWidth));

  const titleLabel = " Command ";
  const titleVisible = Math.min(visibleLength(titleLabel), Math.max(0, boxWidth - 3));
  const boxTitle = truncateAnsi(titleLabel, titleVisible);
  const fill = Math.max(0, boxWidth - 3 - visibleLength(boxTitle));
  const box: string[] = [
    `╭─${boxTitle}${"─".repeat(fill)}╮`,
    ...body.map((line) => `│ ${fitAnsi(line, innerWidth)} │`),
    `╰${"─".repeat(Math.max(0, boxWidth - 2))}╯`,
  ].map((line) => padAnsi(truncateAnsi(line, boxWidth), boxWidth));

  const lines = box.map((line) => {
    const right = Math.max(0, cols - left - visibleLength(line));
    return fitAnsi(" ".repeat(left) + line + " ".repeat(right), cols);
  });
  return { top, lines };
}

/** Compose the activity modal over already-rendered dashboard rows. */
export function applyActivityOverlay(
  frame: readonly string[],
  columns: number,
  rows: number,
  activity: CommandActivity,
): string[] {
  const overlay = activityOverlayLines(activity, columns, rows);
  const out = frame.slice(0, rows);
  while (out.length < rows) out.push(fitAnsi("", columns));
  for (let index = 0; index < overlay.lines.length; index++) {
    const row = overlay.top + index;
    if (row < 0 || row >= rows) continue;
    out[row] = overlay.lines[index]!;
  }
  return out;
}

/** Footer model used by tests and the activity hint. */
export function activityHint(activity: CommandActivity): string {
  return activity.status === "running" ? "Esc cancel" : "Enter or Esc close";
}

/** Small helper for the activity title from a command argv. */
export function activityCommandLine(args: readonly string[]): string {
  return `$ fader ${args.join(" ")}`;
}
