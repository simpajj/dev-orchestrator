import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { findTask, findTaskAnywhere, mutateTaskIf, type Task } from "../lib/state.ts";
import { latestWorkerRun } from "../lib/state.ts";
import { spawnSupervisorDetached } from "../lib/review/supervise.ts";
import { forceReviewClaim, owningRootOf } from "../lib/review/workflow.ts";
import { fail, info } from "../lib/ui.ts";

export interface ReviewOptions {
  slug: string;
  retry?: boolean;
  /** Manual override: launch review regardless of implementation state. */
  force?: boolean;
}

/** Findings severity counts, parsed from findings.md headings. */
function assessment(findingsPath: string): { blocking: number; minor: number; info: number } | null {
  if (!existsSync(findingsPath)) return null;
  const text = readFileSync(findingsPath, "utf8");
  const counts = { blocking: 0, minor: 0, info: 0 };
  for (const m of text.matchAll(/^### \[(blocking|minor|info)\]/gm)) {
    const sev = m[1] as keyof typeof counts;
    counts[sev]++;
  }
  return counts;
}

export async function cmdReview(opts: ReviewOptions): Promise<void> {
  const task: Task | undefined = findTask(owningRootGuess(), opts.slug) ?? findTaskAnywhere(opts.slug);
  if (!task) fail(`no task "${opts.slug}"`);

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
    return;
  }

  if (!task.workflow) fail(`review not enabled for "${opts.slug}" (relaunch with --review, or force with dev review ${opts.slug} --force)`);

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
    if (!mutated) fail("retry lost the race; check dev status");
    spawnSupervisorDetached(task.id);
    info(`Review retry launched for ${task.id}.`);
    return;
  }

  const wf = task.workflow;
  info(`Task ${task.id} — workflow ${wf.stage} (review: ${wf.reviewStatus})`);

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
    if (existsSync(findingsPath)) {
      info("──────────────── findings ────────────────");
      process.stdout.write(readFileSync(findingsPath, "utf8"));
      const tail = existsSync(findingsPath) && !readFileSync(findingsPath, "utf8").endsWith("\n") ? "\n" : "";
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
