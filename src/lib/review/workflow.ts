import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { latestWorkerDir, readWorkerOutcome } from "../workers/store.ts";
import {
  latestWorkerRun,
  mutateTaskIf,
  stateRoot,
  workerRunsOf,
  type Task,
  type TaskRepo,
} from "../state.ts";

/**
 * Implementation → review workflow driver.
 *
 * Transition discipline (idempotency):
 * - review launches only when persisted stage === "implementation" and
 *   reviewStatus === "pending" and the impl outcome is a trustworthy
 *   "completed" (from the classifier — never from Rex/exit codes).
 * - The stage flips to "review"/"starting" via an atomic compare-and-swap
 *   under the state lock before any review resource is created; duplicate
 *   events, restarted supervisors, and reconciling doctors re-enter and
 *   lose the CAS → no double launch. Crashes leave recoverable records
 *   (reviewStatus "starting" → any driver relaunches; doctor --fix restarts
 *   the supervisor).
 * - failed/interrupted/unknown impl outcomes never trigger review.
 * - A review that fails or is interrupted stays failed; retries are
 *   explicit (fader review --retry).
 */

export interface WorkflowResult {
  stage: "implementation" | "review" | "done";
  implOutcome: string | null;
  reviewOutcome: string | null;
  /** false when the workflow cannot proceed on its own. */
  stopped: boolean;
  /** A per-stage wait timed out; the workflow is still in progress. */
  timedOut?: boolean;
}

export interface WorkerExitResult {
  /** true: the worker process exited (exitCode is its status). */
  ok: boolean;
  exitCode: number | null;
  /** true: the bounded wait timed out — the worker is still running. */
  timedOut?: boolean;
}

export interface WorkflowDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  /** Fresh task from disk (idempotency reads). */
  loadTask(taskId: string): Task | undefined;
  /** Persist a task mutation (under the state lock). */
  save(task: Task): void;
  /** Launch the review worker (snapshot + pane). Callers gate via CAS. */
  launchReview(task: Task): Promise<void>;
  /** Blocking wait for a worker process to exit. */
  awaitWorkerExit(sessionId: string, paneId: string, timeoutSeconds?: number): Promise<WorkerExitResult>;
  /**
   * Optional absolute deadline (epoch ms) for worker waits. When set,
   * awaitWorkerOutcome reports a timeout instead of waiting forever, and
   * passes the remaining seconds to awaitWorkerExit.
   */
  deadline?: number;
  /**
   * Execution-monitored implementation wait (lib/execution/supervise.ts):
   * watches the run's event stream, backstops stalled commands, enforces
   * limits, and runs the recovery ladder. Returns the terminal outcome of
   * the current run lineage. Absent → plain awaitWorkerOutcome polling.
   */
  monitorImpl?(taskId: string): Promise<{ status: string; reason?: string } | null>;
  /**
   * Optional adversarial challenge after a completed implementation and
   * before the review launches (fader spawn --adversarial). Failures are
   * logged by the implementation; they never block the review.
   */
  runAdversarial?(taskId: string, task: Task): Promise<void>;
}

/** Owning state-file repo root (normalised tasks carry repos[0]). */
export function owningRootOf(task: Task): string {
  const root = task.repos?.[0]?.repoRoot;
  if (root) return root;
  // Legacy pre-normalization records: derive from sibling worktree path.
  const parts = task.worktree.split("/").filter(Boolean);
  const name = parts.at(-2)?.replace(/\.worktrees$/, "") ?? "repo";
  return `/${parts.slice(0, -2).join("/")}/${name}`;
}

function primaryRepo(task: Task): TaskRepo | undefined {
  if (task.repos && task.repos.length > 0) return task.repos[0];
  if (!task.worktree) return undefined;
  return { repoRoot: owningRootOf(task), worktree: task.worktree, branch: task.branch };
}

