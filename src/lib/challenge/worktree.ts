import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { revParse } from "../git.ts";
import type { TaskRepo } from "../state.ts";

const run = promisify(execFile);

/**
 * Ephemeral, detached challenge worktrees.
 *
 * A challenge must be able to write adversarial tests and mutate production
 * code without ever touching the task's real worktree or branch. Every
 * ephemeral worktree is created detached at the task's current HEAD and is
 * removed in a finally block — including when a mutation, attack run, or
 * report write throws.
 */

export interface EphemeralWorktree {
  repoRoot: string;
  /** Detached worktree path. */
  path: string;
  /** Commit the worktree was created at. */
  head: string;
}

function stamp(): string {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

export function ephemeralWorktreePath(taskWorktree: string, label = "challenge"): string {
  return join(dirname(taskWorktree), `${taskWorktree.split("/").filter(Boolean).pop()}-${label}-${stamp()}`);
}

/** Remove a worktree registration and directory without throwing. */
export async function removeEphemeralWorktree(worktree: EphemeralWorktree): Promise<void> {
  try {
    await run("git", ["worktree", "remove", "--force", worktree.path], { cwd: worktree.repoRoot });
  } catch {
    // registered-but-missing, partially created, or already pruned
  }
  try {
    await run("git", ["worktree", "prune"], { cwd: worktree.repoRoot });
  } catch {
    // best effort
  }
  try {
    if (existsSync(worktree.path)) rmSync(worktree.path, { recursive: true, force: true });
  } catch {
    // best effort — the caller still reports the cleanup result
  }
}

/**
 * Create one detached worktree at `head` (a commit SHA, or HEAD). The
 * target path must not already be a registered worktree.
 */
export async function createEphemeralWorktree(opts: {
  repoRoot: string;
  path: string;
  head?: string;
}): Promise<EphemeralWorktree> {
  const head = opts.head ?? "HEAD";
  mkdirSync(dirname(opts.path), { recursive: true });
  try {
    await run("git", ["worktree", "add", "--detach", opts.path, head], { cwd: opts.repoRoot });
  } catch (err) {
    // A failed `worktree add` can leave a partial directory or registration.
    await removeEphemeralWorktree({ repoRoot: opts.repoRoot, path: opts.path, head });
    throw err;
  }
  const wt: EphemeralWorktree = { repoRoot: opts.repoRoot, path: opts.path, head };
  try {
    const { stdout } = await run("git", ["rev-parse", "HEAD"], { cwd: opts.path });
    wt.head = stdout.trim();
  } catch {
    // keep the requested ref when the revision cannot be resolved
  }
  return wt;
}

/** Remove several ephemeral worktrees in parallel (never throws). */
export async function cleanupEphemeralWorktrees(worktrees: readonly EphemeralWorktree[]): Promise<void> {
  await Promise.all(worktrees.map((w) => removeEphemeralWorktree(w)));
}

/** Create ephemeral worktrees for every repo of a task. */
export async function createEphemeralWorktrees(
  repos: readonly TaskRepo[],
  label = "challenge",
): Promise<EphemeralWorktree[]> {
  const created: EphemeralWorktree[] = [];
  try {
    for (const repo of repos) {
      // The main repo's HEAD may be on a different branch; the challenge must
      // fork the TASK worktree's current HEAD.
      const head = (await revParse(repo.worktree, "HEAD")) ?? "HEAD";
      created.push(
        await createEphemeralWorktree({
          repoRoot: repo.repoRoot,
          path: ephemeralWorktreePath(repo.worktree, label),
          head,
        }),
      );
    }
    return created;
  } catch (err) {
    await cleanupEphemeralWorktrees(created);
    throw err;
  }
}

/** Guarantee cleanup: run `fn` with detached worktrees, then always remove them. */
export async function withEphemeralWorktrees<T>(
  repos: readonly TaskRepo[],
  fn: (worktrees: EphemeralWorktree[]) => Promise<T>,
  label = "challenge",
): Promise<T> {
  const worktrees = await createEphemeralWorktrees(repos, label);
  try {
    return await fn(worktrees);
  } finally {
    await cleanupEphemeralWorktrees(worktrees);
  }
}

/**
 * Best-effort dependency cloning into an ephemeral worktree. Prefers the
 * task's own worktree as the source (dependencies are usually installed
 * there), falling back to the main repo. Uses cp -c -R for APFS clones on
 * macOS; any failure is non-fatal (the baseline test run surfaces it).
 */
export async function cloneChallengeDirs(
  sourceWorktree: string,
  repoRoot: string,
  worktree: string,
  entries: readonly string[],
): Promise<void> {
  for (const entry of entries) {
    const rel = entry.trim().replace(/^\.\//, "").replace(/\/$/, "");
    if (!rel || rel.startsWith("..") || rel.startsWith("/") || rel.split("/").includes("..")) continue;
    if (rel.split("/").some((part) => part.startsWith(".env"))) continue;
    const dst = join(worktree, rel);
    if (existsSync(dst)) continue;
    const src = existsSync(join(sourceWorktree, rel))
      ? join(sourceWorktree, rel)
      : existsSync(join(repoRoot, rel))
        ? join(repoRoot, rel)
        : null;
    if (!src) continue;
    try {
      mkdirSync(dirname(dst), { recursive: true });
      await run("cp", ["-c", "-R", src, dst]);
    } catch {
      try {
        if (existsSync(dst)) rmSync(dst, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
}
