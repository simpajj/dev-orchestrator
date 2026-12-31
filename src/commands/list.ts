import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { loadProjectStrict, stateRoot, type Task } from "../lib/state.ts";
import { info } from "../lib/ui.ts";
import { table } from "../lib/table.ts";

export interface ListOptions {
  /** Substring filter on task id. */
  pattern?: string;
}

/**
 * Global task list: scans every project's state file under the state root,
 * so cross-repo work is visible from anywhere. `fader list <pattern>` filters
 * by task id substring.
 */
export async function cmdList(opts: ListOptions = {}): Promise<void> {
  const projectsDir = join(stateRoot(), "projects");
  let entries: string[] = [];
  try {
    entries = readdirSync(projectsDir);
  } catch {
    info("No tasks yet. Create one with: fader new <slug>");
    return;
  }

  const rows: Array<{ task: Task; repo: string }> = [];
  const corrupt: string[] = [];
  for (const entry of entries) {
    const dir = join(projectsDir, entry);
    try {
      const { repoRoot, tasks } = loadProjectStrict(dir);
      for (const t of tasks) {
        rows.push({ task: t, repo: basename(repoRoot) || entry });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      // Corrupt state: visible, never silent (recovery hint lives in the message).
      corrupt.push(err instanceof Error ? err.message.split("\n")[0]! : String(err));
    }
  }

  if (opts.pattern) {
    const filtered = rows.filter((r) => r.task.id.includes(opts.pattern!));
    if (filtered.length === 0 && corrupt.length === 0) {
      info(`No tasks matching "${opts.pattern}".`);
      return;
    }
    rows.length = 0;
    rows.push(...filtered);
  }

  if (rows.length === 0 && corrupt.length === 0) {
    info("No tasks. Create one with: fader new <slug>");
    return;
  }

  rows.sort((a, b) => a.task.createdAt.localeCompare(b.task.createdAt));
  info(
    table(
      ["ID", "REPO", "STATUS", "BRANCH", "WORKTREE"],
      rows.map(({ task, repo }) => [task.id, repo, task.status, task.branch, task.worktree]),
    ),
  );
  for (const c of corrupt) {
    info(`⚠ ${c}  (run: fader doctor)`);
  }}
