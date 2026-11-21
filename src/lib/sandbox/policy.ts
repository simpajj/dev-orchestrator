import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SandboxPolicy } from "./types.ts";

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
 *
 * Everything else in the main repo's .git stays non-writable: refs outside
 * the dev/ namespace (main, release/* — an agent cannot move the host
 * repo's branches), packed-refs, config (can hold credentials in some
 * setups), hooks.
 */
export function gitWritePaths(worktree: string): string[] {
  const paths: string[] = [];
  let gitdir: string;
  try {
    const dotGit = readFileSync(join(worktree, ".git"), "utf8").trim();
    const m = dotGit.match(/^gitdir:\s*(.+)$/);
    if (!m?.[1]) return paths;
    gitdir = m[1].trim();
  } catch {
    // not a linked worktree (plain .git dir): the worktree itself covers it
    return paths;
  }
  // Per-worktree metadata: index, HEAD, worktree reflog, ORIG_HEAD, MERGE_HEAD.
  paths.push(gitdir);
  // Standard layout guard: gitdir must be <main>/.git/worktrees/<name>.
  // Exotic --git-dir placements would make this derivation wrong — fall
  // back to metadata-only there (add/commit will fail loudly, as before).
  if (basename(dirname(gitdir)) !== "worktrees") return paths;
  const commonDir = dirname(dirname(gitdir)); // <main>/.git
  paths.push(join(commonDir, "objects"));
  // The task's own branch (refs/heads/dev/<slug>) + its reflog — file and
  // .lock sibling for each, since ref updates lock-then-rename. Granting the
  // exact path (not just the namespace dir) keeps commits working even when
  // the task branch is NOT under dev/ (e.g. a task started on an existing
  // feature branch).
  const head = readFileSync(join(gitdir, "HEAD"), "utf8").trim();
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
  return paths;
}

/** Augment a policy with git write paths for each writable worktree. */
export function withGitMetadata(policy: SandboxPolicy): SandboxPolicy {
  const gitPaths = policy.writablePaths.flatMap(gitWritePaths);
  return { ...policy, writablePaths: [...policy.writablePaths, ...gitPaths] };
}
