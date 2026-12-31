import { isAbsolute, normalize } from "node:path";
import { CONFIG_DEFAULTS, type Config } from "../config.ts";

/**
 * Pure config-composition rules for `fader init`.
 *
 * The command layer asks the questions and performs the atomic write; this
 * module decides what the resulting `~/.fader/config.json` contains. Every
 * key that init does not own (profiles, sandbox.allowedHosts, prompts,
 * execution, notify, …) is preserved untouched.
 */

/** Credential source for the sandboxed GitHub/Linear grants. */
export type CredentialMode = "skip" | "1password" | "env";

export const CREDENTIAL_MODES: readonly CredentialMode[] = ["skip", "1password", "env"];

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type TerminalPreference = "auto" | "rex" | "tmux";

/** Recommended default for new configs: clone dependency dirs, not install. */
export const DEFAULT_INIT_CLONE_DIRS = ["node_modules"];

export interface InitAnswers {
  defaultModel: string;
  defaultThinking: string;
  terminalBackend: TerminalPreference;
  credentialMode: CredentialMode;
  /** 1Password refs, required only in `1password` mode. */
  ghToken?: string;
  linearToken?: string;
  onePasswordSigning?: boolean;
  /**
   * APFS-cloned directories for new worktrees. Undefined preserves the
   * existing config; [] explicitly disables cloning.
   */
  cloneDirs?: string[];
}

/** A valid 1Password secret reference. Literal secrets are never stored. */
export function isSecretRef(value: string | undefined): boolean {
  return typeof value === "string" && /^op:\/\/[^\s]+$/.test(value.trim());
}

/** Throw for a value that would land as a plaintext secret in config.json. */
export function assertSecretRef(field: string, value: string | undefined): void {
  if (value === undefined) return;
  const trimmed = value.trim();
  if (trimmed.length === 0) return;
  if (!isSecretRef(trimmed)) {
    throw new Error(
      `${field} must be a 1Password op:// reference (got a literal value). ` +
        "Use an op:// ref or the FADER_GH_TOKEN / FADER_LINEAR_API_KEY environment variables — " +
        "literal secrets are never written to config.json.",
    );
  }
}

