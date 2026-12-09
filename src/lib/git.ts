import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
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

/** Configured remote names, in git's (`git remote`) order. */
export async function listRemotes(repoRoot: string): Promise<string[]> {
  const out = await git(repoRoot, ["remote"]).catch(() => "");
  return out
    .split("\n")
    .map((r) => r.trim())
    .filter(Boolean);
}

/** Best-effort fetch deadline per remote (a slow network must not hang a task). */
const FETCH_TIMEOUT_MS = 30_000;

export interface FetchOutcome {
  /** Remotes fetched successfully. Empty when none are configured. */
  fetched: string[];
  /** Per-remote failures; task creation continues from local refs. */
  failed: Array<{ remote: string; reason: string }>;
}

function fetchFailureReason(err: unknown, timeoutMs: number): string {
  const e = err as { stderr?: string; message?: string; killed?: boolean };
  if (e?.killed) return `timed out after ${Math.round(timeoutMs / 1000)}s`;
  const text = (e?.stderr || e?.message || String(err)).trim();
  return text.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "unknown error";
}

/**
 * Fetch every configured remote (quiet, best-effort) so remote-tracking refs
 * are current before a new task's base is resolved. Each remote gets its own
 * deadline and GIT_TERMINAL_PROMPT=0; failures are reported to the caller, and
 * task creation continues from whatever refs are already local — offline work
 * is never blocked. No-op when the repo has no remotes.
 */
