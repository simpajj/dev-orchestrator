import type { Config, ProfileConfig, ProfileParamConfig, ProfileSandboxConfig } from "./config.ts";
import { expandTilde } from "./git.ts";
import { ISSUE_PLACEHOLDERS } from "./issue.ts";

/**
 * Workflow profiles: named presets in ~/.fader/config.json under `profiles`
 * that turn `fader spawn --issue <id> --profile <name>` into one command for
 * a repeatable headless flow (e.g. bug-fix: multi-repo, prompt template,
 * draft-PR closing). Explicit CLI flags override profile values; the
 * profile is metadata for spawn only — nothing here weakens the sandbox,
 * grants, or the risk-assessment conventions that every worker gets.
 */

/** Names owned by --issue substitution; custom params may never shadow them. */
export const RESERVED_PARAM_NAMES: readonly string[] = ISSUE_PLACEHOLDERS;

/** Placeholder-safe custom parameter names (same shape as {{name}}). */
export const PARAM_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

export interface ResolvedProfile {
  name: string;
  /** Repo paths, primary first, tilde-expanded (may be a single repo). */
  repos?: string[];
  prompt?: string;
  /** Tilde-expanded prompt template path. */
  promptFile?: string;
  /** Declared custom parameters (validated; defaults resolved at spawn). */
  params?: Record<string, ProfileParamConfig>;
  /** Per-profile sandbox settings (merged with the global sandbox block). */
  sandbox?: ProfileSandboxConfig;
  closing: "commit" | "pr" | "none";
  review: boolean;
  /** Plan-first execution: plan-only run, human approval before implementation. */
  plan: boolean;
  /** Read-only investigation/audit run: worktree writes denied, Markdown report saved. */
  readOnly: boolean;
  /** Run fader challenge automatically when implementation completes. */
  adversarial: boolean;
  model?: string;
  thinking?: string;
  /** Directories APFS-cloned into new worktrees (overrides worktree.cloneDirs). */
  cloneDirs?: string[];
}

function validateProfileParams(name: string, raw: unknown): Record<string, ProfileParamConfig> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`profile "${name}" params must be an object map of parameter names to specs`);
  }
  const out: Record<string, ProfileParamConfig> = {};
  for (const [param, spec] of Object.entries(raw as Record<string, unknown>)) {
    if (!PARAM_NAME_RE.test(param)) {
      throw new Error(
        `profile "${name}" params.${param}: invalid parameter name (use a letter followed by letters, digits, "-" or "_")`,
      );
    }
    if (RESERVED_PARAM_NAMES.includes(param)) {
      throw new Error(
        `profile "${name}" params.${param}: reserved placeholder name — ${RESERVED_PARAM_NAMES.map((p) => `{{${p}}}`).join(", ")} come from --issue`,
      );
    }
    if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
      throw new Error(`profile "${name}" params.${param} must be an object`);
    }
    const s = spec as Record<string, unknown>;
    if (s.required !== undefined && typeof s.required !== "boolean") {
      throw new Error(`profile "${name}" params.${param}.required must be a boolean`);
    }
    if (s.default !== undefined && typeof s.default !== "string") {
      throw new Error(`profile "${name}" params.${param}.default must be a string`);
    }
    if (s.description !== undefined && typeof s.description !== "string") {
      throw new Error(`profile "${name}" params.${param}.description must be a string`);
    }
    out[param] = {
      ...(s.required !== undefined ? { required: s.required } : {}),
      ...(s.default !== undefined ? { default: s.default } : {}),
      ...(s.description !== undefined ? { description: s.description } : {}),
    };
  }
  return out;
}

function validateProfileSandbox(name: string, raw: unknown): ProfileSandboxConfig | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`profile "${name}" sandbox must be an object`);
  }
  const s = raw as Record<string, unknown>;
  if (s.allowedHosts !== undefined && !Array.isArray(s.allowedHosts)) {
    throw new Error(`profile "${name}" sandbox.allowedHosts must be an array`);
  }
  return {
    ...(s.allowedHosts !== undefined ? { allowedHosts: s.allowedHosts as string[] } : {}),
  };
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
    params: validateProfileParams(name, cfg.params),
    sandbox: validateProfileSandbox(name, cfg.sandbox),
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

/**
 * Parse repeatable `--param key=value` arguments. The equals form keeps
 * values containing "=" intact (split on the first one). Empty keys and
 * placeholder-unsafe names fail before any task or prompt work.
 */
export function parseParamArgs(args: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const arg of args) {
    const raw = String(arg);
    const eq = raw.indexOf("=");
    if (eq < 0) throw new Error(`--param expects <key>=<value>, got "${raw}"`);
    const key = raw.slice(0, eq).trim();
    const value = raw.slice(eq + 1);
    if (!key) throw new Error(`--param expects <key>=<value>, got "${raw}" (empty key)`);
    if (!PARAM_NAME_RE.test(key)) {
      throw new Error(
        `invalid --param name "${key}" (use a letter followed by letters, digits, "-" or "_")`,
      );
    }
    out[key] = value;
  }
  return out;
}

/**
 * Validate supplied --param values against a profile and apply defaults.
 * Required params fail with their description; unknown keys fail rather
 * than being silently ignored (a typo must not change a headless run).
 */
export function resolveProfileParams(
  profile: Pick<ResolvedProfile, "name" | "params"> | undefined,
  supplied: Record<string, string>,
): Record<string, string> {
  const suppliedKeys = Object.keys(supplied);
  if (!profile) {
    if (suppliedKeys.length > 0) {
      throw new Error("--param requires --profile <name> — custom parameters belong to a profile");
    }
    return {};
  }

  const specs = profile.params ?? {};
  for (const key of suppliedKeys) {
    if (!Object.prototype.hasOwnProperty.call(specs, key)) {
      const allowed = Object.keys(specs);
      throw new Error(
        allowed.length > 0
          ? `unknown --param "${key}" for profile "${profile.name}" (allowed: ${allowed.join(", ")})`
          : `unknown --param "${key}" for profile "${profile.name}" (the profile defines no params)`,
      );
    }
  }

  const resolved: Record<string, string> = {};
  for (const [key, spec] of Object.entries(specs)) {
    if (Object.prototype.hasOwnProperty.call(supplied, key)) {
      resolved[key] = supplied[key]!;
    } else if (spec.default !== undefined) {
      resolved[key] = spec.default;
    } else if (spec.required) {
      throw new Error(
        `missing required --param "${key}" for profile "${profile.name}"` +
          (spec.description ? ` — ${spec.description}` : ""),
      );
    }
  }
  return resolved;
}
