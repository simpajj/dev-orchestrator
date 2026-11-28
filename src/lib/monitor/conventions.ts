/**
 * Repository command discovery and convention-deviation detection.
 *
 * Failure mode addressed: agents bypass established repository workflows
 * under friction ("npx jest" instead of the repo's "npm test", direct
 * runner binaries, ad-hoc installs) — producing misleading verification,
 * CI-divergent behaviour, unnecessary downloads and wasted tokens.
 *
 * Deliberately NOT a command-policy engine. Two small pieces:
 * 1. Discovery (pure, fs-injected): the repo's own entry points —
 *    package.json scripts, package manager, Makefile targets, AGENTS.md.
 * 2. A per-command check: does this bash invocation invoke a runner
 *    directly when the repo defines a script wrapping it? Direct
 *    invocations stay LEGAL (targeted debugging, missing scripts, broken
 *    established command) — they are recorded as deviations and only
 *    BLOCKED once the same bypass repeats unjustified.
 *
 * The orchestrator's verification conventions (lib/conventions.ts) already
 * instruct agents to use repo scripts; this module makes the instruction
 * observable and enforceable rather than wishful.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface RepoCommands {
  /** Discovered package.json scripts, name → full script body. */
  scripts: Record<string, string>;
  /** Detected package manager: npm | pnpm | yarn | bun (default npm). */
  packageManager: string;
  /** Makefile targets (first word of unindented `target:` lines). */
  makeTargets: string[];
  /** True when an AGENTS.md exists at the repo root. */
  hasAgentsMd: boolean;
  /** True when .github/workflows exists. */
  hasCiWorkflows: boolean;
}

/** Empty discovery (nonexistent repo, unreadable files) — never throws. */
export function emptyRepoCommands(): RepoCommands {
  return { scripts: {}, packageManager: "npm", makeTargets: [], hasAgentsMd: false, hasCiWorkflows: false };
}

function packageManagerFromLockfiles(repoRoot: string): string | null {
  if (existsSync(join(repoRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(repoRoot, "yarn.lock"))) return "yarn";
  if (existsSync(join(repoRoot, "bun.lockb")) || existsSync(join(repoRoot, "bun.lock"))) return "bun";
  if (existsSync(join(repoRoot, "package-lock.json"))) return "npm";
  return null;
}

/**
 * Discover repo commands from a worktree root. Tolerant: missing or
 * malformed files are skipped — evidence, not requirements.
 */
export function discoverRepoCommands(repoRoot: string): RepoCommands {
  const discovered = emptyRepoCommands();
  try {
    const pkgPath = join(repoRoot, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
        packageManager?: string;
      };
      if (pkg.scripts && typeof pkg.scripts === "object") {
        for (const [name, body] of Object.entries(pkg.scripts)) {
          if (typeof body === "string") discovered.scripts[name] = body;
        }
      }
      if (typeof pkg.packageManager === "string" && pkg.packageManager.length > 0) {
        discovered.packageManager = pkg.packageManager.split("@")[0]!;
      } else {
        discovered.packageManager = packageManagerFromLockfiles(repoRoot) ?? "npm";
      }
    } else {
      discovered.packageManager = packageManagerFromLockfiles(repoRoot) ?? "npm";
    }
  } catch {
    // malformed package.json: fall back to lockfile evidence
  }
  try {
    const makefile = join(repoRoot, "Makefile");
    if (existsSync(makefile)) {
      const text = readFileSync(makefile, "utf8");
      for (const line of text.split("\n")) {
        if (line.startsWith("\t")) continue;
        const m = /^([a-zA-Z][\w.-]*):(?!=)/.exec(line);
        if (m) discovered.makeTargets.push(m[1]!);
      }
    }
  } catch {
    // unreadable Makefile: skip
  }
  discovered.hasAgentsMd = existsSync(join(repoRoot, "AGENTS.md"));
  discovered.hasCiWorkflows = existsSync(join(repoRoot, ".github", "workflows"));
  return discovered;
}

