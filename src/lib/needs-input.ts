/**
 * Task-state transitions for model-initiated human escalation.
 *
 * The worker extension writes the IPC request into its run dir; the detached
 * supervisor calls markTaskNeedsInput() to persist the question and flip the
 * task to `needs_input`. `fader answer` calls deliverHumanInputAnswer() under
 * the same state lock: it writes the answer file first (so the blocked tool
 * can resume) and then clears needsInput + restores `running`.
 */

import { writeHumanInputAnswer, type HumanInputRequest } from "./human-input.ts";
import { mutateTaskIf, type Task, type WorkerRole } from "./state.ts";

/** Persist the pending question and transition the task to needs_input. */
export function markTaskNeedsInput(
  repoRoot: string,
  taskId: string,
  request: HumanInputRequest,
  runDir: string,
  role?: WorkerRole,
): Task | null {
  return mutateTaskIf(
    repoRoot,
    taskId,
    // A worker can ask while running/starting (and a restarted supervisor
    // may observe an already-marked task for the same request). Never
    // resurrect a stopped/merged task from a stale request file.
    (fresh) =>
      fresh.status === "running" ||
      fresh.status === "starting" ||
      (fresh.status === "needs_input" && fresh.needsInput?.requestId === request.requestId),
    (fresh) => {
      fresh.status = "needs_input";
      fresh.needsInput = {
        ...request,
        runDir,
        ...(role !== undefined ? { role } : {}),
      };
    },
  );
}

/**
 * Clear a pending question and resume the worker. Used when an answer was
 * delivered (normal path), or when a request disappeared without an answer
 * (tool cancellation / worker teardown). Keeps `running` only when the
 * worker still has a live session and pane.
 */
export function clearTaskNeedsInput(repoRoot: string, taskId: string): Task | null {
  return mutateTaskIf(
    repoRoot,
    taskId,
    (fresh) => fresh.status === "needs_input" || fresh.needsInput !== undefined,
    (fresh) => {
      delete fresh.needsInput;
      fresh.status = fresh.sessionId && fresh.agentPaneId ? "running" : "stopped";
    },
  );
}

export interface DeliveredAnswer {
  task: Task;
  runDir: string;
}

/**
 * Deliver an answer to a waiting worker. The answer file is written inside
 * the state-lock mutation so the run directory and request id can never come
 * from a stale read. Returns null when the task is no longer waiting.
 */
export function deliverHumanInputAnswer(
  repoRoot: string,
  taskId: string,
  response: string,
): DeliveredAnswer | null {
  let runDir: string | null = null;
  const updated = mutateTaskIf(
    repoRoot,
    taskId,
    (fresh) => fresh.needsInput !== undefined,
    (fresh) => {
      const pending = fresh.needsInput!;
      writeHumanInputAnswer(pending.runDir, {
        requestId: pending.requestId,
        response,
        answeredAt: new Date().toISOString(),
      });
      runDir = pending.runDir;
      delete fresh.needsInput;
      fresh.status = fresh.sessionId && fresh.agentPaneId ? "running" : "stopped";
    },
  );
  return updated && runDir !== null ? { task: updated, runDir } : null;
}
