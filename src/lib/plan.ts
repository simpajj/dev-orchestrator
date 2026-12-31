/**
 * Plan-first execution: high-risk tasks produce a reviewable plan before any
 * code is written.
 *
 * Flow:
 *   fader spawn <slug> --plan --prompt "..."
 *     → a plan-only worker runs in a read-only worktree (Seatbelt denies
 *       writes there) and its final response is the plan
 *     → the detached supervisor saves it to
 *       ~/.fader/projects/<repo-key>/plans/<task-id>.md and marks the task
 *       awaiting_approval — nothing is committed, nothing is implemented
 *   fader plan <slug> [--edit]   review / adjust the plan
 *   fader approve <slug>         spawn the implementation worker with the
 *                              (possibly edited) plan pinned to its prompt
 *
 * This module holds the shared prompt text, the extraction of the plan from
 * a run's captured event stream, the persistence of the plan file, and the
 * approval state transition — all as small pure-ish functions so the spawn
 * path, the detached supervisor and the tests share exactly one definition.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { mutateTaskIf, type Task } from "./state.ts";
import { safeReadFile } from "./trusted.ts";

/**
 * The plan-only instruction appended to the user's task prompt (in place of
 * the closing instruction). The read-only worktree is enforced by the
 * sandbox; the prompt tells the worker what is expected. The orchestrator
 * (not the worker) saves the plan: the worker's final response is captured
 * in events.jsonl and persisted supervisor-side, so the plan survives even
 * if the worker tries to write files (denied) instead of responding.
 */
export const PLANNING_INSTRUCTION = `PLAN-ONLY RUN — the worktree is READ-ONLY: do not create, modify, or
delete any file, and do not run state-changing commands. Investigate the
code, then respond with a concise Markdown implementation plan as your
FINAL message, using exactly these sections:

## Files to touch
## Key invariants
## Edge cases
## Risk notes

The orchestrator saves your final response verbatim as the plan for human
review — a human will decide whether and how to implement it separately.`;

/**
 * Prompt pinned on approval: the original task prompt, then the plan's full
 * text, then (composed by the normal spawn path) conventions and the closing
 * instruction. The heading makes the pinned section unambiguous in logs and
 * retries.
 */
export function approvedPrompt(rawPrompt: string, plan: string): string {
  return `${rawPrompt.trimEnd()}\n\n---\n\n## Approved plan (follow this exactly)\n\n${plan.trim()}\n`;
}

/**
 * Extract the plan from a completed planning run: the worker's last
 * assistant response. Walks the raw event stream and keeps the final
 * message_end with assistant text content (intermediate narration is
 * ignored — joining all messages would corrupt a multi-paragraph plan).
 * Null when the stream is missing or contains no assistant text — callers
 * must not write an empty plan file.
 */
export function extractFinalAssistantText(eventsPath: string): string | null {
  const text = safeReadFile(eventsPath);
  if (text === null) return null;
  let last: string | null = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let raw: { type?: string; message?: { role?: string; content?: unknown } };
    try {
      raw = JSON.parse(trimmed) as typeof raw;
    } catch {
      continue; // malformed line — ignore for extraction
    }
    if (raw.type !== "message_end" || raw.message?.role !== "assistant") continue;
    const content = raw.message.content;
    if (!Array.isArray(content)) continue;
    const textParts = content
      .filter((b): b is { type: string; text?: string } => typeof b === "object" && b !== null)
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string);
    if (textParts.length > 0) last = textParts.join("");
  }
  return last?.trim() || null;
}

/** Extract the plan from a completed planning run (the last assistant text). */
export function extractPlan(eventsPath: string): string | null {
  return extractFinalAssistantText(eventsPath);
}

export type FinalizePlanResult =
  | { ok: true; planFile: string }
  | { ok: false; reason: string };

/**
 * Supervisor-side finalization of a completed planning run: persist the
 * extracted plan and flip the task to awaiting_approval. Called before the
 * generic outcome recording so the status transition survives (outcome
 * recording only flips running/starting → stopped).
 *
 * Idempotent by CAS: the status transition applies only while the task is
 * still "running"; re-entry (restarted supervisor) finds awaiting_approval
 * and stops without rewriting the plan file.
 */
export function finalizePlan(
  repoRoot: string,
  taskId: string,
  planFile: string,
  eventsPath: string,
): FinalizePlanResult {
  const plan = extractPlan(eventsPath);
  if (!plan) return { ok: false, reason: `no plan found in the worker output (${eventsPath})` };
  mkdirSync(dirname(planFile), { recursive: true });
  writeFileSync(planFile, plan + "\n");
  const mutated = mutateTaskIf(
    repoRoot,
    taskId,
    (fresh) => fresh.status === "running" && fresh.plan?.file === planFile,
    (fresh) => {
      fresh.status = "awaiting_approval";
    },
  );
  if (!mutated) return { ok: false, reason: "task state changed concurrently — check fader status" };
  return { ok: true, planFile };
}

/**
 * The approval transition: out of awaiting_approval. Atomic CAS under the
 * state lock — concurrent approvals lose (the predicate requires an
 * unstamped awaiting_approval task). The transition completes when the
 * implementation launch (cmdSpawn) moves the task on to starting/running;
 * if that launch fails before any resource is created, the task is left
 * awaiting_approval with a stamp, and fader approve recovers it by passing
 * restamp (no worker could have started — the status never left
 * awaiting_approval).
 */
export function approveTask(repoRoot: string, taskId: string, opts?: { restamp?: boolean }): Task | null {
  return mutateTaskIf(
    repoRoot,
    taskId,
    (fresh) =>
      fresh.status === "awaiting_approval" &&
      fresh.plan !== undefined &&
      (opts?.restamp === true || !fresh.plan.approvedAt),
    (fresh) => {
      fresh.plan!.approvedAt = new Date().toISOString();
    },
  );
}
