import { existsSync, mkdirSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { dirname, normalize, resolve, sep } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * APFS copy-on-write cloning of untracked directories into new worktrees.
 *
 * Worktrees never contain untracked files, so `node_modules` means a fresh
 * install per task. When configured (`worktree.cloneDirs` in
 * ~/.fader/config.json, per-profile override `profiles.<name>.cloneDirs`),
 * `fader new` / `fader spawn` clone listed directories from the main repo into
 * each new worktree with `cp -c -R` (macOS APFS clonefile: near-zero cost,
 * no data duplication).
 *
 * Safety rules:
 * - Entries must be relative paths that stay inside the repo root — `..`
 *   traversal and absolute paths are rejected (an absolute path would clone
 *   arbitrary filesystem locations into a worktree an agent works in).
 * - Env-protected paths are never cloned. The sandbox denies workers read
 *   access to root-level `.env*` files (lib/sandbox/seatbelt.ts
 *   envDenyPatterns); cloning one into a worktree would place a secrets file
 *   next to the agent. The check covers every path segment — strictly
 *   stricter than the sandbox's root-level rule.
 * - Cloning is best-effort: a `cp -c -R` failure (permissions, ENOSPC; macOS
 *   itself falls back to copyfile(2) on non-APFS/cross-volume targets) is
 *   logged as a warning and never fails worktree creation.
 */

/** Reason shown when an entry is not cloned because of the sandbox's env rules. */
export const ENV_BLOCKED_REASON = "matches the sandbox's env-blocking rules (.env*)";

export type CloneSkipCode = "env" | "invalid" | "missing-src" | "exists-dst";

export interface ClonePlan {
  /** Normalized relative path (as cloned), or the raw entry when invalid. */
  entry: string;
  src: string;
  dst: string;
  action: "clone" | "skip";
  code?: CloneSkipCode;
  reason?: string;
}

/**
 * Validate one cloneDirs entry as a relative path and return it normalized
 * ("./node_modules/" → "node_modules"). Throws on empty entries, absolute
 * paths (leading "/", "~", Windows drive letters) and any ".." segment —
 * i.e. anything that could reach outside the repo root.
 */
export function validateCloneDir(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed) throw new Error("cloneDirs entry is empty");
  if (trimmed.startsWith("/") || trimmed.startsWith("~") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw new Error(`cloneDirs entry must be a relative path, not absolute: "${trimmed}"`);
  }
  let norm = normalize(trimmed);
  // normalize keeps a trailing slash ("./x/" → "x/") — strip it.
  if (norm.length > 1 && norm.endsWith("/")) norm = norm.slice(0, -1);
  if (norm === "." || norm === "") {
    throw new Error(`cloneDirs entry must name something inside the repo, not the repo root itself: "${trimmed}"`);
  }
  if (norm.split("/").includes("..")) {
    throw new Error(`cloneDirs entry must not traverse outside the repo (".."): "${trimmed}"`);
  }
  return norm;
}

/**
 * Validate an entry against a concrete repo root: relative syntax (see
 * validateCloneDir) and containment — the resolved absolute path must stay
 * strictly inside repoRoot. Returns the normalized relative path.
 */
export function resolveCloneDirPath(repoRoot: string, entry: string): string {
  const norm = validateCloneDir(entry);
  const abs = resolve(repoRoot, norm);
  if (abs === repoRoot || !abs.startsWith(repoRoot + sep)) {
    throw new Error(`cloneDirs entry must stay inside the repo root: "${entry}"`);
  }
  return norm;
}

/**
 * True when a normalized relative path matches the sandbox's env-blocking
 * rules: any path segment starting with ".env" (.env, .env.local, and —
 * stricter than the sandbox's root-level rule — nested .env* files/dirs).
 */
export function isEnvBlockedPath(norm: string): boolean {
  return norm.split("/").some((segment) => segment.startsWith(".env"));
}

/**
 * Plan which entries would be cloned from repoRoot into worktree. Pure
 * (existsSync only) so `fader new --dry-run` and tests can use it. Invalid and
 * env-blocked entries are reported as skips with their reason; the plan
 * never throws.
 */
