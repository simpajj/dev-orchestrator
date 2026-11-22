import { repoRootFrom } from "../lib/git.ts";
import { latestWorkerRun, resolveTask, resolutionError, type Task } from "../lib/state.ts";
import { readWorkerOutcome } from "../lib/workers/store.ts";
import type { WorkerStatus } from "../lib/workers/classify.ts";
import { cmdSpawn, type SpawnOptions } from "./spawn.ts";
import { fail, info } from "../lib/ui.ts";

export interface RetryOptions {
  slug: string;
  /** Start a fresh pi conversation instead of resuming the previous one. */
  fresh?: boolean;
  sandbox?: string;
  model?: string;
  thinking?: string;
}

export type RetryPlan =
  | { ok: true; prompt: string; review: boolean }
  | { ok: false; reason: string };

/**
 * Decide whether a task's implementation worker can be re-run, and with
 * what. Pure (outcome passed in by the caller) so tests need no filesystem.
 *
 * Retry is for RECOVERY: the last implementation run failed, was
 * interrupted, or its evidence is unknown. A completed run means the prompt
 * was fulfilled — new work goes through dev spawn instead.
 */
export function planRetry(task: Task, lastOutcome: WorkerStatus | null): RetryPlan {
  if (task.status === "merged") {
    return { ok: false, reason: `task "${task.id}" is already merged — create a new task for more work` };
  }
  const run = latestWorkerRun(task, "implementation");
  if (!run) {
    return { ok: false, reason: `task "${task.id}" has no headless runs — use: dev spawn ${task.id} --prompt "..."` };
  }
  if (task.status === "running" || task.status === "starting") {
    return { ok: false, reason: `worker for "${task.id}" appears active — check dev status ${task.id} --deep` };
  }
  if (task.workflow?.reviewStatus === "running") {
    return { ok: false, reason: `review is running for "${task.id}" — check dev review ${task.id}` };
  }
  if (lastOutcome === "completed") {
    return {
      ok: false,
      reason: `last implementation run completed — for new work use: dev spawn ${task.id} --prompt "..."`,
    };
  }
  if (!run.prompt) {
    return {
      ok: false,
      reason:
        `prompt not recorded on the last run of "${task.id}" (spawned by an older dev version) — ` +
        `re-run: dev spawn ${task.id} --prompt "..."`,
    };
  }
  return { ok: true, prompt: run.prompt, review: task.workflow?.review === true };
}

/**
 * dev retry: re-run the implementation worker with its ORIGINAL prompt
 * (recomposed fresh — current conventions, context dirs, model defaults),
 * resuming the previous pi conversation so the agent keeps its memory of
 * partial work. Same launch machinery as dev spawn; --fresh starts clean.
 */
export async function cmdRetry(opts: RetryOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { task } = resolution;

  const run = latestWorkerRun(task, "implementation");
  const lastOutcome = run ? readWorkerOutcome(run.dir)?.status ?? run.outcome ?? null : null;
  const plan = planRetry(task, lastOutcome);
  if (!plan.ok) fail(plan.reason);

  info(
    `Retrying ${task.id} (last outcome: ${lastOutcome ?? "unknown"}) — ` +
      (opts.fresh === true ? "fresh conversation." : "resuming the previous pi conversation when possible."),
  );
  const spawnOpts: SpawnOptions = {
    slug: opts.slug,
    prompt: plan.prompt,
    review: plan.review,
    sandbox: opts.sandbox,
    model: opts.model,
    thinking: opts.thinking,
    fresh: opts.fresh,
  };
  await cmdSpawn(spawnOpts);
}
