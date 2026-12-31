import { existsSync } from "node:fs";
import { basename } from "node:path";
import { repoRootFrom, siblingWorktreePath, defaultMergeTarget, branchExists, hasCommits, headBranch, worktreePathExists, parseRepoPaths, refExists, resolveFreshBaseRef } from "../lib/git.ts";
import { createMultiRepoTask, createTask, parseBaseEntries, baseForRepo, type BaseEntries } from "../lib/tasks.ts";
import { findTask } from "../lib/state.ts";
import { loadConfig, resolveCloneDirs } from "../lib/config.ts";
import { dryRunCloneSummary, planCloneDirs } from "../lib/clone-dirs.ts";
import { fail, info } from "../lib/ui.ts";

export interface NewOptions {
  slug: string;
  base?: string;
  dryRun?: boolean;
  /** Colon-separated repo paths for a multi-repo task (primary first). */
  repos?: string;
}

export async function cmdNew(opts: NewOptions): Promise<void> {
  const repoRoot = await repoRootFrom(process.cwd());
  const cloneDirs = resolveCloneDirs(loadConfig());
  // Creation needs a repo — single-repo uses the cwd repo; multi-repo takes
  // explicit --repos paths and works from anywhere.
  if (!repoRoot && !opts.repos) {
    fail("not inside a git repository (run from your project, or use --repos for multi-repo)");
  }

  if (opts.dryRun) {
    if (opts.repos) {
      await multiRepoDryRun(opts, cloneDirs);
    } else {
      const branch = `fader/${opts.slug}`;
      const worktree = siblingWorktreePath(repoRoot!, opts.slug);
      // A repo with no commits (unborn HEAD) has no refs: the branch starts
      // empty via an orphan worktree, and any explicit --base is a conflict.
      const unborn = repoRoot ? !(await hasCommits(repoRoot)) : false;
      let shownBase = opts.base ?? "<default merge target>";
      if (repoRoot) {
        if (unborn) {
          shownBase = opts.base ?? ((await headBranch(repoRoot)) ?? "main");
        } else {
          const raw = opts.base ?? (await defaultMergeTarget(repoRoot));
          try {
            shownBase = (await resolveFreshBaseRef(repoRoot, raw)) ?? raw;
          } catch (err) {
            fail(err instanceof Error ? err.message : String(err));
          }
        }
      }
      info("Would run:");
      info("# remotes: not fetched in --dry-run — the real run fetches first and may fork from a newer <remote>/<ref>");
      if (unborn) {
        info(`  git worktree add --orphan -b ${branch} ${worktree}   # no commits yet — branch starts empty`);
      } else {
        info(`  git worktree add -b ${branch} ${worktree} ${shownBase}`);
      }
      info(`# worktree: ${worktree}`);
      info(`# branch:   ${branch}${opts.base ? "" : unborn ? "  (starts empty — repo has no commits)" : "  (from default merge target)"}`);
      if (unborn) {
        if (opts.base) {
          info(`# CONFLICT: --base ${opts.base}: repo has no commits yet — omit --base; the branch starts empty`);
        }
      } else if (shownBase !== "<default merge target>" && !(await refExists(repoRoot!, shownBase))) {
        info(`# CONFLICT: base ${opts.base} does not exist locally or on remotes (git fetch --all may help)`);
      }
      // cloneDirs: what would be APFS-cloned into the new worktree, plus
      // config-level problems (invalid paths, env-protected entries).
      const { would, problems } = dryRunCloneSummary(planCloneDirs(repoRoot!, worktree, cloneDirs));
      if (would.length > 0) info(`# would clone (APFS): ${would.join(", ")}`);
      for (const p of problems) info(`# clone skipped: ${p.entry} — ${p.reason}`);
    }
    return;
  }

  // An already-registered task is reported as-is, never a branch conflict —
  // re-running `fader new` is idempotent for registered tasks. Returns true when
  // the existing task was reported (caller returns without creating).
  const reportExisting = async (primaryRoot: string | null): Promise<boolean> => {
    const existing = primaryRoot ? findTask(primaryRoot, opts.slug) : undefined;
    if (!existing) return false;
    const repoList = existing.repos ?? [{ repoRoot: "", worktree: existing.worktree, branch: existing.branch }];
    const missing = repoList.filter((r) => !existsSync(r.worktree));
    if (missing.length > 0) {
      fail(
        `task ${opts.slug} is registered but worktree(s) are missing ` +
          `(${missing.map((m) => m.worktree).join(", ")}) — fader clean ${opts.slug} first`,
      );
    }
    info(`Task ${existing.id} already exists:`);
    for (const r of existing.repos ?? []) info(`  ${basename(r.repoRoot)}: ${r.worktree} (${r.branch})`);
    info(`Next: fader start ${existing.id} (interactive) or fader spawn ${existing.id} --prompt ... (headless)`);
    return true;
  };

  let task;
  if (opts.repos) {
    const repoPaths = parseRepoPaths(opts.repos);
    if (repoPaths.length < 2) fail("--repos expects two or more colon-separated repo paths");
    if (await reportExisting(await repoRootFrom(repoPaths[0]!))) return;
    try {
      task = await createMultiRepoTask(repoPaths, opts.slug, opts.base, cloneDirs);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    info(`Created multi-repo task ${task.id}:`);
    for (const r of task.repos ?? []) info(`  ${basename(r.repoRoot)}: ${r.worktree} (${r.branch})`);
  } else {
    if (await reportExisting(repoRoot)) return;
    try {
      task = await createTask(repoRoot!, opts.slug, opts.base, cloneDirs);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    info(`Created task ${task.id}`);
    info(`  git worktree add -b ${task.branch} ${task.worktree} ${task.base}`);
  }
  info(`Next: fader start ${task.id} (interactive) or fader spawn ${task.id} --prompt ... (headless)`);
}

/**
 * Multi-repo dry run: resolve every repo and print the planned worktree,
 * branch and merge target per repo — plus conflicts (branch/worktree
 * already existing) that creation would hit. Nothing is created.
 */
async function multiRepoDryRun(opts: NewOptions, cloneDirs: string[]): Promise<void> {
  const repoPaths = parseRepoPaths(opts.repos!);
  if (repoPaths.length < 2) fail("--repos expects two or more colon-separated repo paths");
  let baseSpecs: BaseEntries;
  try {
    baseSpecs = parseBaseEntries(opts.base);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  const branch = `fader/${opts.slug}`;
  const resolvedNames: string[] = [];
  info(`Would run (multi-repo, ${repoPaths.length} repos, primary first):`);
  info("# remotes: not fetched in --dry-run — the real run fetches first and may fork from a newer <remote>/<ref>");
  for (const p of repoPaths) {
    const root = await repoRootFrom(p);
    if (!root) {
      info(`  ${p}\n    NOT a git repository — creation would fail here`);
      continue;
    }
    resolvedNames.push(basename(root));
    const worktree = siblingWorktreePath(root, opts.slug);
    const scoped = baseForRepo(root, baseSpecs!);
    const unborn = !(await hasCommits(root));
    let target: string;
    let raw: string | undefined;
    if (unborn) {
      target = (await headBranch(root)) ?? "main";
    } else {
      raw = scoped ?? (await defaultMergeTarget(root).catch(() => "<default merge target>"));
      target = raw === "<default merge target>" ? raw : ((await resolveFreshBaseRef(root, raw).catch(() => null)) ?? raw);
    }
    const conflicts: string[] = [];
    if (await branchExists(root, branch)) conflicts.push(`branch ${branch} already exists`);
    if (await worktreePathExists(root, worktree)) conflicts.push(`worktree path already exists: ${worktree}`);
    if (unborn) {
      if (scoped) conflicts.push(`--base ${scoped}: repo has no commits yet — omit --base for it; the branch starts empty`);
    } else if (target !== "<default merge target>" && !(await refExists(root, target))) {
      conflicts.push(`base ${raw} does not exist locally or on remotes (git fetch --all may help)`);
    }
    info(`  ${basename(root)} (${root})`);
    if (unborn) {
      info(`    git worktree add --orphan -b ${branch} ${worktree}   # no commits yet — branch starts empty`);
    } else {
      info(`    git worktree add -b ${branch} ${worktree} ${target}`);
    }
    for (const c of conflicts) info(`    CONFLICT: ${c}`);
    const clones = dryRunCloneSummary(planCloneDirs(root, worktree, cloneDirs));
    if (clones.would.length > 0) info(`    would clone (APFS): ${clones.would.join(", ")}`);
    for (const p of clones.problems) info(`    clone skipped: ${p.entry} — ${p.reason}`);
  }
  for (const name of baseSpecs!.scoped.keys()) {
    if (!resolvedNames.includes(name)) {
      info(`  CONFLICT: --base ${name}:… matches no repo (repos: ${resolvedNames.join(", ") || "none"})`);
    }
  }
  info(`# one task record, owned by the primary (first) repo`);
}
