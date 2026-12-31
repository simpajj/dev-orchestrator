import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize } from "node:path";
import type { ToolGrants } from "./sandbox/grants.ts";
import { DEFAULT_THRESHOLDS, type MonitorThresholds } from "./monitor/types.ts";
import { DEFAULT_LANGUAGE_CONFIG, type LanguageConfig } from "./monitor/lang.ts";
import { DEFAULT_RECOVERY_CONFIG, type RecoveryConfig } from "./recovery.ts";
import {
  DEFAULT_SUBAGENT_CONFIG,
  resolveSubagentConfig,
  type ResolvedSubagentConfig,
  type SubagentConfig,
} from "./subagent-config.ts";

/** Process-supervision timeouts (spec §4). All in seconds in the file. */
export interface ProcessTimeouts {
  /**
   * Authoritative per-command deadline (seconds). The agent's own timeout
   * is advisory: honored when shorter, capped by this when longer or
   * absent. null disables the harness deadline (the agent's timeout, if
   * any, still applies — but an absent one means unbounded). Default 600.
   */
  commandTimeoutSeconds: number | null;
  /** SIGTERM grace before SIGKILL (seconds). Default 5. */
  terminationGraceSeconds: number;
  /** Hard bound on the whole cleanup phase (seconds). Default 10. */
  cleanupTimeoutSeconds: number;
}

/** Worker execution limits enforced outside the agent (supervisor). */
export interface ExecutionLimits {
  /** Overall worker deadline per run (minutes). null = unbounded. */
  maxDurationMinutes: number | null;
  /**
   * Estimated-cost budget per run (USD), from provider-reported usage.
   * This is an estimate from captured events, not billing data — enforced
   * only as far as evidence exists, and recorded separately.
   */
  maxEstimatedCostUsd: number | null;
}

/** Adversarial challenge settings (fader challenge / fader spawn --adversarial). */
export interface ChallengeConfig {
  /** Maximum diff-scoped mutants to try per challenge (default 25). */
  maxMutants?: number;
  /** Per-mutant test-run deadline in seconds (default 120). */
  mutantTimeoutSeconds?: number;
  /** Whole adversarial-agent pass deadline in seconds (default 900). */
  attackTimeoutSeconds?: number;
  /**
   * Explicit verification command. A string runs through the shell; an
   * array is executed directly. When absent, the repo's own test script is
   * discovered (package.json test:unit/test, then Makefile test).
   */
  testCommand?: string | string[];
}

export interface ResolvedChallengeConfig {
  maxMutants: number;
  mutantTimeoutSeconds: number;
  attackTimeoutSeconds: number;
  testCommand?: string | string[];
}

/** The `execution` config block: monitoring, recovery, language, process
 *  supervision and budget limits. Every field optional; defaults below. */
export interface ExecutionConfig {
  monitoring?: {
    enabled?: boolean;
    thresholds?: Partial<MonitorThresholds>;
  };
  recovery?: Partial<RecoveryConfig>;
  language?: Partial<LanguageConfig>;
  process?: Partial<ProcessTimeouts>;
  limits?: Partial<ExecutionLimits>;
  /** Read-only research sub-agents (subagent_research tool). */
  subagent?: SubagentConfig;
  /** Adversarial verification (fader challenge). */
  challenge?: ChallengeConfig;
}

export interface Config {
  /** Default OpenRouter model for launched agents. */
  defaultModel: string;
  /** Default thinking level passed to `pi --thinking`. */
  defaultThinking: string;
  /** Sandbox network allowlist (destination hosts, subdomain-matched). */
  sandbox?: {
    allowedHosts?: string[];
    /**
     * Named tool grants for sandboxed workers (see lib/sandbox/grants.ts).
     * Default: all on — the keychain stays denied either way. Zero-secret
     * model: gh auth is injected by the gateway's TLS-interception MITM and
     * linear by the localhost GraphQL broker; workers hold no credentials.
     * Secret refs (`op://…` read via the 1Password CLI) go in
     * toolGrants.ghToken / toolGrants.linearToken; FADER_GH_TOKEN /
     * FADER_LINEAR_API_KEY env vars override them.
     */
    toolGrants?: ToolGrants;
  };
  /**
   * Terminal backend for sessions created by fader start/spawn. "auto" picks
   * rex when its server is reachable, else tmux; see lib/backends/index.ts.
   */
  terminal?: {
    backend?: "auto" | "rex" | "tmux";
  };
  /**
   * Completion notifications (terminal bell + macOS notification via
   * osascript) from fader watch/wait and the review supervisor. Default: on.
   */
  notify?: boolean;
  /**
   * Instruction-text overrides for launched agents. Each replaces the
   * built-in section entirely when set; see lib/conventions.ts for the
   * defaults and precedence (repo AGENTS.md still wins where it defines a
   * different format).
   */
  prompts?: {
    /** Commit-message conventions. */
    commit?: string;
    /** Pull-request-description conventions. */
    pullRequest?: string;
    /** Verification (test-running) conventions. */
    verification?: string;
    /** Read-only investigation/audit report conventions. */
    report?: string;
    /**
     * Extra mandatory human-review triggers appended to the built-in
     * DEFAULT_RISK_GUIDELINES (e.g. billing, trading, payments). Additive
     * only: it cannot replace or weaken the built-in guidelines.
     */
    riskAddendum?: string;
  };
  /**
   * Worktree-creation behavior: untracked directories APFS-cloned
   * (`cp -c -R`) from the main repo into each new worktree created by
   * `fader new` / `fader spawn` — e.g. ["node_modules"] avoids a fresh install
   * per task. Relative paths inside the repo only; env-protected paths
   * (.env*) are never cloned. See lib/clone-dirs.ts. Default: [].
   */
  worktree?: {
    cloneDirs?: string[];
  };
  /**
   * Named workflow profiles for `fader spawn --profile <name>`: presets for
   * repos, prompt template, closing instruction, review opt-in and model.
   * Explicit CLI flags override profile values. See docs/workflows.md "Profiles".
   */
  profiles?: Record<string, ProfileConfig>;
  /**
   * Execution reliability: monitoring, recovery, language checks, process
   * supervision and limits. See docs/execution.md "Execution monitoring and recovery".
   */
  execution?: ExecutionConfig;
}