/** Wait for a worker (by role) to reach a terminal outcome. */
export async function awaitWorkerOutcome(
  task: Task,
  role: "implementation" | "review",
  deps: WorkflowDeps,
): Promise<{ status: string; reason?: string; exitCode: number | null } | null> {
  const last = (task.workers ?? []).filter((w) => (w.role ?? "implementation") === role).at(-1);
  if (!last) return null;
  // Review runs carry their own backend session; impl runs may fall back to
  // task-level ids (legacy single-repo shape).
  const sessionId = last.sessionId ?? task.sessionId;
  const paneId = last.agentPaneId ?? task.agentPaneId;
  if (!sessionId || !paneId) {
    const recorded = readWorkerOutcome(last.dir);
    return recorded
      ? { status: recorded.status, reason: recorded.reason, exitCode: recorded.exitCode }
      : { status: "unknown", exitCode: null };
  }

  for (;;) {
    if (deps.deadline !== undefined && deps.now() >= deps.deadline) {
      return { status: "timeout", exitCode: null };
    }
    const remaining =
      deps.deadline !== undefined
        ? Math.max(1, Math.ceil((deps.deadline - deps.now()) / 1000))
        : undefined;
    const res = await deps.awaitWorkerExit(sessionId, paneId, remaining);
    if (res.timedOut) return { status: "timeout", exitCode: null };
    if (res.ok) {
      const outcome = readWorkerOutcome(latestWorkerDir(task, role));
      return {
        status: outcome?.status ?? "unknown",
        reason: outcome?.reason,
        exitCode: outcome?.exitCode ?? res.exitCode,
      };
    }
    // rex wait died (server restart / spawn failure): bounded polling
    // fallback on recorded evidence, then re-arm the server-side wait.
    for (let i = 0; i < 150; i++) {
      if (deps.deadline !== undefined && deps.now() >= deps.deadline) {
        return { status: "timeout", exitCode: null };
      }
      await deps.sleep(2000);
      const fresh = deps.loadTask(task.id);
      if (!fresh?.sessionId) return null; // task torn down
      const recorded = readWorkerOutcome(latestWorkerDir(fresh, role));
      if (recorded && recorded.status !== "unknown") {
        return { status: recorded.status, reason: recorded.reason, exitCode: recorded.exitCode };
      }
    }
  }
}

/**
 * Record a terminal outcome on the given run (or the latest run of the role
 * when `runDir` is omitted) and persist. The run identity matters when a
 * restart appended a newer run while this supervisor was waiting: the old
 * supervisor must never write its outcome onto the new run.
 */
function recordRunOutcome(
  task: Task,
  role: "implementation" | "review",
  status: string,
  reason: string | undefined,
  deps: WorkflowDeps,
  runDir?: string,
): void {
  // Re-read before writing: the supervisor may have marked needs_input (or
  // performed a recovery) while this driver held an older snapshot. Saving
  // the stale object would resurrect a cleared question.
  task = deps.loadTask(task.id) ?? task;
  const runs = task.workers ?? [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const w = runs[i]!;
    if ((w.role ?? "implementation") !== role) continue;
    if (runDir !== undefined && w.dir !== runDir) continue;
    if (status === "completed" || status === "failed" || status === "interrupted") {
      w.outcome = status;
      w.endedAt = new Date().toISOString();
    }
    break;
  }
  task.workers = runs;
  if (task.status === "needs_input") {
    task.status = "stopped";
    delete task.needsInput;
  }
  deps.save(task);
}

export function latestOutcomeOf(task: Task, role: "implementation" | "review"): string | null {
  const runs = (task.workers ?? []).filter((w) => (w.role ?? "implementation") === role);
  return runs.at(-1)?.outcome ?? null;
}

/** Result of the manual review-override claim (fader review --force). */
export type ForceClaimResult =
  | { ok: true; /** true: the task had no workflow record — one was created. */ created: boolean }
  | { ok: false; reason: string };

/** A worker run entry as persisted on the task record. */
export type TaskWorkerRun = NonNullable<Task["workers"]>[number];

/** Result of the manual review restart claim (`fader review --restart`). */
export type RestartClaimResult =
  | {
      ok: true;
      /** true: the task had no workflow record — one was created. */
      created: boolean;
      /** New generation guarding this launch against stale supervisors. */
      generation: number;
      /** Review run that was current before the restart (if any). */
      previousReviewRun?: TaskWorkerRun;
      previousReviewStatus?: string;
    }
  | { ok: false; reason: string };

