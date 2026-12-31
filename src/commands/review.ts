import { join } from "node:path";
import { backendForTask } from "../lib/backends/index.ts";
import { findTask, findTaskAnywhere, latestWorkerRun, mutateTaskIf, workerRunsOf, type Task } from "../lib/state.ts";
import { spawnSupervisorDetached } from "../lib/review/supervise.ts";
import { forceReviewClaim, owningRootOf, restartReviewClaim, type WorkflowDeps } from "../lib/review/workflow.ts";
import { stopReviewRun } from "../lib/review/stop.ts";
import { parseFindings } from "../lib/review/findings.ts";
import { DEFAULT_REVIEW_WAIT_TIMEOUT_SECONDS, waitForReview } from "../lib/review/wait.ts";
import { fail, info } from "../lib/ui.ts";
import { safeReadFile } from "../lib/trusted.ts";

export interface ReviewOptions {
  slug: string;
  retry?: boolean;
  /** Manual override: launch review regardless of implementation state. */
  force?: boolean;
  /** Replace any current/stuck review and launch a fresh one. */
  restart?: boolean;
  /** Block until the review worker exits, then print its assessment. */
  wait?: boolean;
  /** Seconds for --wait (default: same as fader wait). */
  timeoutSeconds?: number;
}

/** Findings severity counts, parsed from findings.md headings. */
function assessment(findingsPath: string): { blocking: number; minor: number; info: number } | null {
  const text = safeReadFile(findingsPath);
  if (text === null) return null;
  return parseFindings(text).counts;
}

/** Worker-wait dependencies for `fader review --wait` (backend wait + polling). */
function reviewWaitDeps(taskId: string): WorkflowDeps {
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (line) => info(line),
    loadTask: (id) => findTaskAnywhere(id),
    save: () => {},
    launchReview: async () => {},
    awaitWorkerExit: async (sessionId, paneId, timeoutSeconds) => {
      const fresh = findTaskAnywhere(taskId);
      const backend = fresh ? backendForTask(fresh) : null;
      if (!backend) return { ok: false, exitCode: null };
      const result = await backend.wait(sessionId, paneId, timeoutSeconds);
      if (result.kind === "exited") return { ok: true, exitCode: result.exitCode };
      if (result.kind === "timeout") return { ok: false, exitCode: null, timedOut: true };
      return { ok: false, exitCode: null };
    },
  };
}

/**
 * Wait for the review worker, print status/counts/findings to stdout, and
 * set the process exit code: 0 clean, 1 failed/timed out/no findings file,
 * 2 completed with blocking findings.
 */
async function waitAndReportReview(taskId: string, timeoutSeconds: number, minReviewRuns: number): Promise<void> {
  const result = await waitForReview(taskId, timeoutSeconds, reviewWaitDeps(taskId), {
    minReviewRuns,
  });
  if (!result.task) {
    info(`Review wait: task "${taskId}" disappeared.`);
    process.exitCode = 1;
    return;
  }
  if (result.timedOut) {
    info(`Review wait timed out after ${timeoutSeconds}s (status: ${result.status}).`);
    info(`Check: fader review ${taskId}`);
    process.exitCode = 1;
    return;
  }

  const doc = result.findingsText === null ? null : parseFindings(result.findingsText);
  info(
    `Review: ${result.status}` +
      (result.reason ? ` — ${result.reason}` : "") +
      (result.exitCode !== null ? ` (exit ${result.exitCode})` : ""),
  );
  if (doc) {
    info(`Assessment: ${doc.counts.blocking} blocking, ${doc.counts.minor} minor, ${doc.counts.info} info`);
  } else {
    info("Assessment: no findings file written");
  }
  if (result.findingsText !== null && result.findingsText.trim() !== "") {
    info("──────────────── findings ────────────────");
    process.stdout.write(result.findingsText.endsWith("\n") ? result.findingsText : `${result.findingsText}\n`);
  } else {
    info("(no findings were written)");
  }

  if (result.status !== "completed") {
    process.exitCode = 1;
    return;
  }
  if (result.findingsText === null) {
    // A completed review with no findings file is missing its only evidence.
    process.exitCode = 1;
    return;
  }
  if ((doc?.counts.blocking ?? 0) > 0) process.exitCode = 2;
}

