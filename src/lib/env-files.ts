import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Environment-file propagation into worktrees — FOR DEVELOPERS ONLY.
 *
 * Worktrees don't carry untracked files (.env, .env.local, …) — developers
 * need them to start services from the worktree directories. This copies
 * UNTRACKED root-level `.env*` files from the main repo into the worktree
 * and marks them in the repo-wide `.git/info/exclude` so `git add -A` can
 * NEVER stage them (the copied file must not leak into the implementation
 * branch).
 *
 * AGENTS DO NOT GET THESE FILES: the sandbox profile denies read access to
 * root-level .env* files in worktrees/snapshots (envDenyPatterns), so a
 * worker cannot read secrets even though the file is present on disk.
 * Agents run tests against services the developers start; they never need
 * the env values themselves.
 *
 * Per-worktree exclude files (<gitdir>/info/exclude) are NOT honored by git
 * for worktrees — verified empirically — hence the common-dir exclude.
 *
 * Idempotent: safe to run at creation and on every launch (a refresh picks
 * up edits made to the main repo's .env after the task was created).
 */

/** Untracked root-level `.env*` FILES (not dirs) in the main repo. */
export function untrackedEnvFiles(repoRoot: string): string[] {
  try {
    return readdirSync(repoRoot).filter((f) => {
      if (!f.startsWith(".env")) return false;
      try {
        return statSync(join(repoRoot, f)).isFile();
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

async function isTracked(repoRoot: string, file: string): Promise<boolean> {
  try {
    await run("git", ["ls-files", "--error-unmatch", file], { cwd: repoRoot });
    return true;
  } catch {
    return false;
  }
}

/** Append excludes to the COMMON git dir's info/exclude (repo-wide, idempotent). */
async function excludeFromStaging(repoRoot: string, files: string[]): Promise<void> {
  let commonDir = repoRoot + "/.git";
  try {
    const { stdout } = await run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: repoRoot });
    commonDir = stdout.trim();
  } catch {
    // fall back to the default location
  }
  const excludeFile = join(commonDir, "info", "exclude");
  mkdirSync(join(commonDir, "info"), { recursive: true });
  let current = "";
  try {
    current = readExclude(excludeFile, "utf8");
  } catch {
    current = "";
  }
  const lines: string[] = [];
  for (const f of files) {
    const marker = `# added by dev-orchestrator (worktree env file, do not commit): ${f}`;
    if (current.includes(marker)) continue;
    lines.push(marker, f);
  }
  if (lines.length > 0) appendFileSync(excludeFile, "\n" + lines.join("\n") + "\n");
}

// readFileSync import kept local to avoid churn in callers
import { readFileSync as readExclude } from "node:fs";

/**
 * Copy untracked .env* files from repoRoot into the worktree and exclude
 * them from staging. Returns the copied file names. Idempotent; a refresh
 * overwrites the worktree copies with the CURRENT main-repo content.
 */
export async function copyEnvFiles(repoRoot: string, worktree: string): Promise<string[]> {
  const copied: string[] = [];
  for (const file of untrackedEnvFiles(repoRoot)) {
    if (await isTracked(repoRoot, file)) continue; // worktree already has it via git
    const src = join(repoRoot, file);
    if (!existsSync(src)) continue;
    copyFileSync(src, join(worktree, file));
    copied.push(file);
  }
  if (copied.length > 0) {
    await excludeFromStaging(repoRoot, copied);
  }
  return copied;
}

import { reposOf, type Task } from "./state.ts";

/** Refresh env files for every repo of a task (call before launches). */
export async function refreshTaskEnvFiles(task: Task, fallbackRepoRoot: string): Promise<string[]> {
  const all: string[] = [];
  for (const r of reposOf(task, fallbackRepoRoot)) {
    try {
      all.push(...(await copyEnvFiles(r.repoRoot, r.worktree)));
    } catch {
      // env refresh is best-effort; the launch proceeds regardless
    }
  }
  return all;
}
