import { basename } from "node:path";
import { repoRootFrom, siblingWorktreePath, defaultMergeTarget, branchExists, worktreePathExists, parseRepoPaths } from "../lib/git.ts";
import { createMultiRepoTask, createTask } from "../lib/tasks.ts";
import { fail, info } from "../lib/ui.ts";

export interface NewOptions {
  slug: string;
  base?: string;
  dryRun?: boolean;
  /** Colon-separated repo paths for a multi-repo task (primary first). */
  repos?: string;
}

export async function cmdNew(opts: NewOptions): Promise<void> {
  const repoRoot = await repoRootFrom(process.cwd());
  // Creation needs a repo — single-repo uses the cwd repo; multi-repo takes
  // explicit --repos paths and works from anywhere.
  if (!repoRoot && !opts.repos) {
    fail("not inside a git repository (run from your project, or use --repos for multi-repo)");
  }

  if (opts.dryRun) {
    if (opts.repos) {
      await multiRepoDryRun(opts);
    } else {
      const branch = `dev/${opts.slug}`;
      const worktree = siblingWorktreePath(repoRoot!, opts.slug);
      info("Would run:");
      info(`  git worktree add -b ${branch} ${worktree} ${opts.base ?? "<default merge target>"}`);
      info(`# worktree: ${worktree}`);
      info(`# branch:   ${branch}${opts.base ? "" : "  (from default merge target)"}`);
    }
    return;
  }

  let task;
  if (opts.repos) {
    const repoPaths = parseRepoPaths(opts.repos);
    if (repoPaths.length < 2) fail("--repos expects two or more colon-separated repo paths");
    try {
      task = await createMultiRepoTask(repoPaths, opts.slug, opts.base);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    info(`Created multi-repo task ${task.id}:`);
    for (const r of task.repos ?? []) info(`  ${basename(r.repoRoot)}: ${r.worktree} (${r.branch})`);
  } else {
    try {
      task = await createTask(repoRoot!, opts.slug, opts.base);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    info(`Created task ${task.id}`);
    info(`  git worktree add -b ${task.branch} ${task.worktree} ${task.base}`);
  }
  info(`Next: dev start ${task.id} (interactive) or dev spawn ${task.id} --prompt ... (headless)`);
}

/**
 * Multi-repo dry run: resolve every repo and print the planned worktree,
 * branch and merge target per repo — plus conflicts (branch/worktree
 * already existing) that creation would hit. Nothing is created.
 */
async function multiRepoDryRun(opts: NewOptions): Promise<void> {
  const repoPaths = parseRepoPaths(opts.repos!);
  if (repoPaths.length < 2) fail("--repos expects two or more colon-separated repo paths");
  const branch = `dev/${opts.slug}`;
  info(`Would run (multi-repo, ${repoPaths.length} repos, primary first):`);
  for (const p of repoPaths) {
    const root = await repoRootFrom(p);
    if (!root) {
      info(`  ${p}\n    NOT a git repository — creation would fail here`);
      continue;
    }
    const worktree = siblingWorktreePath(root, opts.slug);
    const target = opts.base ?? (await defaultMergeTarget(root).catch(() => "<default merge target>"));
    const conflicts: string[] = [];
    if (await branchExists(root, branch)) conflicts.push(`branch ${branch} already exists`);
    if (await worktreePathExists(root, worktree)) conflicts.push(`worktree path already exists: ${worktree}`);
    info(`  ${basename(root)} (${root})`);
    info(`    git worktree add -b ${branch} ${worktree} ${target}`);
    for (const c of conflicts) info(`    CONFLICT: ${c}`);
  }
  info(`# one task record, owned by the primary (first) repo`);
}