/** Runner binary → the package.json script names that typically wrap it. */
const RUNNER_SCRIPT_HINTS: Record<string, string[]> = {
  jest: ["test"],
  vitest: ["test"],
  mocha: ["test"],
  eslint: ["lint"],
  biome: ["lint"],
  oxlint: ["lint"],
  tsc: ["typecheck", "type-check", "check", "tsc"],
  tsgo: ["typecheck", "type-check", "check"],
  prettier: ["format"],
  pytest: ["test"],
  ruff: ["lint"],
  mypy: ["typecheck", "type-check"],
};

/** Scripts that could be the established command for `runner`: hinted
 *  names first, then any script whose body textually invokes the runner. */
export function wrappingScripts(runner: string, scripts: Record<string, string>): string[] {
  const lower = runner.toLowerCase();
  const direct = Object.entries(scripts)
    .filter(([, body]) => body.toLowerCase().includes(lower))
    .map(([name]) => name);
  const hints = (RUNNER_SCRIPT_HINTS[lower] ?? []).filter((h) => scripts[h] !== undefined);
  return [...new Set([...hints, ...direct])];
}

export interface CommandAnalysis {
  /** The primary command after stripping cd/env/prefix noise. */
  primary: string | null;
  /** Runner binary invoked DIRECTLY (npx jest, ./node_modules/.bin/jest, pytest…). */
  directRunner: string | null;
  /** Package fetched via `npx <pkg>` (install-on-demand bypass). */
  npxPkg: string | null;
}

/** Known runner binaries whose direct invocation may bypass repo scripts. */
const KNOWN_RUNNERS = new Set([
  "jest",
  "vitest",
  "mocha",
  "playwright",
  "eslint",
  "oxlint",
  "biome",
  "tsc",
  "tsgo",
  "prettier",
  "pytest",
  "ruff",
  "mypy",
]);

/** `npm test` / `npm run x` / `yarn x` / `pnpm x` forms: the established path. */
const PKG_SCRIPT_FORM = /^(?:npm|pnpm|yarn|bun)\b/;

/**
 * Analyze one bash command line: strip env assignments, `cd X &&`,
 * subshells/pipes, then tokenize. Returns the primary command, any runner
 * binary invoked directly (bypassing the package-manager script layer),
 * and any `npx <pkg>` fetch.
 */
export function analyzeCommand(command: string): CommandAnalysis {
  const primary = primaryCommand(command);
  let directRunner: string | null = null;
  let npxPkg: string | null = null;
  if (primary) {
    const words = primary.split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue; // env assignment
      if (w === "npx") {
        const pkg = words[i + 1];
        if (pkg) {
          const bare = pkg.replace(/^@[\w.-]+\//, "").replace(/@[\w.-]+$/, "");
          if (KNOWN_RUNNERS.has(bare)) directRunner = bare;
          else npxPkg = bare;
        }
        break;
      }
      if (w === "pnpm" || w === "yarn" || w === "bun") {
        const next = words[i + 1];
        if (next === "exec" || next === "dlx" || next === "run") {
          const bin = words[i + 2];
          if (bin && KNOWN_RUNNERS.has(bin) && next !== "run") directRunner = bin;
          if (bin && KNOWN_RUNNERS.has(bin) && next === "run" && words[i] === "yarn") directRunner = bin;
          break;
        }
        // bare `yarn jest` form: script lookup happens at assessment time
        if (next && KNOWN_RUNNERS.has(next)) directRunner = next;
        break;
      }
      if (w === "node") {
        const args = words.slice(i + 1);
        if (args.includes("--test")) directRunner = "node --test";
        else {
          const bin = args.find((a) => a.includes("node_modules/.bin/"));
          if (bin) {
            const name = bin.split("/").pop()!;
            if (KNOWN_RUNNERS.has(name)) directRunner = name;
          }
        }
        break;
      }
      if (w.startsWith("node_modules/.bin/") || w.startsWith("./node_modules/.bin/")) {
        const name = w.split("/").pop()!;
        if (KNOWN_RUNNERS.has(name)) directRunner = name;
        break;
      }
      if (w.startsWith("./") || w.startsWith("/")) {
        const name = w.split("/").pop()!;
        if (KNOWN_RUNNERS.has(name)) directRunner = name;
        break;
      }
      if (PKG_SCRIPT_FORM.test(w)) break; // npm/pnpm/yarn/bun script form
      // Bare binary (jest, pytest, tsc …) — runner iff known.
      if (KNOWN_RUNNERS.has(w)) directRunner = w;
      break;
    }
  }
  return { primary, directRunner, npxPkg };
}

