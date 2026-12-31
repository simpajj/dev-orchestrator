import { colorEnabled } from "../lib/dashboard/ansi.ts";
import { repoRootFrom } from "../lib/git.ts";
import { findTask, findTaskAnywhere, reposOf, type Task } from "../lib/state.ts";
import { fail, info } from "../lib/ui.ts";
import {
  readWalkthroughCache,
  shortHeadKey,
  walkthroughCachePath,
  writeWalkthroughCache,
  WALKTHROUGH_CACHE_VERSION,
} from "../lib/walkthrough/cache.ts";
import { renderWalkthrough, walkthroughPromptLines } from "../lib/walkthrough/render.ts";
import {
  answerWalkthroughQuestion,
  collectTaskDiffs,
  collectTaskHeadKey,
  generateWalkthrough,
  type WalkthroughRepoInput,
} from "../lib/walkthrough/run.ts";
import type {
  WalkthroughCacheEntry,
  WalkthroughData,
  WalkthroughPatch,
} from "../lib/walkthrough/types.ts";

export interface WalkthroughOptions {
  slug: string;
  /** Regenerate even when the cached HEAD key matches. */
  refresh?: boolean;
  /** Print raw JSON instead of the terminal rendering. */
  json?: boolean;
  /** Reviewer question: fast read-only Q&A pass. */
  ask?: string;
  /** Render only the cache (used by fader ui). Never calls the model. */
  cached?: boolean;
  /** Wrap width for terminal rendering (fader ui passes its pane width). */
  width?: number;
  /** Force ANSI colors for an ANSI-capable preview pane (fader ui). */
  color?: boolean;
  /** full: inline diff hunks; summary: "[N] ▸ diff: X lines" placeholders. */
  diffs?: "full" | "summary";
  /** 1-based diff indices forced open / closed over --diffs. */
  expandedDiffs?: number[];
  collapsedDiffs?: number[];
}

function taskRepos(task: Task, fallbackRoot: string): WalkthroughRepoInput[] {
  return reposOf(task, fallbackRoot).map((repo) => ({
    repoRoot: repo.repoRoot,
    worktree: repo.worktree,
    branch: repo.branch,
    base: repo.base ?? task.base,
  }));
}

function primaryRoot(task: Task, fallbackRoot: string): string {
  return task.repos?.[0]?.repoRoot ?? fallbackRoot;
}

function render(
  walkthrough: WalkthroughData,
  width: number | undefined,
  patches: readonly WalkthroughPatch[],
  color: boolean | undefined,
  diffs: "full" | "summary" | undefined,
  expandedDiffs: readonly number[] | undefined,
  collapsedDiffs: readonly number[] | undefined,
): void {
  for (const line of renderWalkthrough(walkthrough, {
    ...(width !== undefined ? { width } : {}),
    ...(patches.length > 0 ? { patches } : {}),
    ...(color === true ? { styled: colorEnabled() } : {}),
    ...(diffs !== undefined ? { diffMode: diffs } : {}),
    ...(expandedDiffs !== undefined && expandedDiffs.length > 0 ? { expandedDiffs } : {}),
    ...(collapsedDiffs !== undefined && collapsedDiffs.length > 0 ? { collapsedDiffs } : {}),
  })) {
    info(line);
  }
}

function jsonText(
  walkthrough: WalkthroughData,
  patches: readonly WalkthroughPatch[],
): string {
  // The public shape is summary + steps, plus optional diff patches for
  // renderers. Cache metadata (HEAD, timestamps) stays in the cache file.
  return JSON.stringify(
    {
      summary: walkthrough.summary,
      steps: walkthrough.steps,
      ...(patches.length > 0 ? { patches } : {}),
    },
    null,
    2,
  );
}

/**
 * Older cache entries (before diff context) carry no patches. Backfill them
 * once from the current diff and rewrite the cache, so the fader ui preview
 * does not run git on every 2s refresh. Never calls a model.
 */
async function withPatches(
  entry: WalkthroughCacheEntry,
  repos: WalkthroughRepoInput[],
  cacheFile: string,
): Promise<WalkthroughCacheEntry> {
  if (entry.patches !== undefined) return entry;
  const diffs = await collectTaskDiffs(repos);
  const patches = diffs.flatMap((diff) => diff.patches);
  const updated: WalkthroughCacheEntry = { ...entry, patches };
  try {
    writeWalkthroughCache(cacheFile, updated);
  } catch {
    // Rendering still works; a later cache hit retries the backfill.
  }
  return updated;
}

/**
 * `fader walkthrough <slug>` — a semantic review tour of the task's diff.
 * The diff scope matches `fader diff`: merge-base, uncommitted changes and
 * untracked files. Generation is a read-only Pi pass; the result is cached
 * per task and invalidated when HEAD moves.
 */
