import { repoRootFrom } from "../lib/git.ts";
import { backendForTask } from "../lib/backends/index.ts";
import { findTaskAnywhere, resolveTask, resolutionError, reposOf, upsertTask, type Task } from "../lib/state.ts";
import { attachPiSession, latestWorkerDir, readWorkerOutcome } from "../lib/workers/store.ts";
import { liveSignals, describeSignals } from "../lib/workers/live.ts";
import { notifyCompletion } from "../lib/notify.ts";
import { owningRootOf, runWorkflow } from "../lib/review/workflow.ts";
import { launchReviewWorker } from "../lib/review/launch.ts";
import { pollUntilExit } from "../lib/watch.ts";
import { DEFAULT_REVIEW_WAIT_TIMEOUT_SECONDS } from "../lib/review/wait.ts";
import { fail, info } from "../lib/ui.ts";
import { eventsPathForRun } from "../lib/trusted.ts";

export interface WaitOptions {
  slug: string;
  timeoutSeconds: number;
  /** Stop after the implementation worker; don't wait for the review. */
  implOnly?: boolean;
}

/** Default wait budget, shared with `fader review --wait`. */
export const DEFAULT_WAIT_TIMEOUT_SECONDS = DEFAULT_REVIEW_WAIT_TIMEOUT_SECONDS;

/** fader wait: event-driven via a backend wait, with bounded polling fallback. */
export async function cmdWait(opts: WaitOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { repoRoot, task } = resolution;
  if (!task.sessionId || !task.agentPaneId) fail(`task "${opts.slug}" not started`);

  const repos = reposOf(task, repoRoot);
  const primaryRoot = repos[0]!.repoRoot;
  const backend = backendForTask(task);

  info(`Waiting for worker ${task.id} (timeout ${opts.timeoutSeconds}s) ...`);
  if (task.status === "needs_input" && task.needsInput) {
    info(
      `  This worker is waiting for input: ${task.needsInput.question} ` +
        `(fader answer ${task.id} "<response>")`,
    );
  }

  // Fast path: a single blocking wait (push, no polling).
  const result = await backend.wait(task.sessionId, task.agentPaneId, opts.timeoutSeconds);

  if (result.kind === "timeout") {
    info(`Timed out after ${opts.timeoutSeconds}s; worker still running.`);
    // The wait ended but the worker did not — surface liveness evidence so
    // the user can decide between keep-waiting and intervening.
    const implDir = latestWorkerDir(task);
    const signals = implDir ? liveSignals(eventsPathForRun(implDir)) : null;
    if (signals && task.status !== "needs_input") info(`  ${describeSignals(signals)}`);
    if (task.status === "needs_input") {
      info(`  The worker is blocked on ask_human — fader answer ${task.id} "<response>" to resume it.`);
    }
    info(`Check: fader logs ${task.id} --lines 20  ·  or fader wait ${task.id} again.`);
    return;
  }

  if (result.kind === "failed") {
    // Bounded fallback: poll while events/wait streaming is unavailable.
    info(`Event wait unavailable (${result.reason}); falling back to polling.`);
    const polled = await pollUntilExit(task, opts.timeoutSeconds, {
      processState: (t) => backendForTask(t).processState(t.sessionId!, t.agentPaneId!),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
    });
    reportAndPersist(polled, task, primaryRoot);
    return;
  }

  // exited: classify from the worker's event log (Rex's exit code is a
  // second copy; Pi's stream remains the authority).
  const outcome = readWorkerOutcome(latestWorkerDir(task));
  const code = outcome?.exitCode ?? result.exitCode;
  info(`Worker exited (code ${code ?? "?"}). Outcome: ${outcome?.status ?? "unknown"}${outcome?.reason ? ` — ${outcome.reason}` : ""}`);
  notifyCompletion(task.id, `worker ${outcome?.status ?? "unknown"}${outcome?.reason ? ` — ${outcome.reason}` : ""}`);
  task.status = "stopped";
  delete task.needsInput;
  attachPiSession(task, outcome);
  recordOutcome(task, outcome);
  upsertTask(primaryRoot, task);

  // Workflow mode: keep driving implementation → review until terminal.
  const fresh = findTaskAnywhere(task.id) ?? task;
  if (fresh.workflow && !opts.implOnly) {
    const result2 = await runWorkflow(task.id, {
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (line) => info(line),
      loadTask: (id) => findTaskAnywhere(id),
      save: (t) => upsertTask(owningRootOf(t), t),
      awaitWorkerExit: async (sessionId, paneId) => {
        const r = await backend.wait(sessionId, paneId, opts.timeoutSeconds);
        if (r.kind === "exited") return { ok: true, exitCode: r.exitCode };
        if (r.kind === "timeout") return { ok: false, exitCode: null, timedOut: true };
        return { ok: false, exitCode: null };
      },
      launchReview: (t) => launchReviewWorker(t),
    });
    if (result2.timedOut) {
      info(`Timed out; workflow still in progress (stage: ${result2.stage}).`);
      info(`Check: fader status ${task.id} --deep  ·  or fader wait ${task.id} again.`);
    } else if (result2.stopped) {
      notifyCompletion(
        task.id,
        result2.stage === "review"
          ? `review ${result2.reviewOutcome ?? "unknown"}`
          : `implementation ${result2.implOutcome ?? "unknown"}`,
      );
    }
    return;
  }
  info(`Review: fader logs ${task.id}  ·  fader diff ${task.id}  ·  fader merge ${task.id}`);
}

function reportAndPersist(
  polled: { kind: "exited" | "gone" | "timeout"; exitCode: number | null },
  task: Task,
  primaryRoot: string,
): void {
  if (polled.kind === "timeout") {
    info(`Timed out; worker still running.`);
    info(`Check: fader logs ${task.id} --lines 20  ·  or fader wait ${task.id} again.`);
    return;
  }
  // A gone pane can still have a completed event log (session destroyed
  // after exit) — classify from events regardless.
  const outcome = readWorkerOutcome(latestWorkerDir(task));
  if (polled.kind === "gone") {
    info("Worker pane is gone.");
    if (outcome) info(`Recorded outcome: ${outcome.status}${outcome.reason ? ` — ${outcome.reason}` : ""}`);
  } else {
    info(
      `Worker exited (code ${polled.exitCode ?? "?"}). Outcome: ${outcome?.status ?? "unknown"}${outcome?.reason ? ` — ${outcome.reason}` : ""}`,
    );
  }
  notifyCompletion(task.id, `worker ${outcome?.status ?? "unknown"}${outcome?.reason ? ` — ${outcome.reason}` : ""}`);
  task.status = "stopped";
  delete task.needsInput;
  attachPiSession(task, outcome);
  recordOutcome(task, outcome);
  upsertTask(primaryRoot, task);
}

function recordOutcome(task: Task, outcome: ReturnType<typeof readWorkerOutcome>): void {
  const runs = task.workers ?? [];
  const last = runs[runs.length - 1];
  if (last && outcome && (outcome.status === "completed" || outcome.status === "failed" || outcome.status === "interrupted")) {
    last.outcome = outcome.status;
    last.endedAt = new Date().toISOString();
  }
  task.workers = runs;
}
