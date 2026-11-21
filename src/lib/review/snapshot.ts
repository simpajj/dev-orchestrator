import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { TaskRepo } from "../state.ts";

const run = promisify(execFile);

/**
 * Review snapshot: an isolated, frozen view of the implementation for the
 * reviewer.
 *
 * Verified mechanics:
 * - `git worktree add --detach <review-wt> <branch>` is legal even while the
 *   branch is checked out in the implementation worktree; the reviewer sees
 *   committed state and can `git diff <base>` with full history (shared
 *   object store) — without ever touching the implementation branch.
 * - Uncommitted + untracked files are COPIED over from the implementation
 *   worktree (git status --porcelain -z, robust for special characters), so
 *   the reviewer sees the exact working state, frozen — including uncommitted
 *   DELETIONS, which are mirrored (the committed state still has the file).
 *   The implementation worktree is byte-identical before/after.
 * - The reviewer works in a detached-HEAD worktree: even if it commits, the
 *   implementation branch is untouched.
 */

export interface ReviewSnapshot {
  /** Detached review worktree path (inside the repo's sibling worktrees dir). */
  worktree: string;
  /** Merge-base the reviewer should diff against. */
  base: string;
}

export function reviewWorktreePath(repo: TaskRepo): string {
  const slug = basename(repo.worktree); // impl worktree dir name is the slug
  return join(dirname(repo.worktree), `${slug}-review`);
}

/**
 * Build (or rebuild) the review snapshot for a repo. Idempotent: an existing
 * review worktree is force-removed and recreated from the CURRENT branch
 * state, so a review retry always sees fresh changes.
 */
export async function buildReviewSnapshot(repo: TaskRepo, base: string): Promise<ReviewSnapshot> {
  const reviewWt = reviewWorktreePath(repo);

  if (existsSync(reviewWt)) {
    await run("git", ["worktree", "remove", "--force", reviewWt], { cwd: repo.repoRoot }).catch(() => {});
    await run("git", ["worktree", "prune"], { cwd: repo.repoRoot }).catch(() => {});
  }
  await run("git", ["worktree", "add", "--detach", reviewWt, repo.branch], { cwd: repo.repoRoot });

  // Copy uncommitted + untracked files (NUL-separated for path safety).
  const { stdout } = await run("git", ["status", "--porcelain", "-z", "-uall"], { cwd: repo.worktree });
  const entries = stdout.split("\0").filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    let path = entry.slice(3);
    if (status.includes("R") || status.includes("C")) {
      // rename/copy: the NEW path follows as the next NUL field
      i++;
      path = entries[i] ?? path;
    }
    copyImplFile(repo.worktree, reviewWt, path, status);
  }

  return { worktree: reviewWt, base };
}

function copyImplFile(implWt: string, reviewWt: string, relPath: string, status: string): void {
  const src = join(implWt, relPath);
  const dst = join(reviewWt, relPath);
  if (!existsSync(src)) {
    // Deleted in the working tree — the snapshot must show the deletion too
    // (the committed state still has the file; leaving it would hide the
    // change from the reviewer). "D" here means a deletion we must mirror.
    if (status.includes("D")) rmSync(dst, { force: true });
    return;
  }
  mkdirSync(dirname(dst), { recursive: true });
  rmSync(dst, { force: true, recursive: true });
  copyFileSync(src, dst);
}
