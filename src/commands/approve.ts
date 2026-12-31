import { existsSync, readFileSync } from "node:fs";
import { repoRootFrom } from "../lib/git.ts";
import { approvedPrompt, approveTask } from "../lib/plan.ts";
import { latestWorkerRun, resolveTask, resolutionError } from "../lib/state.ts";
import { cmdSpawn } from "./spawn.ts";
import { fail, info } from "../lib/ui.ts";

export interface ApproveOptions {
  slug: string;
}

/**
 * fader approve <slug>: transition a plan-first task out of awaiting_approval
 * and spawn the implementation worker with the (possibly edited) plan pinned
 * to its prompt. The plan is validated before the transition; the transition
 * itself is an atomic CAS (concurrent approvals lose). The launch reuses the
 * planning run's model/thinking and — when recorded — the original profile
 * (repos, closing instruction, review opt-in), so the approved worker behaves
 * like the spawn the user originally asked for. `plan: false` guarantees a
 * profile's plan: true cannot re-enter plan mode.
 */
export async function cmdApprove(opts: ApproveOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { task, repoRoot } = resolution;
  if (!task.plan) {
    fail(`task "${task.id}" has no plan — spawn it with --plan first`);
  }
  if (task.status !== "awaiting_approval") {
    fail(
      `task "${task.id}" is not awaiting approval (status: ${task.status})` +
        (task.status === "running" || task.status === "starting"
          ? " — the planning worker may still be running (fader status)"
          : task.plan.approvedAt
            ? " — the plan was already approved (fader status, fader logs)"
            : ""),
    );
  }
  const planFile = task.plan.file;
  if (!existsSync(planFile)) {
    fail(`plan file missing: ${planFile} — the planning run may have failed; fader retry re-runs it`);
  }
  const planContent = readFileSync(planFile, "utf8").trim();
  if (!planContent) fail(`plan file is empty: ${planFile}`);

  const run = latestWorkerRun(task, "implementation");
  const rawPrompt = run?.prompt;
  if (!rawPrompt) {
    fail(
      `original prompt not recorded on the planning run of "${task.id}" ` +
        `(spawned by an older fader version) — re-run: fader spawn ${task.id} --prompt "..."`,
    );
  }

  // Transition out of awaiting_approval before launching: the atomic stamp
  // is what a concurrent fader approve loses on. If the launch below fails
  // before any resource is created, the task stays awaiting_approval with a
  // stamp and re-running fader approve recovers it (restamp — the status
  // never left awaiting_approval, so no worker could have started).
  const approved = approveTask(repoRoot, task.id, { restamp: task.plan.approvedAt !== undefined });
  if (!approved) {
    fail(`task "${task.id}" changed concurrently — check fader status ${task.id}`);
  }

  info(`Plan approved: ${planFile}`);
  const profile = task.plan.profile ?? task.profile;
  await cmdSpawn({
    slug: task.id,
    prompt: approvedPrompt(rawPrompt, planContent),
    ...(profile ? { profile } : {}),
    ...(task.params ? { params: task.params } : {}),
    review: task.plan.review,
    plan: false,
    ...(run.model !== undefined ? { model: run.model } : {}),
    ...(run.thinking !== undefined ? { thinking: run.thinking } : {}),
  });
}