/** First meaningful command segment: strip env vars, cd-wrappers, sudo. */
export function primaryCommand(command: string): string | null {
  let rest = command.trim();
  // Sequencing (&&, ;, ||): the LAST segment is the actual work.
  const seq = rest
    .split(/&&|\|\||;/)
    .map((s) => s.trim())
    .filter(Boolean);
  rest = seq[seq.length - 1] ?? rest;
  // Pipes: the FIRST segment is the producing command (tail/grep are
  // post-processing the same work, not the work itself).
  const piped = rest
    .split(/\|/)
    .map((s) => s.trim())
    .filter(Boolean);
  rest = piped[0] ?? rest;
  for (;;) {
    const env = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)/.exec(rest);
    if (env) {
      rest = rest.slice(env[0].length);
      continue;
    }
    const cd = /^\s*cd\s+"?[^"&;|]*"?\s*&&?\s*/.exec(rest);
    if (cd) {
      rest = rest.slice(cd[0].length);
      continue;
    }
    const sudo = /^\s*sudo\s+/.exec(rest);
    if (sudo) {
      rest = rest.slice(sudo[0].length);
      continue;
    }
    break;
  }
  rest = rest.trim();
  return rest.length > 0 ? rest : null;
}

export interface DeviationAssessment {
  deviation: boolean;
  /** Established command(s) the repo defines for this runner. */
  established: string[];
  /** Human explanation for the block reason / note. */
  reason: string;
}

/**
 * Is this direct runner invocation a deviation from established commands?
 * Only when the repo actually defines a wrapping script — a repo without
 * a test script has no "npm test" to prefer. Bare `yarn jest` style forms
 * count as direct only when the repo has no such-named script.
 */
export function assessDeviation(command: string, repo: RepoCommands): DeviationAssessment {
  const analysis = analyzeCommand(command);
  const runner = analysis.directRunner;
  if (!runner || runner === "node --test") {
    return { deviation: false, established: [], reason: "" };
  }
  const candidates = wrappingScripts(runner, repo.scripts).filter(
    (name) => !scriptNameMatchesCommand(name, command),
  );
  if (candidates.length === 0) return { deviation: false, established: [], reason: "" };
  const established = candidates.map((name) => scriptInvocation(repo.packageManager, name));
  return {
    deviation: true,
    established,
    reason: `this repository defines ${established.map((c) => `\`${c}\``).join(" / ")} for ${runner} — use the repository's own command (see your verification conventions)`,
  };
}

/** A command that already goes through the named script (via any package
 *  manager form) is not a bypass: `npm test`, `yarn jest` (jest script), … */
function scriptNameMatchesCommand(scriptName: string, command: string): boolean {
  const escaped = scriptName.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
  return new RegExp(`(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?${escaped}(?:\\s|$)`).test(command);
}

/** Build the concrete invocation for a script under the detected manager. */
export function scriptInvocation(packageManager: string, scriptName: string): string {
  const builtin = new Set(["test", "start", "stop", "restart"]);
  switch (packageManager) {
    case "pnpm":
      return `pnpm ${scriptName}`;
    case "yarn":
      return `yarn ${scriptName}`;
    case "bun":
      return `bun run ${scriptName}`;
    default:
      return builtin.has(scriptName) ? `npm ${scriptName}` : `npm run ${scriptName}`;
  }
}
