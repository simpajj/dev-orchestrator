import type { LiveSignals } from "../workers/live.ts";
import type { WorkerStatus } from "../workers/classify.ts";
import type { Task } from "../state.ts";
import { tonePill, type AccentTone } from "./ansi.ts";

/**
 * Compact, color-coded task state pills. Pure formatting: the rendering layer
 * only concatenates the returned strings. Pills always occupy one terminal
 * line and use the label with one leading and trailing space.
 */
export type PillId =
  | "NEEDS INPUT"
  | "PLAN"
  | "RUNNING"
  | "STARTING"
  | "STALLED"
  | "RUNAWAY"
  | "UNHEALTHY"
  | "BLOCKING"
  | "READY"
  | "MERGED"
  | "FAILED"
  | "INTERRUPTED"
  | "UNKNOWN"
  | "STOPPED"
  | "NEW";

export interface TaskPill {
  label: PillId;
  tone: AccentTone;
}

export interface PillTaskInput {
  task: Pick<Task, "status"> & {
    execution?: Pick<NonNullable<Task["execution"]>, "interventionRequired"> | null;
  };
  outcome?: WorkerStatus | null;
  live?: Pick<LiveSignals, "stalled" | "runaway"> | null;
  blockingFindings?: number;
}

/**
 * Pick the one badge that best describes the card's current state.
 * Running states keep their own badge (so the spinner remains meaningful);
 * blocking findings take over once the worker is no longer active.
 */
export function taskPill(entry: PillTaskInput): TaskPill {
  const { task, outcome, live } = entry;
  if (task.status === "needs_input") return { label: "NEEDS INPUT", tone: "magenta" };
  if (task.status === "awaiting_approval") return { label: "PLAN", tone: "cyan" };
  if (task.status === "running" || task.status === "starting") {
    if (live?.stalled === true) return { label: "STALLED", tone: "red" };
    if (live?.runaway === true) return { label: "RUNAWAY", tone: "amber" };
    if (task.execution?.interventionRequired === true) {
      return { label: "UNHEALTHY", tone: "red" };
    }
    return task.status === "starting"
      ? { label: "STARTING", tone: "cyan" }
      : { label: "RUNNING", tone: "cyan" };
  }
  if (task.status === "merged") return { label: "MERGED", tone: "green" };
  if ((entry.blockingFindings ?? 0) > 0) return { label: "BLOCKING", tone: "red" };
  if (outcome === "completed") return { label: "READY", tone: "green" };
  if (outcome === "failed") return { label: "FAILED", tone: "red" };
  if (outcome === "interrupted") return { label: "INTERRUPTED", tone: "amber" };
  if (outcome === "unknown") return { label: "UNKNOWN", tone: "amber" };
  if (task.execution?.interventionRequired === true) {
    return { label: "UNHEALTHY", tone: "red" };
  }
  if (task.status === "stopped") return { label: "STOPPED", tone: "neutral" };
  if (task.status === "new") return { label: "NEW", tone: "neutral" };
  return { label: "UNKNOWN", tone: "neutral" };
}

/**
 * Render a pill. Color terminals get a filled background + bold text; NO_COLOR
 * uses reverse + bold and emits no color SGR. `restoreBackground` is for the
 * selected card, whose highlight must continue after the pill closes its own
 * background.
 */
export function formatPill(pill: TaskPill, restoreBackground = false): string {
  return tonePill(` ${pill.label} `, pill.tone, restoreBackground);
}

/** Plain visible text, useful for width math and tests. */
export function pillText(pill: TaskPill): string {
  return ` ${pill.label} `;
}
