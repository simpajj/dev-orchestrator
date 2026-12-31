import type { PiVersionResult } from "../pi.ts";
import { TESTED_PI_VERSION_RANGE } from "../pi.ts";

/**
 * Pure environment-detection model and renderer for `fader init`.
 *
 * Everything here is data-in/data-out: the command module owns process
 * probing, filesystem reads and TTY output. That keeps the status table and
 * install hints unit-testable without spawning a terminal.
 */

export type CheckLevel = "required" | "optional";
export type CheckStatus = "ok" | "warn" | "missing";

export interface EnvCheck {
  /** Stable identifier (node, git, pi, terminal, openrouter, …). */
  key: string;
  /** Display name, e.g. "OPENROUTER_API_KEY". */
  name: string;
  level: CheckLevel;
  status: CheckStatus;
  /** Concise human detail shown in the table. */
  detail: string;
  /**
   * Exact command that fixes a missing required dependency. Matches
   * docs/quickstart.md; `fader init` prints it but never runs it.
   */
  install?: string;
}

/** Raw probe results, gathered by the command layer. */
export interface EnvironmentProbe {
  /** `process.versions.node`, e.g. "26.6.6". */
  nodeVersion: string;
  /** Output of `git --version`, or undefined when git is absent. */
  gitVersion?: string;
  /** Result of `probePiVersion()`. */
  pi?: PiVersionResult;
  rexAvailable: boolean;
  tmuxAvailable: boolean;
  /** OPENROUTER_API_KEY is present in the current/login-shell env. */
  openRouterEnv: boolean;
  /** An OpenRouter credential is stored in Pi's auth store. */
  openRouterStored: boolean;
  /** Output of `gh --version`, or undefined. */
  ghVersion?: string;
  /** Output of `op --version`, or undefined. */
  opVersion?: string;
  typescriptLanguageServer: boolean;
  faderGhToken: boolean;
  faderLinearApiKey: boolean;
}

/** Exact install commands, kept in one place and matching docs/quickstart.md. */
export const INSTALL_COMMANDS = {
  node: "brew install node",
  git: "brew install git",
  pi: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
  tmux: "brew install tmux",
  gh: "brew install gh",
  onePassword: "brew install 1password-cli",
  typescriptLanguageServer: "npm install -g typescript-language-server typescript",
  openRouter:
    "export OPENROUTER_API_KEY=sk-or-... in your login shell (or store it in Pi)",
} as const;

/** Node 26+ is the tested runtime (native TypeScript, no build step). */
export const MINIMUM_NODE_MAJOR = 26;

export function nodeMajor(version: string): number | undefined {
  const match = /^v?(\d+)/.exec(version.trim());
  if (!match) return undefined;
  const major = Number.parseInt(match[1] ?? "", 10);
  return Number.isFinite(major) ? major : undefined;
}

export function nodeVersionSupported(version: string): boolean {
  const major = nodeMajor(version);
  return major !== undefined && major >= MINIMUM_NODE_MAJOR;
}

/** Trim command output to its first non-empty line for table display. */
function firstLine(value: string | undefined): string | undefined {
  const line = value?.split("\n").map((part) => part.trim()).find(Boolean);
  return line || undefined;
}

