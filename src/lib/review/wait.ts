import { join } from "node:path";
import { latestWorkerRun, workerRunsOf, type Task } from "../state.ts";
import { readWorkerOutcome } from "../workers/store.ts";
import { safeReadFile } from "../trusted.ts";
import { awaitWorkerOutcome, type WorkflowDeps } from "./workflow.ts";

/** Same default as `fader wait` (commands/wait.ts). */
export const DEFAULT_REVIEW_WAIT_TIMEOUT_SECONDS = 1800;

export interface ReviewWaitOptions {
  /**
   * Ignore review runs before this index. `fader review --force/--retry`
   * launches a NEW review after an older run may already be recorded, so the
   * wait must not immediately return the old outcome.
   */
  minReviewRuns?: number;
}

export interface ReviewWaitResult {
  task?: Task;
  /** Latest review run considered by the wait (absent when none launched). */
  run?: NonNullable<Task["workers"]>[number];
  /** Execution status: completed/failed/interrupted/unknown/timeout, or the
   *  workflow status when no review run exists (pending/starting/…). */
  status: string;
  reason?: string;
  exitCode: number | null;
  /** Raw findings.md content; null when the file does not exist. */
  findingsText: string | null;
  timedOut: boolean;
}

function findingsTextOf(runDir: string | undefined): string | null {
  return runDir === undefined ? null : safeReadFile(join(runDir, "findings.md"));
}

/**
 * Block until the latest review worker exits (or the workflow reaches a
 * terminal review state), reusing awaitWorkerOutcome for the actual worker
 * wait. Polls while a review is starting/pending so force/retry launches are
 * covered without racing the detached supervisor.
 */
export async function waitForReview(
  taskId: string,
  timeoutSeconds: number,
  deps: WorkflowDeps,
  opts: ReviewWaitOptions = {},
): Promise<ReviewWaitResult> {
  const deadline = deps.now() + timeoutSeconds * 1000;
  const waitDeps: WorkflowDeps = { ...deps, deadline };
  const minRuns = opts.minReviewRuns ?? 0;

  for (;;) {
    const task = deps.loadTask(taskId);
    if (!task) {
      return { status: "unknown", exitCode: null, findingsText: null, timedOut: false };
    }
    const runs = workerRunsOf(task, "review");
    const run = runs.length > minRuns ? runs[runs.length - 1] : undefined;
    const workflowStatus = task.workflow?.reviewStatus;

    if (run) {
      const recorded = readWorkerOutcome(run.dir);
      const terminal = recorded !== null && recorded.status !== "unknown";
      if (terminal) {
        return {
          task,
          run,
          status: recorded.status,
          ...(recorded.reason !== undefined ? { reason: recorded.reason } : {}),
          exitCode: recorded.exitCode,
          findingsText: findingsTextOf(run.dir),
          timedOut: false,
        };
      }
      // A review run exists but has no classified outcome yet. If the
      // workflow says it is (or is about to be) live, wait on the worker.
      if (
        workflowStatus === "running" ||
        workflowStatus === "starting" ||
        workflowStatus === "pending" ||
        workflowStatus === undefined
      ) {
        const outcome = await awaitWorkerOutcome(task, "review", waitDeps);
        if (outcome?.status === "timeout") {
          return {
            task,
            run,
            status: task.workflow?.reviewStatus ?? "running",
            exitCode: null,
            findingsText: findingsTextOf(run.dir),
            timedOut: true,
          };
        }
        const fresh = deps.loadTask(taskId) ?? task;
        const freshRun = latestWorkerRun(fresh, "review") ?? run;
        return {
          task: fresh,
          run: freshRun,
          status: outcome?.status ?? "unknown",
          ...(outcome?.reason !== undefined ? { reason: outcome.reason } : {}),
          exitCode: outcome?.exitCode ?? null,
          findingsText: findingsTextOf(freshRun.dir),
          timedOut: false,
        };
      }
      return {
        task,
        run,
        status: recorded?.status ?? "unknown",
        ...(recorded?.reason !== undefined ? { reason: recorded.reason } : {}),
        exitCode: recorded?.exitCode ?? null,
        findingsText: findingsTextOf(run.dir),
        timedOut: false,
      };
    }

    if (workflowStatus === "done" || workflowStatus === "failed" || workflowStatus === "skipped") {
      return {
        task,
        status: workflowStatus === "done" ? "completed" : workflowStatus,
        exitCode: null,
        findingsText: null,
        timedOut: false,
      };
    }

    if (deps.now() >= deadline) {
      return {
        task,
        status: workflowStatus ?? "pending",
        exitCode: null,
        findingsText: null,
        timedOut: true,
      };
    }
    await deps.sleep(Math.min(250, Math.max(1, deadline - deps.now())));
  }
}
