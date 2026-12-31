/**
 * Semantic review walkthroughs: a diff grouped into a logical reading order.
 *
 * The walkthrough is review material, never implementation. It is produced
 * by a read-only Pi pass and cached per task, keyed by the task's HEAD commit.
 */

/** One changed file inside a walkthrough step. */
export interface WalkthroughFile {
  /** Repo-relative path, exactly as it appears in the diff. */
  path: string;
  /** Optional line range, e.g. "12-48" or "9". */
  lineRange?: string;
  /** Why this file belongs in the step. */
  notes: string;
}

/** One logical reading step in the walkthrough. */
export interface WalkthroughStep {
  /** Short imperative title, e.g. "Auth policy moves into the guard". */
  title: string;
  /** Why this step comes here and what to look for. */
  why: string;
  files: WalkthroughFile[];
  /** Optional risk worth pausing on before the next step. */
  riskCallout?: string;
}

/** The structured walkthrough the reviewer reads. */
export interface WalkthroughData {
  /** 2-3 sentence overview of the change. */
  summary: string;
  steps: WalkthroughStep[];
}

/** One file's unified-diff section, for showing code context beside a step. */
export interface WalkthroughPatch {
  /** Repo-relative path, or "<repo>/<path>" for multi-repo tasks. */
  path: string;
  /** Unified diff text for this file (may contain several hunks). */
  patch: string;
}

/** Cached walkthrough metadata (additive to the public JSON shape). */
export interface WalkthroughCacheEntry extends WalkthroughData {
  version: 1;
  taskId: string;
  /** Composite HEAD key: one SHA per repo, or an unborn marker. */
  head: string;
  generatedAt: string;
  /** Model that produced the walkthrough (diagnostics only). */
  model?: string;
  /** Unified-diff sections for the files referenced by the steps. */
  patches?: WalkthroughPatch[];
}

/** One repo's diff slice, gathered exactly like `fader diff <slug>`. */
export interface CollectedRepoDiff {
  /** Directory basename, used in the prompt and fallback headings. */
  name: string;
  repoRoot: string;
  worktree: string;
  branch: string;
  /** Effective base ref (repo-level base wins over the task base). */
  base: string;
  /** Resolved merge-base, or null when it cannot be computed. */
  mergeBase: string | null;
  /** Current HEAD commit, or null for an unborn branch. */
  head: string | null;
  /** Union of committed, uncommitted and untracked paths. */
  files: string[];
  /** `git diff --stat` output (committed vs merge-base). */
  stat: string;
  /** Unified diff text for committed + uncommitted changes (capped). */
  diff: string;
  /** Untracked files (not present in `diff`). */
  untracked: string[];
  /** True when the diff text was capped before reaching the model. */
  truncated: boolean;
  /** Per-file unified diffs extracted from the committed + uncommitted diff. */
  patches: WalkthroughPatch[];
  /** Human-readable problem when the worktree cannot be inspected. */
  error?: string;
}

/** Where a walkthrough came from, for warnings and diagnostics. */
export type WalkthroughSource = "model" | "fallback" | "empty";

export interface GeneratedWalkthrough {
  walkthrough: WalkthroughData;
  /** Diff sections for rendering code context beside the steps. */
  patches: WalkthroughPatch[];
  source: WalkthroughSource;
  /** Present when a model pass failed or its output was rejected. */
  warning?: string;
  /** Prompt/event diagnostics directory (best effort). */
  runDir?: string;
}
