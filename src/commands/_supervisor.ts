import { backendForTask } from "../lib/backends/index.ts";
import { findTaskAnywhere, latestWorkerRun, upsertTask } from "../lib/state.ts";
import { finalizePlan } from "../lib/plan.ts";
import { finalizeReport } from "../lib/report.ts";
import { loadConfig } from "../lib/config.ts";
import { notifyCompletion } from "../lib/notify.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  awaitWorkerOutcome,
  runWorkflow,
  owningRootOf as workflowOwningRootOf,
  type WorkflowDeps,
  type WorkflowResult,
} from "../lib/review/workflow.ts";
import { launchReviewWorker } from "../lib/review/launch.ts";
import { killGatewayForTask } from "../lib/sandbox/gateway-proc.ts";
import {
  superviseImplRun,
  owningRootOf,
  type SuperviseDeps,
  type SuperviseResult,
} from "../lib/execution/supervise.ts";
import { descendantsOf, killPids, listProcessTable, pidsMatching } from "../lib/proctree.ts";
import type { GitEvidence } from "../lib/monitor/handoff.ts";
import { eventsPathForRun, runShPathForRun } from "../lib/trusted.ts";
import { runAutoChallenge } from "../lib/challenge/run.ts";

const run = promisify(execFile);

/**
 * Internal: detached workflow supervisor (spawned by fader spawn/start when
 * --review or sandboxing is active — and, since execution monitoring, for
 * every headless worker). Survives terminal closure and orchestrator exit.
 * Owns the task's gateway lifetime, records worker outcomes, and — since
 * execution monitoring — watches the worker's event stream for loops,
 * language drift and stalled commands, enforcing the recovery ladder
 * (lib/execution/supervise.ts) outside the agent.
 */
