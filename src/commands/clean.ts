import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import {
  branchExists,
  deleteBranch,
  hasUncommittedChanges,
  repoRootFrom,
  worktreePathExists,
  worktreeRemove,
} from "../lib/git.ts";

const gitRun = promisify(execFile);

async function gitWorktreeRemoveForce(repoRoot: string, path: string): Promise<void> {
  await gitRun("git", ["worktree", "remove", "--force", path], { cwd: repoRoot });
  await gitRun("git", ["worktree", "prune"], { cwd: repoRoot });
}
import { backendForTask, backendKindOfTask } from "../lib/backends/index.ts";
import { findTask, findTaskAnywhere, removeTask, reposOf, type Task } from "../lib/state.ts";
import { confirm, fail, info } from "../lib/ui.ts";

export interface CleanOptions {
  slug: string;
  yes?: boolean;
  force?: boolean;
}

export async function cmdClean(opts: CleanOptions): Promise<void> {
  const { slug, yes, force } = opts;

  const repoRoot = await repoRootFrom(process.cwd());
  if (!repoRoot) fail("not inside a git repository (run from your project)");

  // Cross-project lookup: tasks live in their primary repo's state file,
  // and orphaned test/leftover tasks must be cleanable from anywhere.
  const task: Task | undefined = findTask(repoRoot, slug) ?? findTaskAnywhere(slug);
  if (!task) fail(`no task "${slug}" (dev list to see tasks)`);

  const repos = reposOf(task, repoRoot);

  const dirtyRepos: string[] = [];
  for (const r of repos) {
    if (await hasUncommittedChanges(r.worktree).catch(() => false)) dirtyRepos.push(r.worktree);
  }
  if (dirtyRepos.length > 0 && !force) {
    fail(`uncommitted changes in:\n  ${dirtyRepos.join("\n  ")}\n     (use --force to discard)`);
  }

  const repoWord = repos.length > 1 ? `${repos.length} repos` : "repo";
  const confirmed =
    yes === true ||
    (await confirm(`Remove worktree(s) and delete branch(es) across ${repoWord} for task ${slug}? `));
  if (!confirmed) {
    info("Aborted.");
    return;
  }

  // Best-effort: tear down any session the task started.
  if (task.sessionId && (await backendForTask(task).sessionAlive(task.sessionId))) {
    try {
      await backendForTask(task).killSession(task.sessionId);
      info(`Killed ${backendKindOfTask(task)} session ${task.sessionId}`);
    } catch {
      info(`Warning: could not kill session ${task.sessionId} (kill it manually).`);
    }
  }

  for (const r of repos) {
    if (await worktreePathExists(r.repoRoot, r.worktree)) {
      await worktreeRemove(r.repoRoot, r.worktree, dirtyRepos.includes(r.worktree) || force === true);
      info(`Removed worktree ${r.worktree}`);
    } else {
      info(`Worktree already gone: ${r.worktree}`);
    }
    if (await branchExists(r.repoRoot, r.branch)) {
      // -D: agent branches are usually unmerged by design; merge is explicit (dev merge).
      await deleteBranch(r.repoRoot, r.branch, true);
      info(`Deleted branch ${r.branch}`);
    } else {
      info(`Branch already gone: ${r.branch}`);
    }

    // Review snapshot worktree (orchestrator-created; safe to force-remove).
    const reviewWt = `${r.worktree}-review`;
    if (existsSync(reviewWt)) {
      try {
        await gitWorktreeRemoveForce(r.repoRoot, reviewWt);
        info(`Removed review worktree ${reviewWt}`);
      } catch {
        info(`Warning: could not remove review worktree ${reviewWt} (remove manually)`);
      }
    }
  }

removeTask(repos[0]!.repoRoot, slug);
  info(`Task ${slug} removed.`);
}
