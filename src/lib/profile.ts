import type { Config, ProfileConfig } from "./config.ts";
import { expandTilde } from "./git.ts";

/**
 * Workflow profiles: named presets in ~/.dev/config.json under `profiles`
 * that turn `dev spawn --issue <id> --profile <name>` into one command for
 * a repeatable headless flow (e.g. bug-fix: multi-repo, prompt template,
 * draft-PR closing). Explicit CLI flags override profile values; the
 * profile is metadata for spawn only — nothing here weakens the sandbox,
 * grants, or the risk-assessment conventions that every worker gets.
 */

export interface ResolvedProfile {
  name: string;
  /** Repo paths, primary first, tilde-expanded (may be a single repo). */
  repos?: string[];
  prompt?: string;
  /** Tilde-expanded prompt template path. */
  promptFile?: string;
  closing: "commit" | "pr" | "none";
  review: boolean;
  /** Plan-first execution: plan-only run, human approval before implementation. */
  plan: boolean;
  /** Read-only investigation/audit run: worktree writes denied, Markdown report saved. */
  readOnly: boolean;
  /** Run dev challenge automatically when implementation completes. */
  adversarial: boolean;
  model?: string;
  thinking?: string;
  /** Directories APFS-cloned into new worktrees (overrides worktree.cloneDirs). */
  cloneDirs?: string[];
}

/**
 * Resolve a named profile from config. Throws with an actionable message
 * when the profile does not exist (listing the known names — typos should
 * not silently fall back to defaults).
 */
export function resolveProfile(config: Config, name: string): ResolvedProfile {
  const cfg: ProfileConfig | undefined = config.profiles?.[name];
  if (!cfg) {
    const known = Object.keys(config.profiles ?? {});
    throw new Error(
      known.length > 0
        ? `no profile "${name}" in config (known: ${known.join(", ")})`
        : `no profile "${name}" in config (no profiles configured — see docs/workflows.md "Profiles")`,
    );
  }
  if (cfg.prompt !== undefined && cfg.promptFile !== undefined) {
    throw new Error(`profile "${name}" sets both prompt and promptFile — pick one`);
  }
  return {
    name,
    repos: cfg.repos?.map((p) => expandTilde(p.trim())).filter((p) => p.length > 0),
    prompt: cfg.prompt,
    promptFile: cfg.promptFile ? expandTilde(cfg.promptFile) : undefined,
    closing: cfg.closing ?? "commit",
    review: cfg.review ?? false,
    plan: cfg.plan ?? false,
    readOnly: cfg.readOnly ?? false,
    adversarial: cfg.adversarial ?? false,
    model: cfg.model,
    thinking: cfg.thinking,
    cloneDirs: cfg.cloneDirs,
  };
}
