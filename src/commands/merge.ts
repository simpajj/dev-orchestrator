import { existsSync } from "node:fs";
import { basename } from "node:path";
import {
  currentBranch,
  defaultMergeTarget,
  ffUpdateRef,
  hasUncommittedChanges,
  mergeIntoHead,
  repoRootFrom,
  revParse,
} from "../lib/git.ts";
import { appendMergeAudit } from "../lib/audit.ts";
import { checkMergePolicy } from "../lib/policy.ts";
import { findTask, findTaskAnywhere, reposOf, upsertTask, type Task, type TaskRepo } from "../lib/state.ts";
import { confirm, fail, info } from "../lib/ui.ts";

export interface MergeOptions {
  slug: string;
  into?: string;
  yes?: boolean;
}

interface MergePlanEntry {
  repo: TaskRepo;
  target: string;
  mode: "merge" | "fast-forward";
}

/**
 * Merge the task branch into each repo's target — locally, never pushing.
 * One approval gate covers the whole plan; repos are processed in listed
 * order (primary first). First failure aborts; earlier merges stay.
 */
export async function cmdMerge(opts: MergeOptions): Promise<void> {
  const repoRoot = await repoRootFrom(process.cwd());
  if (!repoRoot) fail("not inside a git repository (run from your project, or use --repo)");

  const task: Task | undefined = findTask(repoRoot, opts.slug) ?? findTaskAnywhere(opts.slug);
  if (!task) fail(`no task "${opts.slug}" (fader list to see tasks)`);

  const repos = reposOf(task, repoRoot);

  // Validate before asking for approval.
  for (const r of repos) {
    if (!existsSync(r.worktree)) fail(`worktree missing: ${r.worktree}`);
    if (await hasUncommittedChanges(r.worktree)) {
      fail(`uncommitted changes in ${r.worktree}\n     commit them in the worktree first`);
    }
  }

  const { cmdDiff } = await import("./diff.ts");
  await cmdDiff({ slug: task.id, statOnly: true });

  // Plan each repo: real merge if its target is checked out in that repo's
  // main worktree, fast-forward otherwise.
  const plan: MergePlanEntry[] = [];
  for (const r of repos) {
    const target = opts.into ?? (await defaultMergeTarget(r.repoRoot));
    const head = await currentBranch(r.repoRoot);
    plan.push({ repo: r, target, mode: head === target ? "merge" : "fast-forward" });
  }

  info("");
  info("Merge plan (local only — nothing is pushed):");
  for (const p of plan) {
    info(`  ${basename(p.repo.repoRoot)}: ${p.repo.branch} -> ${p.target} (${p.mode})`);
  }

  const policyCheck = checkMergePolicy(task, opts.yes === true);
  if (!policyCheck.allowed) {
    fail(`merge blocked by approval policy: ${policyCheck.reason}`);
  }

  const confirmed =
    opts.yes === true ||
    (await confirm(`Merge ${task.id} into ${plan.length} repo${plan.length > 1 ? "s" : ""}? `));
  if (!confirmed) {
    info("Aborted.");
    return;
  }

  for (const p of plan) {
    if (p.mode === "merge") {
      if (await hasUncommittedChanges(p.repo.repoRoot)) {
        fail(`main worktree (${p.repo.repoRoot}) has uncommitted changes; commit or stash first`);
      }
      await mergeIntoHead(p.repo.repoRoot, p.repo.branch);
      info(`✓ ${basename(p.repo.repoRoot)}: merged ${p.repo.branch} into ${p.target}`);
    } else {
      try {
        await ffUpdateRef(p.repo.repoRoot, p.repo.branch, p.target);
        info(`✓ ${basename(p.repo.repoRoot)}: fast-forwarded ${p.target} to ${p.repo.branch}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        fail(
          `cannot fast-forward ${p.target} in ${basename(p.repo.repoRoot)}: ${msg.trim().split("\n")[0]}\n` +
            `     Non-fast-forward merges need a checkout of ${p.target}; run:\n` +
            `       git -C ${p.repo.repoRoot} checkout ${p.target} && git merge ${p.repo.branch}`,
        );
      }
    }
  }

  // Record a tamper-evident audit entry for each repo merged.
  const reviewRuns = (task.workers ?? []).filter((w) => w.role === "review");
  const reviewOutcome = reviewRuns[reviewRuns.length - 1]?.outcome;
  for (const p of plan) {
    const commit = await revParse(p.repo.worktree, p.repo.branch);
    appendMergeAudit({
      ts: new Date().toISOString(),
      taskId: task.id,
      repoRoot: p.repo.repoRoot,
      branch: p.repo.branch,
      target: p.target,
      commits: commit ? [commit] : [],
      approvedBy: opts.yes === true ? "yes-flag" : "user",
      reviewOutcome,
    });
  }

  task.status = "merged";
  upsertTask(repos[0]!.repoRoot, task);
  info(`Task ${task.id} merged (${repos.length} repo${repos.length > 1 ? "s" : ""}). Worktrees kept for inspection.`);
  info("Pushing is left to you.");
}
