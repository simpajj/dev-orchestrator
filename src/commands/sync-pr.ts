import { repoRootFrom } from "../lib/git.ts";
import { loadConfig } from "../lib/config.ts";
import { reposOf, resolveTask, resolutionError } from "../lib/state.ts";
import {
  DEFAULT_MAX_CHECK_LOG_CHARS,
  fetchFailedChecks,
  fetchReviewThreads,
  findOpenPrForBranch,
  planSyncPr,
  resolveGhToken,
  unresolvedReviewThreads,
} from "../lib/github.ts";
import { cmdSpawn, type SpawnOptions } from "./spawn.ts";
import { fail, info } from "../lib/ui.ts";

export interface SyncPrOptions {
  slug: string;
  /** Only pull failed GitHub Actions checks. */
  ciOnly?: boolean;
  /** Only pull unresolved PR review comments. */
  commentsOnly?: boolean;
  /** Start a fresh pi conversation instead of resuming the previous one. */
  fresh?: boolean;
  /** Print the composed prompt without launching a worker. */
  dryRun?: boolean;
}

/**
 * fader sync-pr: find the open PR for the task branch, collect unresolved
 * review threads and failed Actions checks (with truncated failure logs),
 * and re-enter the task's worker with a structured follow-up prompt.
 */
export async function cmdSyncPr(opts: SyncPrOptions): Promise<void> {
  if (opts.ciOnly && opts.commentsOnly) {
    fail("--ci-only and --comments-only are mutually exclusive");
  }

  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { task } = resolution;
  const primaryRepo = reposOf(task, resolution.repoRoot)[0]!;
  const branch = primaryRepo.branch || task.branch || `fader/${task.id}`;
  const cwd = primaryRepo.worktree || task.worktree;

  let token: string;
  try {
    token = await resolveGhToken(loadConfig());
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  let pr;
  try {
    pr = await findOpenPrForBranch(cwd, branch, token);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  if (!pr) {
    fail(
      `no open PR found for branch "${branch}" in ${cwd} — ` +
        `push the branch and open a PR first, then re-run fader sync-pr ${opts.slug}`,
    );
  }

  try {
    const threads = opts.ciOnly ? [] : unresolvedReviewThreads(await fetchReviewThreads(cwd, pr, token));
    const checks = opts.commentsOnly ? [] : await fetchFailedChecks(cwd, pr, token, DEFAULT_MAX_CHECK_LOG_CHARS);
    const plan = planSyncPr({
      task,
      pr,
      threads,
      checks,
      ciOnly: opts.ciOnly,
      commentsOnly: opts.commentsOnly,
    });
    if (!plan.ok) fail(plan.reason);

    const parts = [
      `${plan.threads.length} unresolved review comment${plan.threads.length === 1 ? "" : "s"}`,
      `${plan.checks.length} failed check${plan.checks.length === 1 ? "" : "s"}`,
    ];
    info(`PR #${pr.number} ${pr.url}`);
    info(`Found ${parts.join(" and ")}${opts.fresh ? " — fresh conversation." : " — resuming the previous pi conversation when possible."}`);

    const spawnOpts: SpawnOptions = {
      slug: opts.slug,
      prompt: plan.prompt,
      fresh: opts.fresh,
      // sync-pr is explicitly a follow-up: resume the last conversation even
      // when the previous implementation run was classified completed.
      resume: opts.fresh !== true,
      // The prompt carries the commit-and-push instruction itself. The
      // default spawn closing says "Do not push", which would contradict it.
      closing: "none",
      dryRun: opts.dryRun,
    };
    await cmdSpawn(spawnOpts);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}
