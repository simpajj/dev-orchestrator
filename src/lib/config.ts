import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolGrants } from "./sandbox/grants.ts";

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
     * toolGrants.ghToken / toolGrants.linearToken; DEV_GH_TOKEN /
     * DEV_LINEAR_API_KEY env vars override them.
     */
    toolGrants?: ToolGrants;
  };
  /**
   * Terminal backend for sessions created by dev start/spawn. "auto" picks
   * rex when its server is reachable, else tmux; see lib/backends/index.ts.
   */
  terminal?: {
    backend?: "auto" | "rex" | "tmux";
  };
  /**
   * Completion notifications (terminal bell + macOS notification via
   * osascript) from dev watch/wait and the review supervisor. Default: on.
   */
  notify?: boolean;
  /**
   * Instruction-text overrides for launched agents. Both replace the
   * built-in section entirely when set; see lib/conventions.ts for the
   * defaults and precedence (repo AGENTS.md still wins where it defines a
   * different format).
   */
  prompts?: {
    /** Commit-message conventions. */
    commit?: string;
    /** Pull-request-description conventions. */
    pullRequest?: string;
  };
}

const DEFAULTS: Config = {
  defaultModel: "z-ai/glm-5.3-flash",
  defaultThinking: "max",
};

function globalConfigPath(): string {
  return join(process.env.DEV_STATE_ROOT ?? join(homedir(), ".dev"), "config.json");
}

/** Exposed for tests and for callers that need the path. */
export function configPath(): string {
  return globalConfigPath();
}

/** Load config: built-in defaults, overridden by ~/.dev/config.json if present. */
export function loadConfig(): Config {
  try {
    const raw = JSON.parse(readFileSync(globalConfigPath(), "utf8")) as Partial<Config>;
    return { ...DEFAULTS, ...raw };
  } catch (err) {
    // A malformed config silently reintroduces defaults — including an EMPTY
    // network allowlist and missing tool grants (verified live: gateways
    // 403 all egress, tokens never resolve). Never silent.
    console.error(
      `[dev config] ${globalConfigPath()} unreadable — using defaults. ` +
        `Fix or remove it: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { ...DEFAULTS };
  }
}

/**
 * Save config atomically: tmp file in the same directory, fsync, rename.
 * Creates ~/.dev if needed. Never leaves a partial config file.
 */
export function saveConfig(config: Config): void {
  const path = globalConfigPath();
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.config.json.tmp-${process.pid}`);
  const data = JSON.stringify(config, null, 2) + "\n";
  const fd = openSync(tmp, "w", 0o600);
  try {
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
