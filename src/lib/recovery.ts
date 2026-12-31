/**
 * Recovery planning — the bounded escalation ladder (spec §8), as a pure
 * function the supervisor executes. Decisions are deterministic from
 * (decision, history, config); the supervisor only performs side effects.
 *
 * Ladder:
 *   first detected loop      → warn (extension steers; not a recovery)
 *   persistent loop          → fresh-context recovery, same model
 *   language corruption      → discard response, recover (fresh session)
 *   command timeout          → supervise + clean up; report or recover
 *   repeated convention      → intervene; recover if persistent
 *   second recovery failure  → escalate to fallback model
 *   fallback failure         → stop, report intervention required
 *
 * Budget is bounded by config: maxAttempts caps recoveries regardless of
 * how many recover decisions fire; maxEscalations caps model swaps. The
 * ladder never silently consumes unlimited budget.
 */

import type { MonitorEventKind } from "./monitor/types.ts";

export interface RecoveryConfig {
  enabled: boolean;
  maxAttempts: number;
  maxEscalations: number;
  /** Model for escalated recoveries (null → never escalate, give up). */
  fallbackModel: string | null;
  fallbackThinking: string | null;
  /**
   * How many times `fader retry <slug> --from-review` may feed review findings
   * back into the worker for one task. Bounds the review → fix → re-review
   * loop so it cannot spin forever. Default 2.
   */
  maxReviewFixAttempts: number;
}

export const DEFAULT_RECOVERY_CONFIG: RecoveryConfig = {
  enabled: true,
  maxAttempts: 1,
  maxEscalations: 1,
  fallbackModel: null,
  fallbackThinking: null,
  maxReviewFixAttempts: 2,
};

export interface RecoveryHistory {
  /** Fresh-context recoveries already performed for this worker lineage. */
  attempts: number;
  /** Model escalations already performed. */
  escalations: number;
  /** Outcomes of past recoveries in order ("failed" when the run after a
   *  recovery did not complete). */
  pastRecoveryOutcomes: Array<"completed" | "failed" | "interrupted" | "unknown">;
  /** True when the current run is itself a recovery run. */
  currentRunIsRecovery: boolean;
}

export type RecoveryPlan =
  | {
      action: "recover";
      /** 1-based attempt number for this recovery. */
      attempt: number;
      /** Whether this recovery should launch with the fallback model. */
      escalate: boolean;
      model: string | null;
      thinking: string | null;
    }
  | { action: "give-up"; reason: string };

/** Decisions that warrant fresh-context recovery when they persist. */
const RECOVERABLE: ReadonlySet<MonitorEventKind> = new Set([
  "loop-recover",
  "no-progress-recover",
  "language-recover",
]);

export function isRecoverableKind(kind: MonitorEventKind): boolean {
  return RECOVERABLE.has(kind);
}

/**
 * Decide what to do about a recover decision, given history and config.
 * Pure: no I/O, no state mutation.
 */
export function planRecovery(
  kind: MonitorEventKind,
  reason: string,
  history: RecoveryHistory,
  config: RecoveryConfig,
): RecoveryPlan {
  if (!config.enabled || !isRecoverableKind(kind)) {
    return { action: "give-up", reason: `recovery disabled or decision not recoverable (${kind})` };
  }
  const failedRecoveries = history.pastRecoveryOutcomes.filter((o) => o !== "completed").length;

  // Every recovery slot must have a remaining budget line: attempts cap
  // total fresh-context recoveries.
  const attempt = history.attempts + 1;
  if (attempt > config.maxAttempts) {
    return { action: "give-up", reason: `maximum recovery attempts reached (${config.maxAttempts})` };
  }

  // Escalate to the fallback model when a previous recovery already failed
  // (the ladder's "second recovery failure" rung) — budget-capped.
  const shouldEscalate = failedRecoveries >= 1 || (history.currentRunIsRecovery && history.pastRecoveryOutcomes.length >= 1);
  if (shouldEscalate) {
    if (history.escalations >= config.maxEscalations) {
      return { action: "give-up", reason: `maximum model escalations reached (${config.maxEscalations})` };
    }
    if (!config.fallbackModel) {
      return { action: "give-up", reason: "recovery already failed once and no fallback model is configured" };
    }
    return {
      action: "recover",
      attempt,
      escalate: true,
      model: config.fallbackModel,
      thinking: config.fallbackThinking,
    };
  }

  return { action: "recover", attempt, escalate: false, model: null, thinking: null };
}

// --- recovery prompt -----------------------------------------------------------

export interface RecoveryPromptInput {
  taskId: string;
  issue?: string;
  /** Original task prompt (verbatim). */
  prompt: string;
  /** Deterministic checkpoint (JSON) content, when written. */
  checkpointSummary?: string;
  /** Model-authored progress report (handoff.md), when captured. */
  handoff?: string;
  /** Why the previous execution was replaced. */
  reason: string;
  /** Baseline ref the branch forked from (for the diff instruction). */
  base?: string;
}

/**
 * The fresh-context recovery prompt (spec §7). The new agent starts with
 * no conversation memory; this prompt + the worktree are all it gets.
 */
export function buildRecoveryPrompt(input: RecoveryPromptInput): string {
  const issueLine = input.issue ? `Linear issue: ${input.issue}\n` : "";
  const handoffSection = input.handoff?.trim()
    ? `\n---\n\n## Progress report from the previous worker\n\n${input.handoff.trim()}\n`
    : "";
  const checkpointSection = input.checkpointSummary?.trim()
    ? `\n---\n\n## Harness checkpoint (observed evidence)\n\n\`\`\`json\n${input.checkpointSummary.trim()}\n\`\`\`\n`
    : "";
  return `You are taking over a task from a previous worker whose session was replaced (reason: ${input.reason}). Continue the work — do NOT restart the task.

---
Original task
---

${input.prompt}

${issueLine}---
How to continue (read carefully)
---

1. BEFORE changing anything, inspect the current state: run \`git status\` and \`git diff${
    input.base ? ` ${input.base}` : ""
  }\` (plus \`git log --oneline -5\`). The previous worker left uncommitted and/or committed work in place. Understand what it accomplished.
2. Verify existing work first — run the repository's own tests/commands for the parts already written — before deciding what remains.
3. Do NOT repeat previously unsuccessful approaches. The checkpoint below lists the commands and files the previous worker used and where they failed.
4. Continue from the CURRENT repository state. Never discard the worktree, never reset or clean the branch, never run \`git checkout .\` or \`git reset --hard\`.
5. Follow the repository's established development and verification commands (package.json scripts, AGENTS.md, Makefile) — never reconstruct tool invocations yourself.
6. When you have finished, commit your work following your commit-message conventions (they are part of your instructions). Do not push.
${handoffSection}${checkpointSection}`;
}