export async function fetchRemotes(repoRoot: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<FetchOutcome> {
  const remotes = await listRemotes(repoRoot);
  const results = await Promise.all(
    remotes.map(async (remote) => {
      try {
        await run("git", ["fetch", "--quiet", remote], {
          cwd: repoRoot,
          maxBuffer: 64 * 1024 * 1024,
          timeout: timeoutMs,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        });
        return { remote, ok: true as const };
      } catch (err) {
        return { remote, ok: false as const, reason: fetchFailureReason(err, timeoutMs) };
      }
    }),
  );
  const outcome: FetchOutcome = { fetched: [], failed: [] };
  for (const r of results) {
    if (r.ok) outcome.fetched.push(r.remote);
    else outcome.failed.push({ remote: r.remote, reason: r.reason });
  }
  return outcome;
}

/** Is `ancestor` reachable from `descendant`? (false when either is missing) */
export async function isAncestor(repoRoot: string, ancestor: string, descendant: string): Promise<boolean> {
  return gitOk(repoRoot, ["merge-base", "--is-ancestor", ancestor, descendant]);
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

/** Does <ref> resolve to a commit here? (branch, tag, SHA, remote ref). */
export async function refExists(repoRoot: string, ref: string): Promise<boolean> {
  return gitOk(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
}

/**
 * Resolve a base ref to something usable: the local ref wins; else
 * `<remote>/<ref>` for each configured remote (a stacked branch deleted
 * locally but alive on the remote). Returns null when nothing resolves.
 * Throws when the ref lives on several remotes — ambiguous, let the user pick.
 */
export async function resolveBaseRef(repoRoot: string, ref: string): Promise<string | null> {
  if (await refExists(repoRoot, ref)) return ref;
  const matches: string[] = [];
  for (const remote of await listRemotes(repoRoot)) {
    const candidate = `${remote}/${ref}`;
    if (await refExists(repoRoot, candidate)) matches.push(candidate);
  }
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`base ref "${ref}" is ambiguous across remotes: ${matches.join(", ")}`);
  }
  return null;
}

/**
 * Creation-time base resolution: after fetchRemotes, a local branch that is
 * strictly behind a remote-tracking counterpart resolves to
 * `<remote>/<ref>` instead, so a new task never forks from a stale local
 * branch. Unpushed local commits still win (local ahead or diverged), and
 * remote-tracking refs, tags and SHAs resolve unchanged. Callers that skip
 * the fetch still get the last-known remote state.
 */
export async function resolveFreshBaseRef(repoRoot: string, ref: string): Promise<string | null> {
  const remoteTracking =
    ref.startsWith("refs/remotes/") ||
    (await gitOk(repoRoot, ["show-ref", "--verify", "--quiet", `refs/remotes/${ref}`]));
  if (remoteTracking) return ref;
  const localBranch = await gitOk(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${ref}`]);
  if (!localBranch) return resolveBaseRef(repoRoot, ref);
  const local = await revParse(repoRoot, ref);
  if (!local) return resolveBaseRef(repoRoot, ref);

  // Upstream first, then the same-named branch on each remote (a local
  // stacked branch often has no upstream set).
  const candidates: string[] = [];
  const upstream = await git(repoRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${ref}@{upstream}`]).catch(
    () => "",
  );
  if (upstream) candidates.push(upstream);
  for (const remote of await listRemotes(repoRoot)) {
    const candidate = `${remote}/${ref}`;
    if (!candidates.includes(candidate)) candidates.push(candidate);
  }

  for (const candidate of candidates) {
    if (!(await refExists(repoRoot, candidate))) continue;
    const tip = await revParse(repoRoot, candidate);
    if (!tip || tip === local) continue;
    if (await isAncestor(repoRoot, local, candidate)) return candidate;
  }
  return ref;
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
 * ~ at the start of a word — a mid-word tilde (e.g. after the `:` in
 * `--repos core:~/web-app`) reaches the CLI literally, and an existing path
 * fails with "not a git repository: ~/projects/web-app".
 */
export function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/**
 * Split a colon-separated --repos spec: trim, drop empties, expand tildes.
 * Dedupe happens later on resolved roots (createMultiRepoTask).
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

/** Check out an existing branch into a new worktree (no -b). */
export async function worktreeCheckout(repoRoot: string, worktree: string, branch: string): Promise<void> {
  await git(repoRoot, ["worktree", "add", worktree, branch]);
}

/** Branch checked out at a registered worktree, or null (unregistered path,
 *  bare entry, or detached HEAD). */
export async function worktreeBranchAt(repoRoot: string, worktree: string): Promise<string | null> {
  const listed = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  // git resolves worktree paths in its output (macOS /var → /private/var);
  // normalize the caller's path the same way when it exists on disk.
  let target = worktree;
  try {
    target = realpathSync(worktree);
  } catch {
    // missing dir — compare raw
  }
  let current: string | null = null;
  for (const line of listed.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
    else if ((current === target || current === worktree) && line.startsWith("branch ")) {
      return line.slice("branch ".length).replace("refs/heads/", "");
    }
  }
  return null;
}

export async function hasUncommittedChanges(worktree: string): Promise<boolean> {
  const status = await git(worktree, ["status", "--porcelain"]);
  return status.length > 0;
}

/** Prune stale worktree registrations (directories deleted out from under git). */
export async function pruneWorktrees(repoRoot: string): Promise<void> {
  await git(repoRoot, ["worktree", "prune"]);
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

/** True when HEAD resolves to a commit; false for an empty (unborn) repo. */
export async function hasCommits(repoRoot: string): Promise<boolean> {
  return gitOk(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
}

/** Current branch name via symbolic-ref — works on an unborn HEAD (where
 *  rev-parse --abbrev-ref fails). Null on a detached HEAD. */
export async function headBranch(repoRoot: string): Promise<string | null> {
  const name = await git(repoRoot, ["symbolic-ref", "--short", "HEAD"]).catch(() => null);
  return name || null;
}

/**
 * Create a worktree on a branch with no commits (unborn repo): the task
 * branch starts empty and gets its history from the first commit made in
 * it. Requires the explicit --orphan switch (git >= 2.42).
 */
export async function worktreeAddOrphan(repoRoot: string, worktree: string, branch: string): Promise<void> {
  await git(repoRoot, ["worktree", "add", "--orphan", "-b", branch, worktree]);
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
