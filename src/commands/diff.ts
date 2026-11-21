import { existsSync } from "node:fs";
import { basename } from "node:path";
import { gitOut, mergeBase, repoRootFrom } from "../lib/git.ts";
import { findTask, findTaskAnywhere, reposOf, type Task } from "../lib/state.ts";
import { fail, info } from "../lib/ui.ts";

export interface DiffOptions {
  slug: string;
  statOnly?: boolean;
}

/**
 * Show everything `dev merge` would bring in, per repo: commits on the task
 * branch, committed diff vs the merge-base, and uncommitted changes.
 */
export async function cmdDiff(opts: DiffOptions): Promise<void> {
  const repoRoot = await repoRootFrom(process.cwd());
  if (!repoRoot) fail("not inside a git repository (run from your project, or use --repo)");

  const task: Task | undefined = findTask(repoRoot, opts.slug) ?? findTaskAnywhere(opts.slug);
  if (!task) fail(`no task "${opts.slug}" (dev list to see tasks)`);

  const repos = reposOf(task, repoRoot);
  info(`Task ${task.id} — ${repos.length} repo${repos.length > 1 ? "s" : ""}`);
  info("");

  for (const r of repos) {
    if (!existsSync(r.worktree)) {
      info(`── ${basename(r.repoRoot)} (${r.branch}): worktree missing — ${r.worktree}`);
      info("");
      continue;
    }
    const mb = await mergeBase(r.worktree, task.base, "HEAD").catch(() => null);
    const from = mb ?? task.base;

    info(`── ${basename(r.repoRoot)} (${r.branch} from ${task.base})`);

    const commits = await gitOut(r.worktree, ["log", "--oneline", `${from}..HEAD`]).catch(() => "");
    info(commits ? "  Commits:" : "  Commits: (none yet — changes may be uncommitted)");
    if (commits) for (const line of commits.split("\n")) info(`    ${line}`);

    const committedStat = await gitOut(r.worktree, ["diff", "--stat", from, "HEAD"]).catch(() => "");
    const uncommittedStat = await gitOut(r.worktree, ["diff", "--stat"]).catch(() => "");
    const untracked = await gitOut(r.worktree, ["ls-files", "--others", "--exclude-standard"]).catch(() => "");

    if (untracked) info(`  Untracked files:\n    ${untracked.split("\n").join("\n    ")}`);
    info("  Diffstat (committed vs base):");
    info(committedStat ? indent(committedStat) : "    (no committed changes)");
    if (uncommittedStat) {
      info("  Diffstat (uncommitted):");
      info(indent(uncommittedStat));
    }
    info("");

    if (opts.statOnly) continue;

    info(`  ── full diff (committed vs base) ──`);
    const committed = await gitOut(r.worktree, ["diff", from, "HEAD"]).catch(() => "");
    if (committed) process.stdout.write(indent(committed) + "\n");
    else info("  (none)");
    info(`  ── full diff (uncommitted) ──`);
    const dirty = await gitOut(r.worktree, ["diff"]).catch(() => "");
    if (dirty) process.stdout.write(indent(dirty) + "\n");
    else info("  (none)");
    info("");
  }
}

function indent(text: string): string {
  return text.split("\n").map((l) => (l ? "  " + l : l)).join("\n");
}