/**
 * Manual override: claim a review launch regardless of implementation state.
 *
 * Bypasses the "impl outcome must be completed" gate — for mid-implementation
 * reviews or reviews after a failed/unknown impl run. Two claim paths, both
 * atomic CAS under the state lock:
 * - no workflow record (task started without --review): create the workflow
 *   directly in review/starting — the supervisor's crash-recovery path
 *   launches the review.
 * - workflow present, implementation/pending: flip straight to
 *   review/starting. A live supervisor blocked on the impl worker wakes
 *   later, loses the CAS, and exits benignly.
 *
 * Rejected: review already running/starting, failed (use --retry), skipped,
 * or workflow done.
 */
export function forceReviewClaim(task: Task): ForceClaimResult {
  const root = owningRootOf(task);
  if (!task.workflow) {
    const created = mutateTaskIf(
      root,
      task.id,
      (fresh) => fresh.workflow === undefined,
      (fresh) => {
        fresh.workflow = {
          review: true,
          stage: "review",
          reviewStatus: "starting",
          reviewGeneration: (fresh.workflow?.reviewGeneration ?? 0) + 1,
        };
      },
    );
    return created ? { ok: true, created: true } : { ok: false, reason: "workflow state changed concurrently; check fader status" };
  }
  const wf = task.workflow;
  if (wf.stage === "done") return { ok: false, reason: 'workflow already done — use "fader review <slug> --restart"' };
  if (wf.reviewStatus === "running") return { ok: false, reason: 'review already running — use "fader review <slug> --restart" to replace it' };
  if (wf.reviewStatus === "starting") return { ok: false, reason: 'review launch already in progress — use "fader review <slug> --restart" to replace it' };
  if (wf.reviewStatus === "failed") return { ok: false, reason: 'review failed — use "fader review <slug> --retry"' };
  if (wf.reviewStatus === "skipped") return { ok: false, reason: 'review skipped — use "fader review <slug> --restart"' };
  const mutated = mutateTaskIf(
    root,
    task.id,
    (fresh) => fresh.workflow?.stage === "implementation" && fresh.workflow.reviewStatus === "pending",
    (fresh) => {
      fresh.workflow = {
        ...fresh.workflow!,
        stage: "review",
        reviewStatus: "starting",
        reviewGeneration: (fresh.workflow?.reviewGeneration ?? 0) + 1,
      };
    },
  );
  return mutated ? { ok: true, created: false } : { ok: false, reason: "workflow state changed concurrently; check fader status" };
}

/**
 * Manual restart: replace the current review from ANY workflow state.
 *
 * Unlike force (which deliberately refuses a live/failed/done review), this
 * is the escape hatch for a stuck review: it atomically claims a new
 * generation in review/starting, marks an unfinished previous review run as
 * interrupted, and returns that run so the caller can stop its pane/process
 * tree before the new reviewer launches. The generation bump makes any stale
 * supervisor from the old run a no-op when it tries to record/flip later.
 */
export function restartReviewClaim(task: Task): RestartClaimResult {
  const root = owningRootOf(task);
  let created = false;
  let previousReviewRun: TaskWorkerRun | undefined;
  let previousReviewStatus: string | undefined;
  let generation = 0;

  const mutated = mutateTaskIf(
    root,
    task.id,
    () => true,
    (fresh) => {
      created = fresh.workflow === undefined;
      previousReviewRun = workerRunsOf(fresh, "review").at(-1);
      previousReviewStatus = fresh.workflow?.reviewStatus;
      // Preserve history: an unfinished run superseded by the restart is
      // interrupted, not silently left "in progress" forever. This also
      // repairs inconsistent records (e.g. reviewStatus failed while the
      // latest run never got an outcome).
      if (previousReviewRun && previousReviewRun.outcome === undefined) {
        previousReviewRun.outcome = "interrupted";
        previousReviewRun.endedAt = new Date().toISOString();
      }
      generation = (fresh.workflow?.reviewGeneration ?? 0) + 1;
      fresh.workflow = {
        ...(fresh.workflow ?? { review: true }),
        review: true,
        stage: "review",
        reviewStatus: "starting",
        reviewGeneration: generation,
      };
    },
  );
  if (!mutated) return { ok: false, reason: `task "${task.id}" disappeared; check fader status` };
  return {
    ok: true,
    created,
    generation,
    ...(previousReviewRun ? { previousReviewRun } : {}),
    ...(previousReviewStatus ? { previousReviewStatus } : {}),
  };
}

