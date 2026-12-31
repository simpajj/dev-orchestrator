import { dirname, join } from "node:path";
import { repoRootFrom } from "../lib/git.ts";
import { loadConfig, resolveExecution } from "../lib/config.ts";
import { latestWorkerRun, mutateTaskIf, resolveTask, resolutionError, type Task } from "../lib/state.ts";
import { readWorkerOutcome } from "../lib/workers/store.ts";
import type { WorkerStatus } from "../lib/workers/classify.ts";
import { latestReviewFixPlan } from "../lib/review/findings.ts";
import { owningRootOf } from "../lib/review/workflow.ts";
import { planChallengeFix } from "../lib/challenge/fix.ts";
import { parseAttackReport } from "../lib/challenge/attack.ts";
import type { MutantResult } from "../lib/challenge/mutate.ts";
import { cmdSpawn, type SpawnOptions } from "./spawn.ts";
import { fail, info } from "../lib/ui.ts";
import { safeReadFile } from "../lib/trusted.ts";

export interface RetryOptions {
  slug: string;
  /** Start a fresh pi conversation instead of resuming the previous one. */
  fresh?: boolean;
  sandbox?: string;
  model?: string;
  thinking?: string;
  /** Feed the latest review's blocking findings back into the worker. */
  fromReview?: boolean;
  /** Feed the latest challenge's failing tests and surviving mutants back. */
  fromChallenge?: boolean;
  /** 1-based findings to keep (requires --from-review). */
  only?: string;
  /** 1-based findings to drop (requires --from-review). */
  ignore?: string;
}

export type RetryPlan =
  | {
      ok: true;
      prompt: string;
      review: boolean;
      /** true: re-run in plan mode (fader spawn --plan). */
      planOnly?: boolean;
      /** true: re-run read-only (fader spawn --read-only / profile readOnly). */
      readOnly?: boolean;
      /** Profile that supplied the prompt/params (re-applied on retry). */
      profile?: string;
      /** Resolved profile params persisted by the original spawn. */
      params?: Record<string, string>;
    }
  | { ok: false; reason: string };

/** Profile + resolved params to carry from a task record into a new spawn. */
function profileReuse(task: Task): { profile?: string; params?: Record<string, string> } {
  const profile = task.profile ?? task.plan?.profile;
  if (!profile) return {};
  const params =
    task.params && Object.keys(task.params).length > 0 ? { ...task.params } : undefined;
  return { profile, ...(params ? { params } : {}) };
}

/**
 * Decide whether a task's implementation worker can be re-run, and with
 * what. Pure (outcome passed in by the caller) so tests need no filesystem.
 *
 * Retry is for recovery: the last implementation run failed, was
 * interrupted, or its evidence is unknown. A completed run means the prompt
 * was fulfilled — new work goes through fader spawn instead (or, after a
 * review with blocking findings, through --from-review).
 */
export function planRetry(task: Task, lastOutcome: WorkerStatus | null): RetryPlan {
  if (task.status === "merged") {
    return { ok: false, reason: `task "${task.id}" is already merged — create a new task for more work` };
  }
  const run = latestWorkerRun(task, "implementation");
  if (!run) {
    return { ok: false, reason: `task "${task.id}" has no headless runs — use: fader spawn ${task.id} --prompt "..."` };
  }
  if (task.status === "running" || task.status === "starting") {
    return { ok: false, reason: `worker for "${task.id}" appears active — check fader status ${task.id} --deep` };
  }
  if (task.status === "needs_input") {
    return {
      ok: false,
      reason: `worker for "${task.id}" is waiting for input — run: fader answer ${task.id} "<response>"`,
    };
  }
  if (task.workflow?.reviewStatus === "running") {
    return { ok: false, reason: `review is running for "${task.id}" — check fader review ${task.id}` };
  }
  if (lastOutcome === "completed") {
    return {
      ok: false,
      reason: run.planOf
        ? `planning run completed — the plan is waiting for approval: fader approve ${task.id} (or fader plan ${task.id} [--edit] to review it)`
        : run.reportOf
          ? `read-only run completed — read the report with fader report ${task.id}; for new work use: fader spawn ${task.id} --prompt "..."`
          : `last implementation run completed — for new work use: fader spawn ${task.id} --prompt "..."`,
    };
  }
  if (!run.prompt) {
    return {
      ok: false,
      reason:
        `prompt not recorded on the last run of "${task.id}" (spawned by an older fader version) — ` +
        `re-run: fader spawn ${task.id} --prompt "..."`,
    };
  }
  return {
    ok: true,
    prompt: run.prompt,
    review: task.workflow?.review === true,
    planOnly: run.planOf !== undefined,
    ...(run.reportOf !== undefined ? { readOnly: true } : {}),
    ...profileReuse(task),
  };
}

/**
 * fader retry: re-run the implementation worker with its original prompt
 * (recomposed fresh — current conventions, context dirs, model defaults),
 * resuming the previous pi conversation so the agent keeps its memory of
 * partial work. Same launch machinery as fader spawn; --fresh starts clean.
 *
 * --from-review replaces the original prompt with the latest review's
 * blocking findings: the worker must address them and commit; the run is
 * itself reviewed again (the review → fix → re-review loop is bounded by
 * execution.recovery.maxReviewFixAttempts, tracked on the task record).
 */