export async function cmdWalkthrough(opts: WalkthroughOptions): Promise<void> {
  const repoRoot = await repoRootFrom(process.cwd());
  const task: Task | undefined =
    (repoRoot ? findTask(repoRoot, opts.slug) : undefined) ?? findTaskAnywhere(opts.slug);
  if (!task) fail(`no task "${opts.slug}" (fader list to see tasks)`);

  const fallbackRoot = repoRoot ?? task.repos?.[0]?.repoRoot ?? task.worktree;
  const cacheRoot = primaryRoot(task, fallbackRoot);
  const repos = taskRepos(task, fallbackRoot);
  const headKey = await collectTaskHeadKey(repos);
  const cacheFile = walkthroughCachePath(cacheRoot, task.id);

  // Q&A is always fresh: answer from the live worktree and diff, never a
  // stale cached narrative.
  if (opts.ask !== undefined) {
    const question = opts.ask.trim();
    if (!question) fail("--ask needs a question");
    const diffs = await collectTaskDiffs(repos);
    if (process.stderr.isTTY) console.error("fader walkthrough: answering the reviewer question…");
    const cache = readWalkthroughCache(cacheFile, headKey, task.id);
    const answer = await answerWalkthroughQuestion({
      taskId: task.id,
      ...(task.issue ? { issue: task.issue } : {}),
      question,
      repos: diffs,
      primaryRepoRoot: cacheRoot,
      ...(cache.status === "hit" ? { cachedSummary: cache.entry.summary } : {}),
    });
    if (!answer.ok) {
      fail(`walkthrough Q&A failed: ${answer.error ?? "unknown error"}`);
    }
    info(answer.answer);
    return;
  }

  // Cache-only mode backs the fader ui Walkthrough tab: it must stay fast and
  // must never launch a model.
  if (opts.cached) {
    const cached = readWalkthroughCache(cacheFile, headKey, task.id);
    if (cached.status === "hit") {
      const entry = await withPatches(cached.entry, repos, cacheFile);
      if (opts.json) info(jsonText(entry, entry.patches ?? []));
      else
        render(
          entry,
          opts.width,
          entry.patches ?? [],
          opts.color,
          opts.diffs,
          opts.expandedDiffs,
          opts.collapsedDiffs,
        );
      return;
    }
    const state =
      cached.status === "stale" ? "stale" : cached.status === "invalid" ? "invalid" : "missing";
    for (const line of walkthroughPromptLines(state, task.id)) info(line);
    return;
  }

  if (!opts.refresh) {
    const cached = readWalkthroughCache(cacheFile, headKey, task.id);
    if (cached.status === "hit") {
      const entry = await withPatches(cached.entry, repos, cacheFile);
      if (opts.json) info(jsonText(entry, entry.patches ?? []));
      else
        render(
          entry,
          opts.width,
          entry.patches ?? [],
          opts.color,
          opts.diffs,
          opts.expandedDiffs,
          opts.collapsedDiffs,
        );
      return;
    }
  }

  const diffs = await collectTaskDiffs(repos);
  if (diffs.some((diff) => diff.files.length > 0) && process.stderr.isTTY) {
    console.error("fader walkthrough: generating the semantic walkthrough…");
  }
  const generated = await generateWalkthrough({
    taskId: task.id,
    ...(task.issue ? { issue: task.issue } : {}),
    repos: diffs,
    primaryRepoRoot: cacheRoot,
  });

  if (generated.warning) {
    console.error(`fader walkthrough: ${generated.warning}`);
  }

  const walkthrough = generated.walkthrough;
  if (generated.source === "model" || generated.source === "empty") {
    const entry: WalkthroughCacheEntry = {
      version: WALKTHROUGH_CACHE_VERSION,
      taskId: task.id,
      head: headKey,
      generatedAt: new Date().toISOString(),
      summary: walkthrough.summary,
      steps: walkthrough.steps,
      ...(generated.patches.length > 0 ? { patches: generated.patches } : {}),
    };
    try {
      writeWalkthroughCache(cacheFile, entry);
    } catch (err) {
      console.error(
        `fader walkthrough: could not cache the walkthrough: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (opts.json) info(jsonText(walkthrough, generated.patches));
    else
      render(
        walkthrough,
        opts.width,
        generated.patches,
        opts.color,
        opts.diffs,
        opts.expandedDiffs,
        opts.collapsedDiffs,
      );
    return;
  }

  if (opts.json) info(jsonText(walkthrough, generated.patches));
  else {
    render(
      walkthrough,
      opts.width,
      generated.patches,
      opts.color,
      opts.diffs,
      opts.expandedDiffs,
      opts.collapsedDiffs,
    );
    console.error(
      `fader walkthrough: fallback file order shown (HEAD ${shortHeadKey(headKey)}); nothing was cached`,
    );
  }
}