/** One declared custom profile parameter (see Config.profiles). */
export interface ProfileParamConfig {
  /** Fail the spawn when neither --param nor a default supplies a value. */
  required?: boolean;
  /** Value used when --param is absent. */
  default?: string;
  /** Human-readable explanation shown when a required param is missing. */
  description?: string;
}

/** Per-profile sandbox overrides (currently only the network allowlist). */
export interface ProfileSandboxConfig {
  /**
   * Additional destination hosts for tasks spawned with this profile.
   * Merged (unioned) with the global sandbox.allowedHosts. Entries may be
   * host, host:port, or a full URL; `{{<param>}}` placeholders are
   * substituted from the profile's resolved params. Wildcards are rejected
   * here so a profile cannot silently widen the network boundary.
   */
  allowedHosts?: string[];
}

/** One named workflow profile (see Config.profiles). */
export interface ProfileConfig {
  /** Repo paths, primary first (multi-repo tasks, like --repos a:b). */
  repos?: string[];
  /** Inline prompt template. Mutually exclusive with promptFile. */
  prompt?: string;
  /** Path to a prompt template file. Mutually exclusive with prompt. */
  promptFile?: string;
  /**
   * Custom template parameters for `fader spawn --param <key>=<value>`.
   * Declared params may be required and/or provide a default. The reserved
   * --issue placeholders (issue, title, slug, linearBranch) are rejected.
   */
  params?: Record<string, ProfileParamConfig>;
  /** Per-profile sandbox settings, merged with the global sandbox block. */
  sandbox?: ProfileSandboxConfig;
  /**
   * Closing instruction appended after the conventions document:
   * "commit" (default) commits and stops — the built-in behavior;
   * "pr" commits, pushes, and opens a draft pull request; "none" omits
   * any closing instruction (profiles whose prompt handles closure itself).
   */
  closing?: "commit" | "pr" | "none";
  /** Opt into the implementation → review workflow (like --review). */
  review?: boolean;
  /**
   * Plan-first execution (like --plan): the spawn produces a reviewable plan
   * and stops — a human approves with fader approve before implementation.
   */
  plan?: boolean;
  /**
   * Read-only investigation/audit run (like --read-only): the sandbox denies
   * writes inside the worktree, the worker returns a Markdown report, and
   * the closing instruction is forced to "none".
   */
  readOnly?: boolean;
  /** Run fader challenge automatically when implementation completes. */
  adversarial?: boolean;
  /** Default model override for tasks spawned with this profile. */
  model?: string;
  /** Default thinking-level override for tasks spawned with this profile. */
  thinking?: string;
  /**
   * Directories APFS-cloned into new worktrees for tasks spawned with this
   * profile — overrides worktree.cloneDirs entirely (an explicit empty list
   * disables cloning for the profile). See lib/clone-dirs.ts.
   */
  cloneDirs?: string[];
}

/** Built-in config defaults (no file overrides). Exported for `fader init`. */
export const CONFIG_DEFAULTS: Readonly<Config> = {
  defaultModel: "z-ai/glm-5.3-flash",
  defaultThinking: "max",
};

const DEFAULTS: Config = { ...CONFIG_DEFAULTS };

// --- execution defaults ------------------------------------------------------

export const DEFAULT_PROCESS_TIMEOUTS: ProcessTimeouts = {
  commandTimeoutSeconds: 600,
  terminationGraceSeconds: 5,
  cleanupTimeoutSeconds: 10,
};

export const DEFAULT_EXECUTION_LIMITS: ExecutionLimits = {
  maxDurationMinutes: null,
  maxEstimatedCostUsd: null,
};

