import type { Task } from "../state.ts";
import type { LiveSignals } from "../workers/live.ts";
import type { WorkerStatus } from "../workers/classify.ts";
import { isChallengeFixable, type DashboardEntry } from "./model.ts";
import {
  accentText,
  bold,
  dim,
  fitAnsi,
  tonePill,
  type AccentTone,
} from "./ansi.ts";

/**
 * Pure "next action" resolution for the selected task.
 *
 * The dashboard promises one clear next step, not a menu. This module owns
 * the priority order so the preview CTA banner, the dynamic footer and the
 * unit tests agree on which keys matter right now. No TTY access.
 */
export type CtaId =
  | "needs_input"
  | "awaiting_approval"
  | "blocking_findings"
  | "challenge_fix"
  | "recover"
  | "running"
  | "completed"
  | "merged"
  | "idle";

export interface CtaAction {
  /** Key accepted by the dashboard (case-sensitive). */
  key: string;
  /** Short human label used in the CTA strip and help overlay. */
  label: string;
}

export interface TaskCta {
  id: CtaId;
  /** High-contrast headline, e.g. NEEDS INPUT or 2 BLOCKING FINDINGS. */
  label: string;
  /** Accent shared by the banner pill and recommended footer keys. */
  accent: AccentTone;
  /** Ordered recommendations; the first one or two drive footer emphasis. */
  actions: CtaAction[];
  /** Number of blocking review findings that produced this CTA (0 when none). */
  blockingFindings: number;
  /** Derived presentation status, useful for status notices/tests. */
  status: string;
}

/**
 * Task plus the evidence the dashboard already loaded. A plain `Task` is a
 * valid input (signals default to "none"), which keeps the helper usable by
 * callers that only have persisted state.
 */
export type CtaStatus =
  | Task["status"]
  | "completed"
  | "failed"
  | "stalled"
  | "interrupted"
  | "unknown"
  | "unhealthy"
  | "runaway";

export interface CtaTaskInput {
  status: CtaStatus;
  outcome?: WorkerStatus | null;
  live?: Pick<LiveSignals, "stalled" | "runaway"> | null;
  blockingFindings?: number;
  execution?: Pick<NonNullable<Task["execution"]>, "interventionRequired"> | null;
  /** Latest adversarial challenge verdict (`broken`/`weak_tests` need fixing). */
  challenge?: Pick<NonNullable<Task["challenge"]>, "verdict"> | null;
}

/** Dashboard-entry-shaped input, accepted for caller convenience. */
export interface CtaEntryInput {
  task: CtaTaskInput;
  outcome?: WorkerStatus | null;
  live?: Pick<LiveSignals, "stalled" | "runaway"> | null;
  blockingFindings?: number;
  /** Latest challenge evidence, overriding the task record when supplied. */
  challenge?: Pick<NonNullable<Task["challenge"]>, "verdict"> | null;
}

function normalizeInput(input: CtaTaskInput | CtaEntryInput): CtaTaskInput {
  if ("task" in input && input.task !== null && typeof input.task === "object") {
    return {
      ...input.task,
      outcome: input.outcome ?? input.task.outcome,
      live: input.live ?? input.task.live,
      blockingFindings: input.blockingFindings ?? input.task.blockingFindings,
      challenge: input.challenge ?? input.task.challenge,
    };
  }
  return input as CtaTaskInput;
}

const UPPER_STATUS: Record<string, string> = {
  needs_input: "NEEDS INPUT",
  awaiting_approval: "PLAN READY",
  starting: "STARTING",
  running: "RUNNING",
  stopped: "STOPPED",
  new: "NEW",
  merged: "MERGED",
  stalled: "STALLED",
  runaway: "RUNAWAY",
  failed: "FAILED",
  interrupted: "INTERRUPTED",
  unhealthy: "UNHEALTHY",
  unknown: "UNKNOWN",
  completed: "COMPLETED",
};