/** Run the workflow to a terminal state (supervisor / fader wait). */
export async function runWorkflow(taskId: string, deps: WorkflowDeps): Promise<WorkflowResult> {
  for (;;) {
    const task = deps.loadTask(taskId);
    if (!task || !task.workflow) {
      return { stage: "implementation", implOutcome: null, reviewOutcome: null, stopped: true };
    }
    const wf = task.workflow;

    if (wf.stage === "done") {
      return {
        stage: "done",
        implOutcome: latestOutcomeOf(task, "implementation"),
        reviewOutcome: latestOutcomeOf(task, "review"),
        stopped: false,
      };
    }

    if (wf.stage === "implementation") {
      const implRunDir = latestWorkerRun(task, "implementation")?.dir;
      const outcome = deps.monitorImpl
        ? await deps.monitorImpl(taskId)
        : await awaitWorkerOutcome(task, "implementation", deps);
      if (outcome === null) {
        deps.log(`[workflow] ${taskId}: implementation outcome unknown — review NOT launched`);
        return { stage: "implementation", implOutcome: null, reviewOutcome: null, stopped: true };
      }
      if (outcome.status === "timeout") {
        deps.log(`[workflow] ${taskId}: wait timed out; implementation still running`);
        return { stage: "implementation", implOutcome: null, reviewOutcome: null, stopped: false, timedOut: true };
      }
      if (outcome.status === "unknown") {
        deps.log(`[workflow] ${taskId}: implementation outcome unknown — review NOT launched`);
        return { stage: "implementation", implOutcome: outcome.status, reviewOutcome: null, stopped: true };
      }
      if (outcome.status !== "completed") {
        deps.log(`[workflow] ${taskId}: implementation ${outcome.status}${outcome.reason ? ` — ${outcome.reason}` : ""} — review NOT launched`);
        recordRunOutcome(task, "implementation", outcome.status, outcome.reason, deps, implRunDir);
        return { stage: "implementation", implOutcome: outcome.status, reviewOutcome: null, stopped: true };
      }
      recordRunOutcome(task, "implementation", outcome.status, outcome.reason, deps, implRunDir);
      if (deps.runAdversarial) {
        await deps.runAdversarial(taskId, task);
      }
      deps.log(`[workflow] ${taskId}: implementation completed — launching review`);

      // Idempotent gate: atomic CAS under the state lock. Exactly one
      // caller flips pending → starting; losers loop and observe.
      let won: Task | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        won = mutateTaskIf(
          owningRootOf(task),
          taskId,
          (fresh) =>
            fresh.workflow?.stage === "implementation" && fresh.workflow.reviewStatus === "pending",
          (fresh) => {
            fresh.workflow = {
              ...fresh.workflow!,
              stage: "review",
              reviewStatus: "starting",
              reviewGeneration: (fresh.workflow?.reviewGeneration ?? 0) + 1,
            };
          },
        );
        if (won) break;
        // CAS lost: either another driver won (loop observes the new stage)
        // or the persisted state disagrees with our read (transient). Bound
        // the retry to avoid spinning.
        await deps.sleep(50);
      }
      if (!won) {
        deps.log(`[workflow] ${taskId}: could not claim review launch (state disagreement)`);
        return { stage: "implementation", implOutcome: "completed", reviewOutcome: null, stopped: true };
      }

      const launchGeneration = won.workflow?.reviewGeneration;
      try {
        await deps.launchReview(won);
      } catch (err) {
        failReviewLaunch(taskId, deps, err, launchGeneration);
        return { stage: "review", implOutcome: "completed", reviewOutcome: "failed", stopped: true };
      }
      // Ensure starting → running even if launchReview didn't flip it
      // (launch.ts does its own CAS; this is the driver-side guarantee).
      mutateTaskIf(
        owningRootOf(task),
        taskId,
        (fresh) =>
          fresh.workflow?.reviewStatus === "starting" &&
          fresh.workflow.reviewGeneration === launchGeneration,
        (fresh) => {
          fresh.workflow = { ...fresh.workflow!, reviewStatus: "running" };
        },
      );
      continue; // loop: now drive the review stage
    }

    // stage === "review"
    if (wf.reviewStatus === "starting") {
      // Crash during review creation (this or another process) — launch
      // here; the CAS gate keeps concurrent drivers single.
      const launchGeneration = wf.reviewGeneration;
      try {
        await deps.launchReview(task);
        mutateTaskIf(
          owningRootOf(task),
          taskId,
          (fresh) =>
            fresh.workflow?.reviewStatus === "starting" &&
            fresh.workflow.reviewGeneration === launchGeneration,
          (fresh) => {
            fresh.workflow = { ...fresh.workflow!, reviewStatus: "running" };
          },
        );
        continue;
      } catch (err) {
        failReviewLaunch(taskId, deps, err, launchGeneration);
        return { stage: "review", implOutcome: latestOutcomeOf(task, "implementation"), reviewOutcome: "failed", stopped: true };
      }
    }
    if (wf.reviewStatus !== "running") {
      // terminal review status (failed/skipped/done) — nothing to drive
      return {
        stage: "review",
        implOutcome: latestOutcomeOf(task, "implementation"),
        reviewOutcome: latestReviewOutcomeOr(task),
        stopped: true,
      };
    }
    const reviewGeneration = wf.reviewGeneration;
    const reviewRunDir = latestWorkerRun(task, "review")?.dir;
    const outcome = await awaitWorkerOutcome(task, "review", deps);
    if (outcome?.status === "timeout") {
      deps.log(`[workflow] ${taskId}: wait timed out; review still running`);
      return { stage: "review", implOutcome: latestOutcomeOf(task, "implementation"), reviewOutcome: null, stopped: false, timedOut: true };
    }
    if (!outcome || (outcome.status !== "completed" && outcome.status !== "failed" && outcome.status !== "interrupted")) {
      deps.log(`[workflow] ${taskId}: review outcome unknown — workflow left in review stage`);
      return { stage: "review", implOutcome: latestOutcomeOf(task, "implementation"), reviewOutcome: "unknown", stopped: true };
    }
    // A restart/replacement may have claimed a newer generation while this
    // supervisor waited on the old worker. Its outcome must not be written
    // onto the new run or flip the fresh workflow.
    const beforeFlip = deps.loadTask(taskId) ?? task;
    if (
      beforeFlip.workflow?.stage !== "review" ||
      beforeFlip.workflow.reviewStatus !== "running" ||
      beforeFlip.workflow.reviewGeneration !== reviewGeneration
    ) {
      deps.log(`[workflow] ${taskId}: review superseded by a newer launch — old outcome discarded`);
      return {
        stage: beforeFlip.workflow?.stage ?? "review",
        implOutcome: latestOutcomeOf(beforeFlip, "implementation"),
        reviewOutcome: null,
        stopped: true,
      };
    }
    // Record the review run's terminal outcome before flipping the stage.
    recordRunOutcome(beforeFlip, "review", outcome.status, outcome.reason, deps, reviewRunDir);
    const t2 = mutateTaskIf(
      owningRootOf(task),
      taskId,
      (fresh) =>
        fresh.workflow?.stage === "review" &&
        fresh.workflow.reviewStatus === "running" &&
        fresh.workflow.reviewGeneration === reviewGeneration,
      (fresh) => {
        fresh.workflow = {
          ...fresh.workflow!,
          reviewStatus:
            outcome.status === "completed"
              ? "done"
              : outcome.status === "interrupted"
                ? "failed" // interrupted review: explicit retry required; status "failed"
                : "failed",
          stage: outcome.status === "completed" ? "done" : "review",
        };
      },
    );
    deps.log(`[workflow] ${taskId}: review ${outcome.status}${outcome.reason ? ` — ${outcome.reason}` : ""}`);
    // A completed review's assessment lives in findings.md — execution
    // success is not approval.
    return {
      stage: t2?.workflow?.stage ?? "done",
      implOutcome: latestOutcomeOf(t2 ?? task, "implementation"),
      reviewOutcome: outcome.status,
      stopped: false,
    };
  }
}

