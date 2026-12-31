import { execFile } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { promisify } from "node:util";
import {
  branchExists,
  deleteBranch,
  hasUncommittedChanges,
  repoRootFrom,
  pruneWorktrees,
  worktreePathExists,
  worktreeRemove,
} from "../lib/git.ts";

const gitRun = promisify(execFile);

async function gitWorktreeRemoveForce(repoRoot: string, path: string): Promise<void> {
  await gitRun("git", ["worktree", "remove", "--force", path], { cwd: repoRoot });
  await gitRun("git", ["worktree", "prune"], { cwd: repoRoot });
}

/**
 * Repo root to run git operations against for a task repo. Normally the
 * recorded repoRoot — but a task created from inside another worktree records
 * that worktree as its repoRoot, and it can be deleted out from under the
 * task ("spawn git ENOENT": git was spawned with a nonexistent cwd). Fall
 * back to the owning repo via fader's sibling layout
 * (`<main>.worktrees/<slug>` → `<main>`, walking up through nesting).
 */
async function gitRootFor(repoRoot: string): Promise<string | null> {
  if (existsSync(repoRoot) && (await repoRootFrom(repoRoot)) !== null) return repoRoot;
  let cur = repoRoot;
  for (;;) {
    const m = cur.match(/^(.+)\.worktrees\/[^/]+$/);
    if (!m) return null;
    cur = m[1]!;
    if (existsSync(cur) && (await repoRootFrom(cur)) !== null) return cur;
  }
}
import { backendForTask, backendKindOfTask } from "../lib/backends/index.ts";
import { appendTelemetryRecord, extractTelemetryRecord, type TelemetryRunRecord } from "../lib/telemetry.ts";
import { challengeDir, findTask, findTaskAnywhere, removeTask, reposOf, type Task } from "../lib/state.ts";
import { confirm, fail, info } from "../lib/ui.ts";

export interface CleanOptions {
  slug: string;
  yes?: boolean;
  force?: boolean;
}

export async function cmdClean(opts: CleanOptions): Promise<void> {
  const { slug, yes, force } = opts;

  // Optional: the cwd repo root is only used to scope the lookup and as a
  // fallback for legacy tasks without repos metadata. Tasks with full repos
  // metadata are cleanable from anywhere.
  const repoRoot = await repoRootFrom(process.cwd());

  // Cross-project lookup: tasks live in their primary repo's state file,
  // and orphaned test/leftover tasks must be cleanable from anywhere.
  const task: Task | undefined =
    (repoRoot ? findTask(repoRoot, slug) : undefined) ?? findTaskAnywhere(slug);
  if (!task) fail(`no task "${slug}" (fader list to see tasks)`);

  if (!repoRoot && (!task.repos || task.repos.length === 0)) {
    fail(
      `task "${slug}" has no repos metadata and you are not inside its project repo; ` +
        "run from inside the repo so the worktree and branch can be resolved",
    );
  }

  const repos = reposOf(task, repoRoot ?? task.repos?.[0]?.repoRoot ?? "");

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

  // Telemetry is evidence, not a precondition: capture what the task left
  // behind now (while branches/run artifacts still exist), then append the
  // ledger line just before the task record is removed.
  let telemetry: TelemetryRunRecord | undefined;
  try {
    telemetry = await extractTelemetryRecord(task, { repoRoot: repos[0]?.repoRoot });
  } catch (err) {
    info(
      `Warning: telemetry extraction failed (${err instanceof Error ? err.message : String(err)}); ` +
        "continuing with cleanup.",
    );
  }

  for (const r of repos) {
    const root = await gitRootFor(r.repoRoot);
    if (!root) {
      info(
        `Warning: repo root ${r.repoRoot} is gone and no owning repo found — ` +
          "git state (branch/worktree registration) cannot be cleaned; record will still be removed",
      );
      continue;
    }

    if (await worktreePathExists(root, r.worktree)) {
      try {
        await worktreeRemove(root, r.worktree, dirtyRepos.includes(r.worktree) || force === true);
        info(`Removed worktree ${r.worktree}`);
      } catch {
        // Registered-but-deleted, or an unregistered dir at the path: prune
        // registrations and let the user handle any leftover directory.
        await pruneWorktrees(root).catch(() => {});
        info(
          `Warning: could not git-remove worktree ${r.worktree} ` +
            "(registrations pruned; remove the directory manually if it still exists)",
        );
      }
    } else {
      await pruneWorktrees(root).catch(() => {});
      info(`Worktree already gone: ${r.worktree}`);
    }

    if (await branchExists(root, r.branch)) {
      // -D: agent branches are usually unmerged; merge is explicit (fader merge).
      await deleteBranch(root, r.branch, true);
      info(`Deleted branch ${r.branch}`);
    } else {
      info(`Branch already gone: ${r.branch}`);
    }

    // Review snapshot worktree (orchestrator-created; safe to force-remove).
    const reviewWt = `${r.worktree}-review`;
    if (existsSync(reviewWt)) {
      try {
        await gitWorktreeRemoveForce(root, reviewWt);
        info(`Removed review worktree ${reviewWt}`);
      } catch {
        info(`Warning: could not remove review worktree ${reviewWt} (remove manually)`);
      }
    }
  }

  if (telemetry) {
    try {
      appendTelemetryRecord(telemetry);
      info(`Archived telemetry for ${slug}.`);
    } catch (err) {
      // Never let observability failure block cleanup.
      info(
        `Warning: could not archive telemetry (${err instanceof Error ? err.message : String(err)}); ` +
          "continuing with cleanup.",
      );
    }
  }

  // Challenge artifacts live outside the worktree and contain the
  // adversarial report/patch plus (in older runs) transient run scratch.
  const challengeRoot = repos[0] ? challengeDir(repos[0].repoRoot, task.id) : null;
  if (challengeRoot && existsSync(challengeRoot)) {
    try {
      rmSync(challengeRoot, { recursive: true, force: true });
      info(`Removed challenge artifacts ${challengeRoot}`);
    } catch (err) {
      info(
        `Warning: could not remove challenge artifacts (${err instanceof Error ? err.message : String(err)}) — ` +
          "remove manually if needed",
      );
    }
  }

  removeTask(repos[0]!.repoRoot, slug);
  info(`Task ${slug} removed.`);
}
