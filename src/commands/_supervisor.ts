import { backendForTask } from "../lib/backends/index.ts";
import { findTaskAnywhere, upsertTask } from "../lib/state.ts";
import { notifyCompletion } from "../lib/notify.ts";
import {
  owningRootOf,
  awaitWorkerOutcome,
  runWorkflow,
  type WorkflowDeps,
  type WorkflowResult,
} from "../lib/review/workflow.ts";
import { launchReviewWorker } from "../lib/review/launch.ts";
import { killGatewayForTask } from "../lib/sandbox/gateway-proc.ts";

/**
 * Internal: detached workflow supervisor (spawned by dev spawn/start when
 * --review or sandboxing is active). Survives terminal closure and
 * orchestrator exit. Owns the task's gateway lifetime; exits when the
 * workflow reaches a terminal state (or, without a workflow, when the
 * implementation worker does).
 */
export async function cmdSupervisor(taskId: string): Promise<void> {
  const deps: WorkflowDeps = {
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.error(line), // stderr: invisible when detached, visible when run manually
    loadTask: (id) => findTaskAnywhere(id),
    save: (task) => upsertTask(owningRootOf(task), task),
    awaitWorkerExit: async (sessionId, paneId) => {
      const task = deps.loadTask(taskId);
      const backend = task ? backendForTask(task) : null;
      if (!backend) return { ok: false, exitCode: null };
      const r = await backend.wait(sessionId, paneId);
      if (r.kind === "exited") return { ok: true, exitCode: r.exitCode };
      if (r.kind === "timeout") return { ok: false, exitCode: null, timedOut: true };
      return { ok: false, exitCode: null };
    },
    launchReview: (task) => launchReviewWorker(task),
  };

  const task = findTaskAnywhere(taskId);
  if (!task) {
    killGatewayForTask({ id: taskId } as Parameters<typeof killGatewayForTask>[0]);
    return;
  }

  let result: WorkflowResult;
  if (!task.workflow) {
    // No workflow (plain sandboxed worker): watch the impl worker, record
    // its outcome, stop the gateway, exit.
    const outcome = await awaitWorkerOutcome(task, "implementation", deps);
    const fresh = findTaskAnywhere(taskId);
    if (fresh && outcome) {
      const runs = fresh.workers ?? [];
      for (let i = runs.length - 1; i >= 0; i--) {
        const w = runs[i]!;
        if ((w.role ?? "implementation") === "implementation") {
          if (outcome.status === "completed" || outcome.status === "failed" || outcome.status === "interrupted") {
            w.outcome = outcome.status;
            w.endedAt = new Date().toISOString();
          }
          break;
        }
      }
      fresh.workers = runs;
      if (fresh.status === "running" || fresh.status === "starting") fresh.status = "stopped";
      upsertTask(owningRootOf(fresh), fresh);
    }
    result = { stage: "implementation", implOutcome: outcome?.status ?? null, reviewOutcome: null, stopped: true };
  } else {
    result = await runWorkflow(taskId, deps);
  }

  const final = findTaskAnywhere(taskId);
  if (final) killGatewayForTask(final);
  console.error(
    `[workflow] ${taskId} terminal: stage=${result.stage} impl=${result.implOutcome} review=${result.reviewOutcome}`,
  );
  // Reviews are the one terminal state nothing else announces (watch drops
  // a task after implementation completes; wait only sees what it waits
  // for). Implementation outcomes are covered by watch/wait notifications;
  // skip those here to avoid duplicates when both are running.
  if (result.reviewOutcome) {
    notifyCompletion(taskId, `review ${result.reviewOutcome}`);
  }
}
