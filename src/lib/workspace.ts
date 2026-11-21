import { basename } from "node:path";
import { writeFileSync } from "node:fs";

/**
 * Workspace map for multi-repo tasks: the agent's description of every
 * worktree it owns, in work order. Used in headless prompts (appended to
 * the user prompt) and interactive starts (appended to the system prompt
 * via --append-system-prompt) — without it, an interactive agent lands in
 * the primary worktree with no idea the others exist or are writable.
 */
export function workspaceMap(repos: Array<{ worktree: string; repoRoot: string }>): string {
  const lines = [
    "",
    "",
    "---",
    "",
    "You own the following worktrees for this task, in this order:",
  ];
  repos.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.worktree} (repo: ${basename(r.repoRoot)})${i === 0 ? " — work here first" : " — then here"}`);
  });
  lines.push("", "Work sequentially in the listed order. These are the only directories you should modify.");
  // The .env copies in each worktree are developer-only: the sandbox denies
  // agent reads. Saying so up front saves the agent a confusing EPERM and a
  // guessing game when tests reference env vars.
  lines.push(
    "",
    "Root-level .env* files in these worktrees are developer-only and unreadable in your sandbox.",
    "Run tests against services the developer starts; never expect env values from those files.",
  );
  return lines.join("\n");
}

/**
 * Write the workspace map into the worker run dir (NOT the worktree — the
 * repo must stay clean) and return the path, ready for
 * pi --append-system-prompt <path>.
 */
export function writeWorkspaceMap(runDir: string, repos: Array<{ worktree: string; repoRoot: string }>): string {
  const path = `${runDir}/workspace.md`;
  writeFileSync(path, workspaceMap(repos));
  return path;
}