function statusLabel(status: string): string {
  return UPPER_STATUS[status] ?? status.replace(/_/g, " ").toUpperCase();
}

function normalizeBlocking(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function cta(
  id: CtaId,
  label: string,
  accent: AccentTone,
  actions: CtaAction[],
  blockingFindings: number,
  status: string,
): TaskCta {
  return { id, label, accent, actions, blockingFindings, status };
}

/**
 * Resolve the single highest-priority next state for a task.
 *
 * Priority (highest first): needs input → plan approval → merged → blocking
 * findings → stalled/failed/interrupted/unhealthy → running → challenge fix
 * → cleanly completed → new/stopped. Blocking findings deliberately outrank
 * a plain completed state: merging would ship known blockers. A broken/weak
 * challenge outranks a clean completed state for the same reason — the
 * adversarial run proved the tests do not protect the change — while an
 * active or failed worker still owns the next action.
 */
export function resolveTaskCta(source: CtaTaskInput | CtaEntryInput): TaskCta {
  const task = normalizeInput(source);
  const blocking = normalizeBlocking(task.blockingFindings);
  const directStatus = task.status as string;
  const outcome = task.outcome ?? null;
  const live = task.live ?? null;

  if (task.status === "needs_input") {
    return cta(
      "needs_input",
      "NEEDS INPUT",
      "magenta",
      [{ key: "A", label: "Answer" }],
      blocking,
      "needs_input",
    );
  }

  if (task.status === "awaiting_approval") {
    return cta(
      "awaiting_approval",
      "PLAN READY",
      "cyan",
      [
        { key: "p", label: "Edit plan" },
        { key: "P", label: "Approve & run" },
      ],
      blocking,
      "awaiting_approval",
    );
  }

  if (task.status === "merged") {
    return cta(
      "merged",
      "MERGED",
      "green",
      [
        { key: "w", label: "Walkthrough" },
        { key: "c", label: "Clean" },
      ],
      0,
      "merged",
    );
  }

  if (blocking > 0) {
    return cta(
      "blocking_findings",
      `${blocking} BLOCKING FINDINGS`,
      "red",
      [
        { key: "f", label: "Fix findings" },
        { key: "3", label: "Review" },
      ],
      blocking,
      "blocking",
    );
  }

  if (directStatus === "stalled" || directStatus === "runaway") {
    return cta(
      "recover",
      statusLabel(directStatus),
      "amber",
      [
        { key: "r", label: "Retry" },
        { key: "a", label: "Attach" },
        { key: "c", label: "Clean" },
      ],
      0,
      directStatus,
    );
  }
  if (directStatus === "failed" || directStatus === "interrupted" || directStatus === "unknown") {
    return cta(
      "recover",
      statusLabel(directStatus),
      directStatus === "failed" ? "red" : "amber",
      [
        { key: "r", label: "Retry" },
        { key: "a", label: "Attach" },
        { key: "c", label: "Clean" },
      ],
      0,
      directStatus,
    );
  }
  if (directStatus === "unhealthy") {
    return cta(
      "recover",
      "UNHEALTHY",
      "red",
      [
        { key: "r", label: "Retry" },
        { key: "a", label: "Attach" },
        { key: "c", label: "Clean" },
      ],
      0,
      "unhealthy",
    );
  }

  if (task.status === "running" || task.status === "starting") {
    if (live?.stalled === true) {
      return cta(
        "recover",
        "STALLED",
        "amber",
        [
          { key: "r", label: "Retry" },
          { key: "a", label: "Attach" },
          { key: "c", label: "Clean" },
        ],
        0,
        "stalled",
      );
    }
    if (task.execution?.interventionRequired === true) {
      return cta(
        "recover",
        "UNHEALTHY",
        "red",
        [
          { key: "r", label: "Retry" },
          { key: "a", label: "Attach" },
          { key: "c", label: "Clean" },
        ],
        0,
        "unhealthy",
      );
    }
    return cta(
      "running",
      "RUNNING",
      "cyan",
      [
        { key: "a", label: "Attach" },
        { key: "s", label: "Stop" },
      ],
      0,
      task.status === "starting" ? "starting" : "running",
    );
  }

  if (task.execution?.interventionRequired === true) {
    return cta(
      "recover",
      "UNHEALTHY",
      "red",
      [
        { key: "r", label: "Retry" },
        { key: "a", label: "Attach" },
        { key: "c", label: "Clean" },
      ],
      0,
      "unhealthy",
    );
  }

  if (outcome === "failed") {
    return cta(
      "recover",
      "FAILED",
      "red",
      [
        { key: "r", label: "Retry" },
        { key: "a", label: "Attach" },
        { key: "c", label: "Clean" },
      ],
      0,
      "failed",
    );
  }
  if (outcome === "interrupted") {
    return cta(
      "recover",
      "INTERRUPTED",
      "amber",
      [
        { key: "r", label: "Retry" },
        { key: "a", label: "Attach" },
        { key: "c", label: "Clean" },
      ],
      0,
      "interrupted",
    );
  }
  if (outcome === "unknown") {
    return cta(
      "recover",
      "UNKNOWN",
      "amber",
      [
        { key: "r", label: "Retry" },
        { key: "a", label: "Attach" },
        { key: "c", label: "Clean" },
      ],
      0,
      "unknown",
    );
  }

  if (isChallengeFixable(task.challenge ?? null)) {
    const verdict = task.challenge!.verdict;
    return cta(
      "challenge_fix",
      verdict === "broken" ? "CHALLENGE BROKEN" : "WEAK TESTS",
      verdict === "broken" ? "red" : "amber",
      [{ key: "f", label: "Fix challenge" }],
      blocking,
      "challenge",
    );
  }

  if (directStatus === "completed") {
    return cta(
      "completed",
      "READY TO MERGE",
      "green",
      [
        { key: "m", label: "Merge" },
        { key: "w", label: "Walkthrough" },
        { key: "c", label: "Clean" },
      ],
      0,
      "completed",
    );
  }

  if (outcome === "completed") {
    return cta(
      "completed",
      "READY TO MERGE",
      "green",
      [
        { key: "m", label: "Merge" },
        { key: "w", label: "Walkthrough" },
        { key: "c", label: "Clean" },
      ],
      0,
      "completed",
    );
  }

  const status = task.status === "stopped" ? "stopped" : task.status === "new" ? "new" : task.status;
  return cta(
    "idle",
    statusLabel(status),
    "neutral",
    [
      { key: "s", label: "Start" },
      { key: "a", label: "Attach" },
      { key: "c", label: "Clean" },
    ],
    0,
    status,
  );
}

/** Convenience for the dashboard's loaded entry (task + derived evidence). */
export function ctaForEntry(
  entry: Pick<DashboardEntry, "task" | "outcome" | "live" | "blockingFindings">,
): TaskCta {
  return resolveTaskCta({
    ...entry.task,
    outcome: entry.outcome,
    live: entry.live,
    blockingFindings: entry.blockingFindings,
  });
}

/** The one or two keys the footer should emphasize for this CTA. */
export function primaryCtaKeys(cta: TaskCta): string[] {
  return cta.actions.slice(0, 2).map((action) => action.key);
}

/**
 * Single-line action strip shown directly beneath the preview tab divider.
 * Includes the label pill and every recommended keybinding; truncation is
 * ANSI-aware so the strip can never bleed into the pane border.
 */
export function formatCtaBanner(cta: TaskCta | null, width: number): string {
  if (width <= 0) return "";
  if (cta === null) return fitAnsi(dim("No task selected"), width);

  const label = tonePill(` ${cta.label} `, cta.accent);
  const actions = cta.actions.map(
    (action) => `${accentText(bold(`[${action.key}]`), cta.accent)} ${dim(action.label)}`,
  );
  return fitAnsi([label, ...actions].join("  "), width);
}