export async function cmdRetry(opts: RetryOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { task } = resolution;

  if (opts.fromReview && opts.fromChallenge) {
    fail("--from-review and --from-challenge are mutually exclusive");
  }
  if (!opts.fromReview && (opts.only !== undefined || opts.ignore !== undefined)) {
    fail("--only/--ignore require --from-review");
  }
  if (opts.fromChallenge) {
    await retryFromChallenge(task, opts);
    return;
  }
  if (opts.fromReview) {
    await retryFromReview(task, opts);
    return;
  }

  const run = latestWorkerRun(task, "implementation");
  const lastOutcome = run ? readWorkerOutcome(run.dir)?.status ?? run.outcome ?? null : null;
  const plan = planRetry(task, lastOutcome);
  if (!plan.ok) fail(plan.reason);

  info(
    `Retrying ${task.id} (last outcome: ${lastOutcome ?? "unknown"}) — ` +
      (plan.planOnly
        ? "re-running the planning worker (plan-only, read-only worktree)."
        : plan.readOnly
          ? "re-running the read-only report worker (read-only worktree)."
          : opts.fresh === true
            ? "fresh conversation."
            : "resuming the previous pi conversation when possible."),
  );
  const spawnOpts: SpawnOptions = {
    slug: opts.slug,
    prompt: plan.prompt,
    review: plan.review,
    sandbox: opts.sandbox,
    model: opts.model,
    thinking: opts.thinking,
    fresh: opts.fresh,
    plan: plan.planOnly ? true : undefined,
    readOnly: plan.readOnly ? true : undefined,
    ...profileReuse(task),
  };
  await cmdSpawn(spawnOpts);
}

/** Parse surviving-mutants.json defensively (model/artifact corruption is
 *  not a reason to crash the fix path). */
function readSurvivingMutants(path: string): MutantResult[] {
  const text = safeReadFile(path);
  if (!text) return [];
  try {
    const raw = JSON.parse(text) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (entry): entry is MutantResult =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { file?: unknown }).file === "string" &&
        typeof (entry as { line?: unknown }).line === "number" &&
        typeof (entry as { description?: unknown }).description === "string" &&
        (entry as { status?: unknown }).status === "survived",
    );
  } catch {
    return [];
  }
}

/**
 * --from-challenge path: read the latest challenge artifacts, compose a
 * follow-up that contains every verified failing test, matrix
 * counterexample, surviving-mutant location and the reproduction patch,
 * then launch the implementation worker through the normal spawn machinery.
 */
async function retryFromChallenge(task: Task, opts: RetryOptions): Promise<void> {
  const challenge = task.challenge;
  const dir = challenge ? dirname(challenge.report) : "";
  const reportText = challenge ? safeReadFile(challenge.report) : null;
  const surviving = dir ? readSurvivingMutants(join(dir, "surviving-mutants.json")) : [];
  const attackText = dir ? safeReadFile(join(dir, "attack-report.json")) : null;
  const attack = attackText ? parseAttackReport(attackText) : null;
  const patch = dir ? safeReadFile(join(dir, "reproduction.patch")) : null;
  const plan = planChallengeFix({ task, reportText, survivingMutants: surviving, attack, reproductionPatch: patch });
  if (!plan.ok) fail(plan.reason);

  info(
    `Retrying ${task.id} from challenge findings (${task.challenge!.verdict}) — ` +
      (opts.fresh === true ? "fresh conversation." : "resuming the previous pi conversation when possible."),
  );
  const spawnOpts: SpawnOptions = {
    slug: opts.slug,
    prompt: plan.prompt,
    review: task.workflow?.review === true,
    sandbox: opts.sandbox,
    model: opts.model,
    thinking: opts.thinking,
    fresh: opts.fresh,
    ...(task.adversarial === true ? { adversarial: true } : {}),
    ...profileReuse(task),
  };
  await cmdSpawn(spawnOpts);
}

/**
 * --from-review path: read the latest review's findings, gate (no review /
 * still running / no blocking findings / attempt cap), compose the
 * follow-up prompt, launch through the normal spawn machinery (resume by
 * default), then count the attempt on the task record.
 */
async function retryFromReview(task: Task, opts: RetryOptions): Promise<void> {
  const maxAttempts = resolveExecution(loadConfig().execution).recovery.maxReviewFixAttempts;
  const plan = latestReviewFixPlan(task, maxAttempts, {
    ...(opts.only !== undefined ? { only: opts.only } : {}),
    ...(opts.ignore !== undefined ? { ignore: opts.ignore } : {}),
  });
  if (!plan.ok) fail(plan.reason);

  info(
    `Retrying ${task.id} from review findings (attempt ${(task.reviewFixAttempts ?? 0) + 1} of ${maxAttempts}) — ` +
      (opts.fresh === true ? "fresh conversation." : "resuming the previous pi conversation when possible."),
  );
  const spawnOpts: SpawnOptions = {
    slug: opts.slug,
    prompt: plan.prompt,
    // The fix run is itself reviewed: cmdSpawn re-arms the workflow
    // (implementation/pending) on launch, so the supervisor re-reviews the
    // fixed state. The loop stays bounded because every cycle passes
    // through this command, whose cap planReviewFix enforces.
    review: true,
    sandbox: opts.sandbox,
    model: opts.model,
    thinking: opts.thinking,
    fresh: opts.fresh,
    ...profileReuse(task),
  };
  await cmdSpawn(spawnOpts);
  // Count the attempt only after the launch succeeded (cmdSpawn fails hard
  // and exits otherwise). CAS under the state lock against a fresh read so
  // the launch's own task writes are never clobbered.
  const mutated = mutateTaskIf(owningRootOf(task), task.id, () => true, (fresh) => {
    fresh.reviewFixAttempts = (fresh.reviewFixAttempts ?? 0) + 1;
  });
  if (!mutated) {
    info("Warning: could not record the review-fix attempt (state changed concurrently) — the cap may undercount.");
  }
}
