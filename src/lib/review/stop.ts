import { stopAgent } from "../agent.ts";
import { killTreeLive, listProcessTable, pidsMatching } from "../proctree.ts";
import type { Task } from "../state.ts";
import { runShPathForRun } from "../trusted.ts";
import type { TaskWorkerRun } from "./workflow.ts";

export interface StopReviewRunOptions {
  /**
   * Close the run's pane when it is still live. Callers pass true for an
   * active review (running/starting) and false for a terminal run whose pane
   * id may have been recycled by the backend.
   */
  closePane?: boolean;
}

export interface StopReviewRunResult {
  /** True when the pane was still running and got interrupted/closed. */
  paneClosed: boolean;
  /** Process-tree roots (run.sh) that were swept. */
  processRoots: number;
  /** Processes still alive after the bounded sweep. */
  survivors: number;
  /** True when the process table or a sweep could not be inspected. */
  sweepFailed: boolean;
}

/**
 * Stop a review run's resources before a replacement launch: interrupt/close
 * its pane when still active, then sweep the run.sh process tree so orphaned
 * descendants cannot keep reviewing in parallel. Best-effort and bounded —
 * a failed sweep is reported, never thrown.
 */
export async function stopReviewRun(
  task: Task,
  run: TaskWorkerRun,
  opts: StopReviewRunOptions = {},
): Promise<StopReviewRunResult> {
  let paneClosed = false;
  const sessionId = run.sessionId ?? task.sessionId;
  const paneId = run.agentPaneId ?? task.agentPaneId;
  if (opts.closePane === true && sessionId && paneId) {
    try {
      paneClosed = await stopAgent({ ...task, sessionId, agentPaneId: paneId }, 1_500);
    } catch {
      // Pane may already be gone; the process sweep below is the backstop.
    }
  }

  let processRoots = 0;
  let survivors = 0;
  let sweepFailed = false;
  try {
    const table = await listProcessTable();
    const roots = pidsMatching(runShPathForRun(run.dir), table).filter((pid) => pid !== process.pid);
    processRoots = roots.length;
    for (const root of roots) {
      const result = await killTreeLive(root, { graceMs: 1_000, cleanupMs: 3_000 });
      if (!result) {
        sweepFailed = true;
        continue;
      }
      survivors += result.survived.length;
    }
  } catch {
    sweepFailed = true;
  }

  return { paneClosed, processRoots, survivors, sweepFailed };
}
