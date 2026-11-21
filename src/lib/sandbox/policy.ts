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
 *
 * Everything else in the main repo's .git stays non-writable: other
 * branches' refs, packed-refs, config (can hold credentials in some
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
  // .lock sibling for each, since ref updates lock-then-rename.
  const head = readFileSync(join(gitdir, "HEAD"), "utf8").trim();
  const ref = head.match(/^ref:\s*(\S+)$/)?.[1];
  if (ref) {
    for (const suffix of ["", ".lock"]) {
      paths.push(join(commonDir, ref) + suffix); // e.g. .git/refs/heads/dev/x
      paths.push(join(commonDir, "logs", ref) + suffix); // branch reflog
    }
  }
  return paths;
}

/** Augment a policy with git write paths for each writable worktree. */
export function withGitMetadata(policy: SandboxPolicy): SandboxPolicy {
  const gitPaths = policy.writablePaths.flatMap(gitWritePaths);
  return { ...policy, writablePaths: [...policy.writablePaths, ...gitPaths] };
}
