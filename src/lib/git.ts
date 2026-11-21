import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await run("git", args, { cwd });
    return true;
  } catch {
    return false;
  }
}

/** Resolve the enclosing repository root, or null if cwd is not inside one. */
export async function repoRootFrom(cwd: string): Promise<string | null> {
  try {
    const root = await git(cwd, ["rev-parse", "--show-toplevel"]);
    return root || null;
  } catch {
    return null;
  }
}

export async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  return gitOk(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
}

export async function worktreePathExists(repoRoot: string, worktree: string): Promise<boolean> {
  if (existsSync(worktree)) return true;
  const listed = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  return listed.split("\n").includes(`worktree ${worktree}`);
}

/**
 * Sibling-directory layout: `<parent>/<repo-name>.worktrees/<slug>`
 * Keeps worktrees out of the main tree so `git clean -x -d` and tooling
 * scans never touch them.
 */
export function siblingWorktreePath(repoRoot: string, slug: string): string {
  const parent = dirname(repoRoot);
  const name = basename(repoRoot);
  return join(parent, `${name}.worktrees`, slug);
}

/** Run git and return trimmed stdout. Exported for diff/log plumbing. */
export async function gitOut(cwd: string, args: string[]): Promise<string> {
  return git(cwd, args);
}

/**
 * Expand a leading ~ (or bare ~) to the home directory. Shells only expand
 * ~ at the start of a WORD — a mid-word tilde (e.g. after the `:` in
 * `--repos core:~/web-app`) reaches the CLI literally (verified live:
 * "not a git repository: ~/projects/web-app" for a path that exists).
 */
export function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/**
 * Split a colon-separated --repos spec: trim, drop empties, expand tildes.
 * Dedupe happens later on RESOLVED roots (createMultiRepoTask).
 */
export function parseRepoPaths(spec: string): string[] {
  return spec
    .split(":")
    .map((p) => expandTilde(p.trim()))
    .filter((p) => p.length > 0);
}

export async function currentBranch(cwd: string): Promise<string | null> {
  const branch = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => null);
  return branch && branch !== "HEAD" ? branch : null;
}

/** Resolve a ref to its commit hash, or null if the ref does not exist. */
export async function revParse(cwd: string, ref: string): Promise<string | null> {
  const hash = await git(cwd, ["rev-parse", "--verify", ref]).catch(() => null);
  return hash ?? null;
}

export async function mergeBase(cwd: string, a: string, b: string): Promise<string> {
  return git(cwd, ["merge-base", a, b]);
}

export async function ffUpdateRef(repoRoot: string, source: string, target: string): Promise<void> {
  // Advances `target` to `source` without touching any checkout.
  // Fails on non-fast-forward or if target is checked out in any worktree.
  await git(repoRoot, ["fetch", ".", `${source}:${target}`]);
}

export async function mergeIntoHead(repoRoot: string, branch: string): Promise<void> {
  await git(repoRoot, ["merge", branch, "--no-edit"]);
}

export async function worktreeAdd(
  repoRoot: string,
  worktree: string,
  branch: string,
  base?: string,
): Promise<void> {
  const args = base
    ? ["worktree", "add", "-b", branch, worktree, base]
    : ["worktree", "add", "-b", branch, worktree];
  await git(repoRoot, args);
}

export async function hasUncommittedChanges(worktree: string): Promise<boolean> {
  const status = await git(worktree, ["status", "--porcelain"]);
  return status.length > 0;
}

export async function worktreeRemove(repoRoot: string, worktree: string, force: boolean): Promise<void> {
  const args = ["worktree", "remove", ...(force ? ["--force"] : []), worktree];
  await git(repoRoot, args);
  await git(repoRoot, ["worktree", "prune"]);
}

export async function deleteBranch(repoRoot: string, branch: string, force: boolean): Promise<void> {
  const flag = force ? "-D" : "-d";
  await git(repoRoot, ["branch", flag, branch]);
}

/**
 * Default merge target: the upstream of the current branch if set,
 * otherwise origin/HEAD's target, otherwise "main".
 */
export async function defaultMergeTarget(repoRoot: string): Promise<string> {
  const upstream = await git(repoRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"])
    .then((r) => r.replace(/^origin\//, ""))
    .catch(() => null);
  if (upstream) return upstream;
  const originHead = await git(repoRoot, ["symbolic-ref", "refs/remotes/origin/HEAD"])
    .then((r) => r.replace("refs/remotes/origin/", ""))
    .catch(() => null);
  return originHead ?? "main";
}
