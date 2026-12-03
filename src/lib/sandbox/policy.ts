import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SandboxPolicy } from "./types.ts";
import { realPath, regexLiteral } from "./seatbelt.ts";

/** Pi's default session store for a working directory (verified layout). */
export function sessionStorePath(): string {
  return join(homedir(), ".pi", "agent", "sessions");
}

/**
 * Git write paths for a linked worktree.
 *
 * A worktree's .git is a FILE pointing at <repo>/.git/worktrees/<name>/
 * (index, HEAD, worktree reflog, MERGE_/ORIG_HEAD live there). But a COMMIT
 * needs the SHARED parts of the main repo's .git too:
 * - objects/  — every new blob/tree/commit (git's tmp_obj_* tempfile lives
 *               here; denying it yields "unable to create temporary file:
 *               Operation not permitted" — verified live in a sandboxed
 *               worker commit attempt)
 * - the task's OWN branch ref + reflog (files and .lock siblings — ref
 *               updates create the .lock first, then rename)
 * - the ORCHESTRATOR'S branch namespace: refs/heads/dev/ (every task branch
 *               is dev/<slug>). Without it agents cannot create or switch
 *               branches at all — they hit EPERM and fall back to scratch
 *               clones. dev/* is our namespace: the orchestrator owns the
 *               entire subtree, agents may branch under it.
 * - refs/remotes/ + its reflog — git push and git fetch UPDATE
 *               remote-tracking refs there; denying it makes every push
 *               fail at the final ref update (after the upload succeeded).
 * - packed-refs.lock — rebase's ref transaction takes the packed-refs lock
 *               even for loose-ref updates (verified live: `git rebase`
 *               logs "Unable to create '…/packed-refs.lock': Operation not
 *               permitted" per ref update without it — noise that teaches
 *               agents the sandbox blocks rebase and invites workarounds).
 *               The lock is transient and authority-free; packed-refs
 *               itself stays NON-writable: it stores the host repo's
 *               branches (often the ONLY storage for a cloned repo's refs;
 *               a write grant would let a worker repoint main).
 *
 * Everything else in the main repo's .git stays non-writable: refs outside
 * the dev/ namespace (main, release/* — an agent cannot move the host
 * repo's branches), packed-refs, config (can hold credentials in some
 * setups), hooks.
 */
export function gitWritePaths(worktree: string): string[] {
  const dirs = worktreeGitDirs(worktree);
  if (!dirs) return [];
  // Per-worktree metadata: index, HEAD, worktree reflog, ORIG_HEAD, MERGE_HEAD.
  const paths: string[] = [dirs.gitdir];
  // Standard layout guard: gitdir must be <main>/.git/worktrees/<name>.
  // Exotic --git-dir placements would make this derivation wrong — fall
  // back to metadata-only there (add/commit will fail loudly, as before).
  if (!dirs.commonDir) return paths;
  const commonDir = dirs.commonDir;
  paths.push(join(commonDir, "objects"));
  // The task's own branch (refs/heads/dev/<slug>) + its reflog — file and
  // .lock sibling for each, since ref updates lock-then-rename. Granting the
  // exact path (not just the namespace dir) keeps commits working even when
  // the task branch is NOT under dev/ (e.g. a task started on an existing
  // feature branch).
  const head = readFileSync(join(dirs.gitdir, "HEAD"), "utf8").trim();
  const ref = head.match(/^ref:\s*(\S+)$/)?.[1];
  if (ref) {
    for (const suffix of ["", ".lock"]) {
      paths.push(join(commonDir, ref) + suffix); // e.g. .git/refs/heads/dev/x
      paths.push(join(commonDir, "logs", ref) + suffix); // branch reflog
    }
  }
  // Namespace grants (directories → subpath allows): branch creation under
  // the orchestrator's dev/* namespace, and remote-tracking refs for
  // push/fetch. Grant the PARENT dirs (refs/remotes, logs/refs/remotes):
  // git creates leading directories top-down, and in a repo that has never
  // pushed, refs/remotes does not exist yet — a grant on refs/remotes/origin
  // alone would leave mkdir(refs/remotes) denied (verified live). Creating
  // remotes' dirs is harmless: remote-tracking refs hold no authority.
  paths.push(
    join(commonDir, "refs/heads/dev"),
    join(commonDir, "logs/refs/heads/dev"),
    join(commonDir, "refs/remotes"),
    join(commonDir, "logs/refs/remotes"),
  );
  paths.push(join(commonDir, "packed-refs.lock"));
  return paths;
}

/**
 * Git write REGEXPS for a linked worktree — tool state files in the shared
 * .git that can't be granted as paths without over-granting.
 *
 * gh-stack (the `gh stack` extension for stacked PRs) keeps its state in
 * the COMMON git dir as flat files: `gh-stack` (stack catalog),
 * `gh-stack.lock`, `gh-stack-operation.lock` (every mutation opens this
 * FIRST), `gh-stack-rebase-state`, `gh-stack-modify-state`,
 * `gh-stack-migration` (+ `.pre-worktree-migration` backups). Atomic saves
 * write a DOT-PREFIXED temp sibling (`.gh-stack-<n>`) and rename. Verified
 * live: without these grants the very first `gh stack rebase|push|sync`
 * dies with "acquiring stack operation lock: … operation not permitted" —
 * and agents fall back to manual cherry-pick rebuilds that bypass the tool
 * (and its push semantics). One namespace regex covers the whole family
 * (including a legacy `.git/gh-stack/` catalog directory) while the rest of
 * .git stays non-writable: config (credentials), hooks, packed-refs (host
 * branches) do not match.
 */
export function gitWritePathRegexps(worktree: string): string[] {
  const dirs = worktreeGitDirs(worktree);
  if (!dirs?.commonDir) return [];
  return [`^${regexLiteral(realPath(dirs.commonDir))}/\\.?gh-stack`];
}

/**
 * Parse a linked worktree's .git file: per-worktree gitdir plus — when the
 * standard <main>/.git/worktrees/<name> layout holds — the shared common
 * dir. Null for plain repos (no .git FILE): the worktree itself covers it.
 */
function worktreeGitDirs(worktree: string): { gitdir: string; commonDir?: string } | null {
  try {
    const dotGit = readFileSync(join(worktree, ".git"), "utf8").trim();
    const m = dotGit.match(/^gitdir:\s*(.+)$/);
    if (!m?.[1]) return null;
    const gitdir = m[1].trim();
    // Standard layout guard: gitdir must be <main>/.git/worktrees/<name>.
    // Exotic --git-dir placements would make the common-dir derivation wrong.
    if (basename(dirname(gitdir)) !== "worktrees") return { gitdir };
    return { gitdir, commonDir: dirname(dirname(gitdir)) }; // <main>/.git
  } catch {
    return null; // not a linked worktree (plain .git dir)
  }
}

/** Augment a policy with git write paths for each writable worktree. */
export function withGitMetadata(policy: SandboxPolicy): SandboxPolicy {
  const gitPaths = policy.writablePaths.flatMap(gitWritePaths);
  const gitRegexps = policy.writablePaths.flatMap(gitWritePathRegexps);
  return {
    ...policy,
    writablePaths: [...policy.writablePaths, ...gitPaths],
    writablePathRegexps: [...(policy.writablePathRegexps ?? []), ...gitRegexps],
  };
}