export async function cmdReview(opts: ReviewOptions): Promise<void> {
  const task: Task | undefined = findTask(owningRootGuess(), opts.slug) ?? findTaskAnywhere(opts.slug);
  if (!task) fail(`no task "${opts.slug}"`);
  const timeoutSeconds = opts.timeoutSeconds ?? DEFAULT_REVIEW_WAIT_TIMEOUT_SECONDS;
  // Force/retry launch a NEW review after an older run may already exist;
  // remember how many review runs were present so --wait ignores the old one.
  const baselineReviewRuns = workerRunsOf(task, "review").length;

  if (opts.restart) {
    if (opts.retry || opts.force) fail("--restart cannot be combined with --retry or --force");
    const claimed = restartReviewClaim(task);
    if (!claimed.ok) fail(claimed.reason);
    if (claimed.previousReviewRun) {
      // Only touch a pane for a review that was still meant to be live; a
      // terminal run's pane id may have been recycled by the backend.
      const active =
        claimed.previousReviewStatus === "running" || claimed.previousReviewStatus === "starting";
      const stopped = await stopReviewRun(task, claimed.previousReviewRun, { closePane: active });
      if (stopped.survivors > 0) {
        info(`Warning: ${stopped.survivors} old review process(es) survived termination — check fader doctor --kill-runners.`);
      } else if (stopped.sweepFailed) {
        info("Warning: old review process sweep could not be verified — check for orphaned processes.");
      }
    }
    spawnSupervisorDetached(task.id);
    info(
      claimed.created
        ? `Workflow created; review launching for ${task.id}.`
        : `Review restarted for ${task.id} (replaced ${claimed.previousReviewStatus ?? "previous"}).`,
    );
    if (opts.wait) await waitAndReportReview(task.id, timeoutSeconds, baselineReviewRuns);
    return;
  }

  if (opts.force) {
    if (opts.retry) fail("--force and --retry are mutually exclusive");
    const claimed = forceReviewClaim(task);
    if (!claimed.ok) fail(claimed.reason);
    spawnSupervisorDetached(task.id);
    info(
      claimed.created
        ? `Workflow created; review launching for ${task.id}.`
        : `Review force-launched for ${task.id} (implementation state bypassed).`,
    );
    if (opts.wait) await waitAndReportReview(task.id, timeoutSeconds, baselineReviewRuns);
    return;
  }

  if (!task.workflow) fail(`review not enabled for "${opts.slug}" (relaunch with --review, or launch one with fader review ${opts.slug} --force)`);

  if (opts.retry) {
    const gate = task.workflow.stage === "review" && ["failed"].includes(task.workflow.reviewStatus);
    if (!gate && task.workflow.reviewStatus !== "failed") {
      fail(`review retry requires reviewStatus "failed" (current: ${task.workflow.reviewStatus})`);
    }
    // Reset to the implementation stage; the supervisor's impl stage fast
    // path (recorded completed outcome) re-launches review via the CAS gate.
    const mutated = mutateTaskIf(
      owningRootOf(task),
      task.id,
      (fresh) => fresh.workflow?.reviewStatus === "failed",
      (fresh) => {
        fresh.workflow = { ...fresh.workflow!, stage: "implementation", reviewStatus: "pending" };
      },
    );
    if (!mutated) fail("retry lost the race; check fader status");
    spawnSupervisorDetached(task.id);
    info(`Review retry launched for ${task.id}.`);
    if (opts.wait) await waitAndReportReview(task.id, timeoutSeconds, baselineReviewRuns);
    return;
  }

  if (opts.wait) {
    await waitAndReportReview(task.id, timeoutSeconds, 0);
    return;
  }

  const wf = task.workflow;
  info(`Task ${task.id} — workflow ${wf.stage} (review: ${wf.reviewStatus})`);
  if (wf.reviewStatus === "running" || wf.reviewStatus === "starting") {
    info(`To replace a stuck review: fader review ${task.id} --restart`);
  }

  const implRun = latestWorkerRun(task, "implementation");
  if (implRun?.outcome) info(`Implementation: ${implRun.outcome}`);

  const reviewRun = latestWorkerRun(task, "review");
  if (reviewRun) {
    info(`Review run: ${reviewRun.outcome ?? "in progress"} (started ${reviewRun.startedAt})`);
    const findingsPath = join(reviewRun.dir, "findings.md");
    const counts = assessment(findingsPath);
    if (counts) {
      info(`Assessment: ${counts.blocking} blocking, ${counts.minor} minor, ${counts.info} info`);
    }
    const findingsText = safeReadFile(findingsPath);
    if (findingsText !== null) {
      info("──────────────── findings ────────────────");
      process.stdout.write(findingsText);
      const tail = findingsText.endsWith("\n") ? "" : "\n";
      process.stdout.write(tail);
    } else {
      info("(findings file not written yet)");
    }
  } else if (wf.reviewStatus === "pending") {
    info("Review pending (launches when implementation completes).");
  }
}

function owningRootGuess(): string {
  // findTaskAnywhere covers cross-project lookup; the direct check uses cwd.
  return process.cwd();
}