export const DEFAULT_CHALLENGE_CONFIG: ResolvedChallengeConfig = {
  maxMutants: 25,
  mutantTimeoutSeconds: 120,
  attackTimeoutSeconds: 900,
};

/**
 * Fully-resolved execution config (defaults + file overrides).
 */
export interface ResolvedExecution {
  monitoring: { enabled: boolean; thresholds: MonitorThresholds };
  recovery: RecoveryConfig;
  language: LanguageConfig;
  process: ProcessTimeouts;
  limits: ExecutionLimits;
  subagent: ResolvedSubagentConfig;
  challenge: ResolvedChallengeConfig;
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function nonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function resolveChallengeConfig(config: ChallengeConfig | undefined): ResolvedChallengeConfig {
  return {
    maxMutants: nonNegativeInt(config?.maxMutants, DEFAULT_CHALLENGE_CONFIG.maxMutants),
    mutantTimeoutSeconds: positiveInt(
      config?.mutantTimeoutSeconds,
      DEFAULT_CHALLENGE_CONFIG.mutantTimeoutSeconds,
    ),
    attackTimeoutSeconds: positiveInt(
      config?.attackTimeoutSeconds,
      DEFAULT_CHALLENGE_CONFIG.attackTimeoutSeconds,
    ),
    ...(config?.testCommand !== undefined ? { testCommand: config.testCommand } : {}),
  };
}

export function resolveExecution(exec: ExecutionConfig | undefined): ResolvedExecution {
  return {
    monitoring: {
      enabled: exec?.monitoring?.enabled ?? true,
      thresholds: { ...DEFAULT_THRESHOLDS, ...exec?.monitoring?.thresholds },
    },
    recovery: { ...DEFAULT_RECOVERY_CONFIG, ...exec?.recovery },
    language: { ...DEFAULT_LANGUAGE_CONFIG, ...exec?.language },
    process: { ...DEFAULT_PROCESS_TIMEOUTS, ...exec?.process },
    limits: { ...DEFAULT_EXECUTION_LIMITS, ...exec?.limits },
    subagent: resolveSubagentConfig(exec?.subagent),
    challenge: resolveChallengeConfig(exec?.challenge),
  };
}

export { DEFAULT_SUBAGENT_CONFIG, type SubagentConfig };

/**
 * Effective cloneDirs for a task: the profile's list when set (an explicit
 * override, even an empty one), else `worktree.cloneDirs`, else []. Entries
 * are trimmed; non-strings and empties dropped; deduped by normalized path
 * ("./node_modules" counts as "node_modules"). Syntax/containment
 * validation happens per repo in lib/clone-dirs.ts.
 */
export function resolveCloneDirs(config: Config, profile?: { cloneDirs?: string[] } | null): string[] {
  const raw = profile?.cloneDirs ?? config.worktree?.cloneDirs ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const key = normalize(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function globalConfigPath(): string {
  return join(process.env.FADER_STATE_ROOT ?? join(homedir(), ".fader"), "config.json");
}

/** Exposed for tests and for callers that need the path. */
export function configPath(): string {
  return globalConfigPath();
}

/** Load config: built-in defaults, overridden by ~/.fader/config.json if present. */
export function loadConfig(): Config {
  try {
    const raw = JSON.parse(readFileSync(globalConfigPath(), "utf8")) as Partial<Config>;
    return { ...DEFAULTS, ...raw };
  } catch (err) {
    // A malformed config silently reintroduces defaults — including an empty
    // network allowlist and missing tool grants (gateways 403 all egress,
    // tokens never resolve). Never silent.
    console.error(
      `[fader config] ${globalConfigPath()} unreadable — using defaults. ` +
        `Fix or remove it: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { ...DEFAULTS };
  }
}

/**
 * Save config atomically: tmp file in the same directory, fsync, rename.
 * Creates ~/.fader if needed. Never leaves a partial config file.
 */
export function saveConfig(config: Config): void {
  const path = globalConfigPath();
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.config.json.tmp-${process.pid}`);
  const data = JSON.stringify(config, null, 2) + "\n";
  const fd = openSync(tmp, "w", 0o600);
  try {
    // The mode argument only applies when the temp file is created; a stale
    // temp file from an interrupted run could be more permissive.
    fchmodSync(fd, 0o600);
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/**
 * Add a host to the persistent sandbox allowlist, idempotently. Writes the
 * global config file; running gateways pick it up via their live config
 * reader on the next decision.
 */
export function addAllowedHost(host: string): void {
  const config = loadConfig();
  const list = config.sandbox?.allowedHosts ?? [];
  const canonical = host.trim().toLowerCase().replace(/\.$/, "");
  if (!canonical || list.some((h) => h.toLowerCase() === canonical)) return;
  const allowedHosts = [...list, host.trim()];
  config.sandbox = { ...config.sandbox, allowedHosts };
  saveConfig(config);
}