/** Build the ordered required/optional check list from probe results. */
export function buildEnvChecks(probe: EnvironmentProbe): EnvCheck[] {
  const checks: EnvCheck[] = [];

  const nodeOk = nodeVersionSupported(probe.nodeVersion);
  checks.push({
    key: "node",
    name: "node",
    level: "required",
    status: nodeOk ? "ok" : "missing",
    detail: nodeOk
      ? probe.nodeVersion.trim().replace(/^v/, "")
      : `${probe.nodeVersion || "not found"} (${MINIMUM_NODE_MAJOR}+ required)`,
    install: INSTALL_COMMANDS.node,
  });

  const git = firstLine(probe.gitVersion);
  checks.push({
    key: "git",
    name: "git",
    level: "required",
    status: git ? "ok" : "missing",
    detail: git?.replace(/^git version\s+/i, "") ?? "not found on PATH",
    install: INSTALL_COMMANDS.git,
  });

  const pi = probe.pi;
  const piOk = pi?.status === "ok";
  const piWarn = pi?.status === "out_of_range" || pi?.status === "unparseable";
  checks.push({
    key: "pi",
    name: "pi",
    level: "required",
    status: piOk ? "ok" : piWarn ? "warn" : "missing",
    detail:
      pi?.status === "ok"
        ? `${pi.version ?? "?"} (tested range)`
        : pi?.status === "out_of_range"
          ? `${pi.version ?? "?"} (outside ${TESTED_PI_VERSION_RANGE})`
          : pi?.status === "unparseable"
            ? "could not parse `pi --version`"
            : "not found on PATH",
    install: INSTALL_COMMANDS.pi,
  });

  const terminals = [
    ...(probe.rexAvailable ? ["rex server"] : []),
    ...(probe.tmuxAvailable ? ["tmux"] : []),
  ];
  checks.push({
    key: "terminal",
    name: "terminal backend",
    level: "required",
    status: terminals.length > 0 ? "ok" : "missing",
    detail: terminals.length > 0 ? terminals.join(", ") : "no rex server or tmux found",
    install: `${INSTALL_COMMANDS.tmux} (or start the Rex app)`,
  });

  const openRouter = probe.openRouterEnv || probe.openRouterStored;
  checks.push({
    key: "openrouter",
    name: "OPENROUTER_API_KEY",
    level: "required",
    status: openRouter ? "ok" : "missing",
    detail: probe.openRouterEnv
      ? "set in environment"
      : probe.openRouterStored
        ? "stored in Pi credentials"
        : "not set (no Pi credential)",
    install: INSTALL_COMMANDS.openRouter,
  });

  const gh = firstLine(probe.ghVersion);
  checks.push({
    key: "gh",
    name: "gh",
    level: "optional",
    status: gh ? "ok" : "missing",
    detail: gh?.replace(/^gh version\s+/i, "").split(" ")[0] ?? "not found (optional)",
    install: INSTALL_COMMANDS.gh,
  });

  const op = firstLine(probe.opVersion);
  checks.push({
    key: "op",
    name: "op (1Password CLI)",
    level: "optional",
    status: op ? "ok" : "missing",
    detail: op ?? "not found (optional)",
    install: INSTALL_COMMANDS.onePassword,
  });

  checks.push({
    key: "tls",
    name: "typescript-language-server",
    level: "optional",
    status: probe.typescriptLanguageServer ? "ok" : "missing",
    detail: probe.typescriptLanguageServer ? "found on PATH" : "not found (optional)",
    install: INSTALL_COMMANDS.typescriptLanguageServer,
  });

  checks.push({
    key: "fader-gh-token",
    name: "FADER_GH_TOKEN",
    level: "optional",
    status: probe.faderGhToken ? "ok" : "missing",
    detail: probe.faderGhToken ? "set in environment" : "not set (optional)",
  });

  checks.push({
    key: "fader-linear-key",
    name: "FADER_LINEAR_API_KEY",
    level: "optional",
    status: probe.faderLinearApiKey ? "ok" : "missing",
    detail: probe.faderLinearApiKey ? "set in environment" : "not set (optional)",
  });

  return checks;
}

function statusMark(check: EnvCheck): string {
  if (check.status === "ok") return "✔";
  if (check.status === "warn") return "!";
  return check.level === "required" ? "✖" : "·";
}

/** Compact table lines; no TTY assumptions and no ANSI styling. */
export function renderEnvLines(checks: EnvCheck[]): string[] {
  const nameWidth = Math.min(
    26,
    Math.max("CHECK".length, ...checks.map((check) => check.name.length)),
  );
  const lines = [
    "Environment",
    `  ${"STATUS".padEnd(6)}  ${"LEVEL".padEnd(8)}  ${"CHECK".padEnd(nameWidth)}  DETAIL`,
  ];
  for (const check of checks) {
    const name = check.name.length > nameWidth ? check.name.slice(0, nameWidth) : check.name;
    lines.push(
      `  ${statusMark(check).padEnd(6)}  ${check.level.padEnd(8)}  ${name.padEnd(nameWidth)}  ${check.detail}`,
    );
  }
  return lines;
}

/** Required checks that are absent or cannot work (warnings are not blocking). */
export function missingRequired(checks: EnvCheck[]): EnvCheck[] {
  return checks.filter((check) => check.level === "required" && check.status === "missing");
}

/**
 * Full report: the table plus exact install commands for missing required
 * dependencies. Never installs anything.
 */
export function renderEnvironmentReport(checks: EnvCheck[]): string {
  const lines = renderEnvLines(checks);
  const missing = missingRequired(checks);
  if (missing.length > 0) {
    lines.push("");
    lines.push("Missing required — install, then re-run fader init:");
    for (const check of missing) {
      lines.push(`  ${check.name}`);
      if (check.install) lines.push(`    ${check.install}`);
    }
  }
  return lines.join("\n");
}