function failReviewLaunch(taskId: string, deps: WorkflowDeps, err: unknown, generation?: number): void {
  mutateTaskIf(
    // root resolved from a fresh read inside; pass current task's root via
    // loadTask to avoid drift
    ((): string => {
      const t = deps.loadTask(taskId);
      return t ? owningRootOf(t) : "";
    })(),
    taskId,
    (fresh) =>
      fresh.workflow?.reviewStatus === "starting" &&
      fresh.workflow.reviewGeneration === generation,
    (fresh) => {
      fresh.workflow = { ...fresh.workflow!, reviewStatus: "failed" };
    },
  );
  deps.log(`[workflow] ${taskId}: review launch failed (${err instanceof Error ? err.message : String(err)})`);
}

function latestReviewOutcomeOr(task: Task): string | null {
  return latestOutcomeOf(task, "review");
}

// --- review run storage + prompt --------------------------------------------

export function reviewFindingsDir(taskId: string, runStartedAt: string): string {
  return join(stateRoot(), "reviews", taskId, runStartedAt.replace(/[:.]/g, "-"));
}

export interface ReviewRepoSnapshot {
  /** Display name (repo directory name). */
  name: string;
  /** Frozen snapshot worktree for this repo. */
  reviewWorktree: string;
  /** Merge-base the reviewer should diff against. */
  base: string;
  /** Implementation branch name. */
  implBranch: string;
  /** True for the repo the reviewer's shell starts in. */
  primary?: boolean;
}

