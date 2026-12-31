import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolveTask, resolutionError } from "../lib/state.ts";
import { fail, info } from "../lib/ui.ts";

export interface PlanOptions {
  slug: string;
  /** Open the plan in $EDITOR instead of printing it. */
  edit?: boolean;
}

/**
 * fader plan <slug> [--edit]: print the plan saved by a plan-only worker
 * (fader spawn --plan), or open it in the user's editor. Editing changes what
 * fader approve pins to the implementation worker's prompt.
 */
export async function cmdPlan(opts: PlanOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, null);
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { task } = resolution;
  if (!task.plan) {
    fail(`task "${task.id}" has no plan — spawn it with --plan first (fader spawn ${task.id} --plan --prompt ...)`);
  }
  const planFile = task.plan.file;
  if (!existsSync(planFile)) {
    fail(
      `plan file missing: ${planFile}` +
        (task.status === "running" || task.status === "starting"
          ? " — the planning worker may still be running (fader status)"
          : " — the planning run may have failed; fader retry re-runs it"),
    );
  }
  if (opts.edit === true) {
    const editor = process.env.FADER_EDITOR ?? process.env.VISUAL ?? process.env.EDITOR ?? "vi";
    const result = spawnSync(editor, [planFile], { stdio: "inherit" });
    if (result.error) {
      fail(`cannot launch editor "${editor}": ${result.error.message}`);
    }
    if (result.status !== 0) {
      fail(`editor "${editor}" exited with ${result.status ?? "signal"} — the plan was left unchanged on disk only if you did not save`);
    }
    info(`Plan updated: ${planFile}`);
    return;
  }
  info(readFileSync(planFile, "utf8").trimEnd());
}