export function planCloneDirs(repoRoot: string, worktree: string, entries: readonly string[]): ClonePlan[] {
  const plans: ClonePlan[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const display = typeof raw === "string" ? raw.trim() : String(raw);
    if (typeof raw !== "string") {
      plans.push({ entry: display, src: "", dst: "", action: "skip", code: "invalid", reason: "cloneDirs entry is not a string" });
      continue;
    }
    let norm: string;
    try {
      norm = resolveCloneDirPath(repoRoot, raw);
    } catch (err) {
      plans.push({
        entry: display || String(raw),
        src: "",
        dst: "",
        action: "skip",
        code: "invalid",
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (seen.has(norm)) continue; // dedupe "./x" vs "x"
    seen.add(norm);
    if (isEnvBlockedPath(norm)) {
      plans.push({ entry: norm, src: "", dst: "", action: "skip", code: "env", reason: ENV_BLOCKED_REASON });
      continue;
    }
    const src = resolve(repoRoot, norm);
    const dst = resolve(worktree, norm);
    if (!existsSync(src)) {
      plans.push({ entry: norm, src, dst, action: "skip", code: "missing-src", reason: "not found in the main repo" });
      continue;
    }
    if (existsSync(dst)) {
      plans.push({ entry: norm, src, dst, action: "skip", code: "exists-dst", reason: "already exists in the worktree" });
      continue;
    }
    plans.push({ entry: norm, src, dst, action: "clone" });
  }
  return plans;
}

export interface CloneSkip {
  entry: string;
  reason: string;
}

export interface CloneOutcome {
  /** Normalized entries that were cloned. */
  cloned: string[];
  /** Entries not cloned, with reasons (missing source, env-blocked, …). */
  skipped: CloneSkip[];
  /** Entries whose `cp -c -R` failed, with the underlying error. */
  failed: CloneSkip[];
}

/** First line of a cp failure (execFile's message embeds the whole stderr). */
function cpError(err: unknown): string {
  const e = err as { message?: string; stderr?: string };
  const line = e.stderr
    ?.split("\n")
    .map((l) => l.trim())
    .filter(Boolean)[0];
  return line ?? e.message ?? String(err);
}

/**
 * Clone the planned entries into the worktree with `cp -c -R` (APFS
 * copy-on-write). Best-effort: per-entry failures are captured in
 * `failed`, never thrown — worktree creation must not break because a
 * cache directory could not be cloned. Missing destination parent
 * directories are created (entries may be nested, e.g.
 * "packages/app/node_modules").
 */
export async function cloneDirsIntoWorktree(
  repoRoot: string,
  worktree: string,
  entries: readonly string[],
): Promise<CloneOutcome> {
  const outcome: CloneOutcome = { cloned: [], skipped: [], failed: [] };
  for (const plan of planCloneDirs(repoRoot, worktree, entries)) {
    if (plan.action !== "clone") {
      outcome.skipped.push({ entry: plan.entry, reason: plan.reason ?? "skipped" });
      continue;
    }
    try {
      mkdirSync(dirname(plan.dst), { recursive: true });
      await run("cp", ["-c", "-R", plan.src, plan.dst]);
      outcome.cloned.push(plan.entry);
    } catch (err) {
      // cp can leave a partially-created destination behind (e.g. it fails
      // mid-copy on xattrs). The plan guarantees dst did not exist before,
      // so removing the remnant is safe and keeps later runs clean.
      try {
        if (existsSync(plan.dst)) rmSync(plan.dst, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
      outcome.failed.push({ entry: plan.entry, reason: cpError(err) });
    }
  }
  return outcome;
}

/** Report a clone outcome on stderr, mirroring the `[env]` copy log style. */
export function logCloneOutcome(outcome: CloneOutcome): void {
  if (outcome.cloned.length > 0) {
    // eslint-disable-next-line no-console
    console.error(`[clone] APFS-cloned into the worktree: ${outcome.cloned.join(", ")}`);
  }
  for (const s of outcome.skipped) {
    // eslint-disable-next-line no-console
    console.error(`[clone] skipped ${s.entry}: ${s.reason}`);
  }
  for (const f of outcome.failed) {
    // eslint-disable-next-line no-console
    console.error(`[clone] WARNING: cp -c -R ${f.entry} failed (${f.reason}) — continuing without it`);
  }
}

export interface CloneDryRun {
  /** Normalized entries that would be cloned. */
  would: string[];
  /**
   * Config-level problems only (invalid paths, env-blocked entries).
   * Operational skips — source not present, destination already there —
   * are normal and stay out of --dry-run output.
   */
  problems: CloneSkip[];
}

/** Summarize a plan for `fader new --dry-run`. */
export function dryRunCloneSummary(plans: ClonePlan[]): CloneDryRun {
  const would: string[] = [];
  const problems: CloneSkip[] = [];
  for (const p of plans) {
    if (p.action === "clone") would.push(p.entry);
    else if (p.code === "env" || p.code === "invalid") problems.push({ entry: p.entry, reason: p.reason ?? "skipped" });
  }
  return { would, problems };
}