/** Normalize user-entered clone directories: relative, inside the repo, deduped. */
export function normalizeCloneDirs(entries: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const normalized = normalize(trimmed);
    if (isAbsolute(normalized) || normalized === ".." || normalized.startsWith("../")) {
      throw new Error(`cloneDirs entries must stay inside the repo: "${entry}"`);
    }
    const key = normalized.replace(/\/+$/, "");
    if (!key || key === "." || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Parse the one-line interactive answer for worktree.cloneDirs. `none` or
 * an empty answer means no cloning.
 */
export function parseCloneDirsAnswer(answer: string): string[] {
  const trimmed = answer.trim();
  if (!trimmed || /^(none|-|no)$/i.test(trimmed)) return [];
  const entries = trimmed
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return normalizeCloneDirs(entries);
}

export function normalizeTerminalBackend(value: string): TerminalPreference {
  const v = value.trim().toLowerCase();
  if (v === "auto" || v === "rex" || v === "tmux") return v;
  throw new Error(`terminal backend must be auto, rex, or tmux (got "${value}")`);
}

export function normalizeThinking(value: string): string {
  const v = value.trim().toLowerCase();
  if ((THINKING_LEVELS as readonly string[]).includes(v)) return v;
  throw new Error(`thinking level must be one of ${THINKING_LEVELS.join("|")} (got "${value}")`);
}

/**
 * Pre-fill answers from the current config so the wizard never discards an
 * existing choice. `envCredentials` lets `--yes` recognize env-based auth.
 */
export function defaultInitAnswers(
  existing: Partial<Config>,
  options: { envCredentials?: boolean } = {},
): InitAnswers {
  const grants = existing.sandbox?.toolGrants;
  const hasRefs = Boolean(grants?.ghToken?.trim() || grants?.linearToken?.trim());
  const credentialMode: CredentialMode = hasRefs
    ? "1password"
    : options.envCredentials
      ? "env"
      : "skip";

  const backend = existing.terminal?.backend;
  const thinking = existing.defaultThinking?.trim().toLowerCase();
  return {
    defaultModel: existing.defaultModel?.trim() || CONFIG_DEFAULTS.defaultModel,
    defaultThinking:
      thinking && (THINKING_LEVELS as readonly string[]).includes(thinking)
        ? thinking
        : CONFIG_DEFAULTS.defaultThinking,
    terminalBackend:
      backend === "auto" || backend === "rex" || backend === "tmux" ? backend : "auto",
    credentialMode,
    ...(grants?.ghToken?.trim() ? { ghToken: grants.ghToken.trim() } : {}),
    ...(grants?.linearToken?.trim() ? { linearToken: grants.linearToken.trim() } : {}),
    onePasswordSigning: grants?.onePasswordSigning ?? true,
    cloneDirs:
      existing.worktree?.cloneDirs !== undefined
        ? normalizeCloneDirs(existing.worktree.cloneDirs)
        : [...DEFAULT_INIT_CLONE_DIRS],
  };
}

/**
 * Compose the new config from the existing one and the wizard answers.
 *
 * Guarantees:
 * - unknown/existing keys (profiles, sandbox.allowedHosts, prompts,
 *   execution, notify, …) survive untouched;
 * - the input object is never mutated;
 * - literal secrets are rejected before anything reaches disk.
 */
export function mergeInitConfig(existing: Partial<Config>, answers: InitAnswers): Config {
  const merged = structuredClone(existing) as Config;

  merged.defaultModel = answers.defaultModel.trim() || CONFIG_DEFAULTS.defaultModel;
  merged.defaultThinking = normalizeThinking(
    answers.defaultThinking || CONFIG_DEFAULTS.defaultThinking,
  );

  const backend = normalizeTerminalBackend(answers.terminalBackend);
  merged.terminal = { ...(existing.terminal ?? {}), backend };

  if (answers.cloneDirs !== undefined) {
    merged.worktree = {
      ...(existing.worktree ?? {}),
      cloneDirs: normalizeCloneDirs(answers.cloneDirs),
    };
  }

  if (answers.credentialMode === "1password") {
    assertSecretRef("sandbox.toolGrants.ghToken", answers.ghToken);
    assertSecretRef("sandbox.toolGrants.linearToken", answers.linearToken);
    const grants = { ...(existing.sandbox?.toolGrants ?? {}) };
    const ghToken = answers.ghToken?.trim();
    const linearToken = answers.linearToken?.trim();
    if (ghToken) grants.ghToken = ghToken;
    else delete grants.ghToken;
    if (linearToken) grants.linearToken = linearToken;
    else delete grants.linearToken;
    if (answers.onePasswordSigning !== undefined) {
      grants.onePasswordSigning = answers.onePasswordSigning;
    } else {
      grants.onePasswordSigning = grants.onePasswordSigning ?? true;
    }
    merged.sandbox = { ...(existing.sandbox ?? {}), toolGrants: grants };
  } else if (answers.credentialMode === "env") {
    // Credentials come from FADER_GH_TOKEN / FADER_LINEAR_API_KEY: never keep
    // stale op:// refs that would mask an unset env var. Other grants and
    // network allowlist entries stay as configured.
    const grants = { ...(existing.sandbox?.toolGrants ?? {}) };
    delete grants.ghToken;
    delete grants.linearToken;
    merged.sandbox = { ...(existing.sandbox ?? {}), toolGrants: grants };
  } else {
    // skip / local-only: leave token refs unset, keep grants and hosts.
    // Explicitly selecting this mode clears refs the user chose to drop.
    if (existing.sandbox?.toolGrants !== undefined) {
      const grants = { ...existing.sandbox.toolGrants };
      delete grants.ghToken;
      delete grants.linearToken;
      merged.sandbox = { ...existing.sandbox, toolGrants: grants };
    }
  }

  return merged;
}