export function reviewPrompt(opts: {
  taskId: string;
  repos: ReviewRepoSnapshot[];
  findingsPath: string;
  /** Latest recorded implementation outcome. Auto launches always see
   *  "completed" (the gate); anything else means a manual force-launch. */
  implOutcome?: string | null;
}): string {
  const implNote =
    opts.implOutcome !== "completed"
      ? `Note: this review was launched while implementation was ${opts.implOutcome == null ? "still in progress" : `not cleanly completed (outcome: ${opts.implOutcome})`}. Review the current state as-is; unfinished work may legitimately appear as findings.\n`
      : "";
  const reposBlock = opts.repos
    .map(
      (r, i) =>
        `${i + 1}. ${r.name} — snapshot at: ${r.reviewWorktree}
   branch: ${r.implBranch} · diff against: ${r.base}${r.primary ? " (your working directory)" : ""}
   review with: git -C ${r.reviewWorktree} diff ${r.base}
   (the snapshot holds the full committed change plus uncommitted/untracked
   working-tree files; untracked files do not appear in diff — run
   git -C ${r.reviewWorktree} status --porcelain to see them)`,
    )
    .join("\n");
  const one = opts.repos.length === 1;
  return `You are an independent code reviewer. You did NOT write this code.

Task under review: ${opts.taskId}
${implNote}${one ? "Single repo review." : `Multi-repo review: this task changed ${opts.repos.length} repositories. Review ALL of them, and pay special attention to cross-repo consistency (interfaces, naming, version expectations between the repos).`}

Your environment — one frozen snapshot per repo (committed state + a copy of the
implementation's uncommitted/untracked files at review-launch time):
${reposBlock}

Rules:
- Work ONLY inside the snapshot directories above (start in #1). Treat them as
  read-only: do NOT edit, create, or delete any files in them.
- Do NOT run git commit, git push, or any command that changes git state.
- You MAY read files in any snapshot directory and run read-only commands
  (tests, typechecks, linters) inside them if available.

What to review (per repo, all of them):
1. Run the diff command shown above and read the full diff.
2. Read the changed files in full for context.
3. Read repository instructions (AGENTS.md / CLAUDE.md / README) and any ADR
   or docs directories for conventions the change must respect.
4. Assess: correctness, regressions, architectural boundaries, maintainability,
   and test coverage (missing tests are findings).
${one ? "" : `5. Cross-repo: verify that changes in one repo match what the other repo expects
   (exported APIs, types, behavior contracts). Inconsistencies are blocking findings.
   Prefix cross-repo findings' File references with the repo name, e.g. "core/lib.js:10".`}

Produce your findings by writing them to EXACTLY this path (you may create it):
${opts.findingsPath}

Findings format (markdown):

# Review: ${opts.taskId}

## Summary
<2-4 sentences: what the change does and your overall assessment>

## Findings
For each finding, one section:

### [blocking|minor|info] <short title>
- File: <[repo/]path>:<line or range>
- Rationale: <why this is a problem>
- Suggested remediation: <concrete fix>

Severity guide: blocking = bug, regression, broken boundary, cross-repo
inconsistency, or missing test coverage for risky logic; minor =
maintainability/clarity; info = style or observation.

If there are no findings, write "## Findings" followed by "None." and say so in the summary.
Do not modify any file other than the findings file. Do not commit or push.`;
}