export async function cmdSupervisor(taskId: string): Promise<void> {
  const deps = await buildSuperviseDeps(taskId);

  const task = findTaskAnywhere(taskId);
  if (!task) {
    killGatewayForTask({ id: taskId } as Parameters<typeof killGatewayForTask>[0]);
    return;
  }

  let result: WorkflowResult;
  if (!task.workflow) {
    // No workflow (plain worker): supervise the implementation run —
    // monitoring, backstops, recovery — then record the outcome and stop
    // the gateway.
    const outcome = await superviseImplRun(taskId, deps);
    // Plan-only runs: persist the plan and mark the task awaiting_approval
    // before outcome recording flips running → stopped (finalizePlan's CAS
    // only applies while the task is still running).
    await finalizePlanIfRequested(taskId, deps, outcome.status);
    recordOutcome(taskId, outcome, deps);
    if (outcome.status === "completed") {
      await runAutoChallenge(taskId, deps.log);
    }
    result = { stage: "implementation", implOutcome: outcome.status, reviewOutcome: null, stopped: true };
  } else {
    result = await runWorkflow(taskId, await buildWorkflowDeps(taskId));
  }

  // Read-only runs: save the final assistant response as the task report.
  // This runs for both plain workers and review-enabled workflows.
  await finalizeReportIfRequested(taskId, deps, result.implOutcome ?? "unknown");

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

/** Record a supervise outcome on the latest implementation run (idempotent). */
function recordOutcome(taskId: string, outcome: SuperviseResult, deps: SuperviseDeps): void {
  const task = findTaskAnywhere(taskId);
  if (!task) return;
  const runs = task.workers ?? [];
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
  task.workers = runs;
  if (task.status === "running" || task.status === "starting" || task.status === "needs_input") {
    task.status = "stopped";
  }
  delete task.needsInput;
  upsertTask(workflowOwningRootOf(task), task);
  void deps;
}

/**
 * Plan-only runs (fader spawn --plan): on a completed run, save the worker's
 * final response as the plan and mark the task awaiting_approval. A failed,
 * interrupted or unknown outcome leaves the task as-is — fader retry re-runs
 * the planning worker. Idempotent: finalizePlan's CAS only applies while the
 * task is still running, so supervisor re-entry cannot rewrite history.
 */
async function finalizePlanIfRequested(taskId: string, deps: SuperviseDeps, outcome: string): Promise<void> {
  try {
    const task = deps.loadTask(taskId);
    const run = task ? latestWorkerRun(task, "implementation") : undefined;
    if (!task || !run?.planOf) return;
    if (outcome !== "completed") {
      deps.log(`[workflow] ${taskId}: planning run ${outcome} — no plan saved; fader retry re-runs it`);
      return;
    }
    const owning = owningRootOf(task);
    const result = finalizePlan(owning, taskId, run.planOf, eventsPathForRun(run.dir));
    if (result.ok) {
      deps.log(`[workflow] ${taskId}: plan saved to ${result.planFile} — awaiting approval (fader approve ${taskId})`);
    } else {
      deps.log(`[workflow] ${taskId}: plan not saved — ${result.reason}`);
    }
  } catch (err) {
    deps.log(`[workflow] ${taskId}: plan finalization failed — ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Read-only runs (fader spawn --read-only / profile readOnly: true): on a
 * completed run, save the worker's final response as reports/<task-id>.md.
 * Failed/interrupted/unknown runs leave any previous report untouched;
 * fader retry re-runs them read-only. Idempotent.
 */
async function finalizeReportIfRequested(taskId: string, deps: SuperviseDeps, outcome: string): Promise<void> {
  try {
    const task = deps.loadTask(taskId);
    const run = task ? latestWorkerRun(task, "implementation") : undefined;
    if (!task || !run?.reportOf) return;
    if (outcome !== "completed") {
      deps.log(`[workflow] ${taskId}: read-only run ${outcome} — no report saved; fader retry re-runs it`);
      return;
    }
    const result = finalizeReport(run.reportOf, eventsPathForRun(run.dir));
    if (result.ok) {
      deps.log(`[workflow] ${taskId}: report saved to ${result.reportFile}`);
    } else {
      deps.log(`[workflow] ${taskId}: report not saved — ${result.reason}`);
    }
  } catch (err) {
    deps.log(`[workflow] ${taskId}: report finalization failed — ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Build the injected dependency set for the execution supervisor. */
export async function buildSuperviseDeps(taskId: string): Promise<SuperviseDeps> {
  const deps: SuperviseDeps = {
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.error(line),
    loadTask: (id) => findTaskAnywhere(id),
    save: (task) => upsertTask(owningRootOf(task), task),
    awaitWorkerExit: async (sessionId, paneId, seconds) => {
      const task = deps.loadTask(taskId);
      const backend = task ? backendForTask(task) : null;
      if (!backend) return { kind: "failed", exitCode: null };
      const r = await backend.wait(sessionId, paneId, seconds);
      if (r.kind === "exited") return { kind: "exited", exitCode: r.exitCode };
      if (r.kind === "timeout") return { kind: "timeout", exitCode: null };
      return { kind: "failed", exitCode: null };
    },
    closePane: async (sessionId, paneId) => {
      const task = deps.loadTask(taskId);
      if (!task) return;
      const backend = backendForTask(task);
      await backend.close(sessionId, paneId);
    },
    relaunchInSession: async (task, fallbackRepoRoot, args, label) => {
      const { relaunchInSession } = await import("../lib/tasks.ts");
      return relaunchInSession(task, fallbackRepoRoot, args, label);
    },
    loadConfig: () => loadConfig(),
    gitEvidence: async (worktree, base): Promise<GitEvidence> => {
      // Read-only git evidence, bounded; a missing worktree or failed git
      // is "no evidence", never a recovery blocker.
      let status = "";
      let diffStat = "";
      try {
        status = (await run("git", ["-C", worktree, "status", "--porcelain"], { timeout: 10_000 })).stdout;
      } catch {
        status = "";
      }
      try {
        const args = ["-C", worktree, "diff", "--stat"];
        if (base) args.push(base);
        const out = await run("git", args, { timeout: 15_000 });
        const lines = out.stdout.split("\n");
        diffStat = lines.slice(-12).join("\n");
      } catch {
        diffStat = "";
      }
      return { status, diffStat, hasUncommittedChanges: status.trim().length > 0 };
    },
    findRunPid: async (runDir) => {
      try {
        const table = await listProcessTable();
        const marker = runShPathForRun(runDir);
        const pids = pidsMatching(marker, table).filter((pid) => pid !== process.pid);
        return pids.length > 0 ? pids[0]! : null;
      } catch {
        return null;
      }
    },
    findPiPid: async (runShPid) => {
      try {
        const table = await listProcessTable();
        const candidates = descendantsOf(runShPid, table).filter((pid) => {
          const row = table.find((r) => r.pid === pid);
          return row !== undefined && row.command.includes("--mode json");
        });
        return candidates.length > 0 ? candidates[0]! : null;
      } catch {
        return null;
      }
    },
    killPids: (pids) => killPids(pids, { graceMs: 2_000, cleanupMs: 5_000 }),
    listDescendants: async (pid) => {
      try {
        const table = await listProcessTable();
        return descendantsOf(pid, table);
      } catch {
        return [];
      }
    },
    notify: (id, message) => notifyCompletion(id, message),
  };
  return deps;
}

/** WorkflowDeps with execution monitoring wired into the impl stage. */
export async function buildWorkflowDeps(taskId: string): Promise<WorkflowDeps> {
  const supervise = await buildSuperviseDeps(taskId);
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.error(line),
    loadTask: (id) => findTaskAnywhere(id),
    save: (task) => upsertTask(owningRootOf(task), task),
    awaitWorkerExit: async (sessionId, paneId) => {
      const task = findTaskAnywhere(taskId);
      const backend = task ? backendForTask(task) : null;
      if (!backend) return { ok: false, exitCode: null };
      const r = await backend.wait(sessionId, paneId);
      if (r.kind === "exited") return { ok: true, exitCode: r.exitCode };
      if (r.kind === "timeout") return { ok: false, exitCode: null, timedOut: true };
      return { ok: false, exitCode: null };
    },
    launchReview: (task) => launchReviewWorker(task),
    monitorImpl: async (id) => {
      const result = await superviseImplRun(id, supervise);
      if (result.status === "unknown" && !result.summary) return null;
      return { status: result.status, reason: result.reason };
    },
    runAdversarial: (id) => runAutoChallenge(id, (line) => console.error(line)),
  };
}
