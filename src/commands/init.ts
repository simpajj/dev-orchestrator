import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createInterface } from "node:readline/promises";
import {
  CONFIG_DEFAULTS,
  configPath,
  loadConfig,
  saveConfig,
  type Config,
} from "../lib/config.ts";
import {
  THINKING_LEVELS,
  defaultInitAnswers,
  isSecretRef,
  mergeInitConfig,
  parseCloneDirsAnswer,
  type CredentialMode,
  type InitAnswers,
} from "../lib/init/config.ts";
import {
  buildEnvChecks,
  missingRequired,
  renderEnvironmentReport,
  type EnvironmentProbe,
} from "../lib/init/environment.ts";
import { openRouterKeyPresent, probePiVersion } from "../lib/pi.ts";
import { rexServerAvailable } from "../lib/backends/rex.ts";
import { tmuxAvailable } from "../lib/backends/tmux.ts";
import { faderCaTrustStatus } from "../lib/sandbox/trust.ts";
import { cmdDoctor } from "./doctor.ts";

const run = promisify(execFile);

export interface InitOptions {
  /** Skip questions and use existing/default values (required without a TTY). */
  yes: boolean;
}

/** Test seams; production uses live probes, config I/O and `fader doctor`. */
export interface InitDependencies {
  probeEnvironment?: () => Promise<EnvironmentProbe>;
  caTrustStatus?: () => Promise<{ installed: boolean }>;
  runDoctor?: () => Promise<void>;
  isTTY?: () => boolean;
}

/**
 * The one-line reason `fader init` cannot proceed, or undefined. Pure so the
 * non-TTY refusal is testable without spawning the CLI.
 */
export function initInvocationError(yes: boolean, interactive: boolean): string | undefined {
  if (yes || interactive) return undefined;
  return (
    "fader init needs an interactive terminal for the configuration questions — " +
    "re-run as `fader init --yes` to accept defaults non-interactively"
  );
}

async function firstVersion(cmd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run(cmd, args, { timeout: 10_000 });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Read Pi's auth store without exposing any credential value. */
function piStoredOpenRouterCredential(): boolean {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const authPath = join(agentDir, "auth.json");
  if (!existsSync(authPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    return parsed !== null && typeof parsed === "object" && Boolean(parsed["openrouter"]);
  } catch {
    return false;
  }
}

/** Probe everything the environment table reports. Never installs anything. */
export async function probeEnvironment(): Promise<EnvironmentProbe> {
  const [pi, gitVersion, rexUp, tmuxUp, openRouterEnv, ghVersion, opVersion] =
    await Promise.all([
      probePiVersion(),
      firstVersion("git", ["--version"]),
      rexServerAvailable(),
      tmuxAvailable(),
      openRouterKeyPresent(),
      firstVersion("gh", ["--version"]),
      firstVersion("op", ["--version"]),
    ]);

  return {
    nodeVersion: process.versions.node,
    ...(gitVersion ? { gitVersion } : {}),
    pi,
    rexAvailable: rexUp,
    tmuxAvailable: tmuxUp,
    openRouterEnv,
    openRouterStored: piStoredOpenRouterCredential(),
    ...(ghVersion ? { ghVersion } : {}),
    ...(opVersion ? { opVersion } : {}),
    typescriptLanguageServer: Boolean(
      await firstVersion("which", ["typescript-language-server"]),
    ),
    faderGhToken: Boolean((process.env.FADER_GH_TOKEN ?? process.env.DEV_GH_TOKEN)?.trim()),
    faderLinearApiKey: Boolean((process.env.FADER_LINEAR_API_KEY ?? process.env.DEV_LINEAR_API_KEY)?.trim()),
  };
}

function credentialLabel(mode: CredentialMode): string {
  if (mode === "1password") return "2";
  if (mode === "env") return "3";
  return "1";
}

function parseCredentialMode(answer: string): CredentialMode | undefined {
  const v = answer.trim().toLowerCase();
  if (v === "1" || v === "skip" || v === "local" || v === "local-only") return "skip";
  if (v === "2" || v === "1password" || v === "op" || v === "op://") return "1password";
  if (v === "3" || v === "env" || v === "environment" || v === "envvars") return "env";
  return undefined;
}

function parseYesNo(answer: string, fallback: boolean): boolean {
  const v = answer.trim().toLowerCase();
  if (!v) return fallback;
  return v === "y" || v === "yes";
}

interface Prompter {
  ask: (question: string, defaultValue: string) => Promise<string>;
  note: (line: string) => void;
}

/**
 * Interactive questions, all pre-filled from the existing config. Answers
 * are validated here (the pure module validates again before writing).
 */
async function askAnswers(existing: Partial<Config>, defaults: InitAnswers): Promise<InitAnswers> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const prompt: Prompter = {
    ask: async (question, defaultValue) => {
      const suffix = defaultValue ? ` [${defaultValue}]` : "";
      const answer = await rl.question(`${question}${suffix}: `);
      return answer.trim() === "" ? defaultValue : answer.trim();
    },
    note: (line) => process.stderr.write(`${line}\n`),
  };

  try {
    process.stderr.write("\nConfiguration (press Enter to keep the shown default)\n");

    const defaultModel = await prompt.ask("Default model", defaults.defaultModel);

    let defaultThinking = defaults.defaultThinking;
    for (;;) {
      const raw = await prompt.ask(
        `Default thinking level (${THINKING_LEVELS.join("|")})`,
        defaultThinking,
      );
      if ((THINKING_LEVELS as readonly string[]).includes(raw.toLowerCase())) {
        defaultThinking = raw.toLowerCase();
        break;
      }
      prompt.note(`Choose one of: ${THINKING_LEVELS.join(", ")}`);
    }

    let terminalBackend = defaults.terminalBackend;
    for (;;) {
      const raw = await prompt.ask("Terminal backend (auto|rex|tmux)", terminalBackend);
      const v = raw.toLowerCase();
      if (v === "auto" || v === "rex" || v === "tmux") {
        terminalBackend = v;
        break;
      }
      prompt.note("Choose auto, rex, or tmux.");
    }

    prompt.note("");
    prompt.note("GitHub/Linear credentials:");
    prompt.note("  1) skip / local-only (no repo or issue auth in workers)");
    prompt.note("  2) 1Password op:// references");
    prompt.note("  3) environment variables (FADER_GH_TOKEN / FADER_LINEAR_API_KEY)");
    let credentialMode = defaults.credentialMode;
    for (;;) {
      const raw = await prompt.ask(
        "Credential mode (1|2|3)",
        credentialLabel(credentialMode),
      );
      const parsed = parseCredentialMode(raw);
      if (parsed) {
        credentialMode = parsed;
        break;
      }
      prompt.note("Choose 1, 2, or 3.");
    }

    let ghToken: string | undefined;
    let linearToken: string | undefined;
    let onePasswordSigning: boolean | undefined;

    if (credentialMode === "1password") {
      const defaultGh = defaults.ghToken ?? "op://Dev/GitHub/orchestrator-pat";
      for (;;) {
        ghToken = await prompt.ask("GitHub token ref (op://…)", defaultGh);
        if (isSecretRef(ghToken)) break;
        prompt.note("Use an op:// reference — literal tokens are never written to disk.");
      }
      const defaultLinear = defaults.linearToken ?? "op://Dev/Linear/orchestrator-key";
      for (;;) {
        linearToken = await prompt.ask("Linear token ref (op://…)", defaultLinear);
        if (isSecretRef(linearToken)) break;
        prompt.note("Use an op:// reference — literal tokens are never written to disk.");
      }
      const signing = await prompt.ask(
        "Enable 1Password commit signing",
        defaults.onePasswordSigning === false ? "n" : "y",
      );
      onePasswordSigning = parseYesNo(signing, defaults.onePasswordSigning !== false);
    } else if (credentialMode === "env") {
      console.log(
        "  Set FADER_GH_TOKEN and FADER_LINEAR_API_KEY in your login shell; config stores no tokens.",
      );
    } else {
      console.log("  Skipped: gh and linear stay unauthenticated in workers.");
    }

    const defaultCloneDirs = (defaults.cloneDirs ?? []).join(", ");
    let cloneDirs = defaults.cloneDirs ?? [];
    for (;;) {
      const raw = await prompt.ask(
        "APFS-clone dirs into new worktrees (comma-separated, none to disable)",
        defaultCloneDirs || "none",
      );
      if (!raw.trim() || raw.trim().toLowerCase() === (defaultCloneDirs || "none").toLowerCase()) {
        cloneDirs = defaults.cloneDirs ?? [];
        break;
      }
      try {
        cloneDirs = parseCloneDirsAnswer(raw);
        break;
      } catch (err) {
        prompt.note(err instanceof Error ? err.message : String(err));
      }
    }

    return {
      defaultModel,
      defaultThinking,
      terminalBackend,
      credentialMode,
      ...(ghToken ? { ghToken } : {}),
      ...(linearToken ? { linearToken } : {}),
      ...(onePasswordSigning !== undefined ? { onePasswordSigning } : {}),
      cloneDirs,
    };
  } finally {
    rl.close();
  }
}

/**
 * fader init: detect the environment, guide `~/.fader/config.json` setup, write
 * atomically and verify with `fader doctor`. Never installs tools, never
 * stores literal secrets and never triggers a keychain dialog.
 */
export async function cmdInit(
  opts: InitOptions,
  deps: InitDependencies = {},
): Promise<void> {
  const interactive = deps.isTTY?.() ?? process.stdin.isTTY === true;
  const refusal = initInvocationError(opts.yes, interactive);
  if (refusal) throw new Error(refusal);

  const probe = await (deps.probeEnvironment ?? probeEnvironment)();
  const checks = buildEnvChecks(probe);
  console.log(renderEnvironmentReport(checks));
  console.log("");
  const missing = missingRequired(checks);
  if (missing.length > 0) {
    console.log(
      `Config can still be written, but fader needs ${missing.length} required ` +
        `dependenc${missing.length === 1 ? "y" : "ies"} before it can run agents.`,
    );
    console.log("");
  }

  // Only load the file when it exists: a fresh onboarding run must not
  // report a missing config as "unreadable".
  const existing: Config = existsSync(configPath())
    ? loadConfig()
    : ({ ...CONFIG_DEFAULTS } as Config);
  const defaults = defaultInitAnswers(existing, {
    envCredentials: probe.faderGhToken || probe.faderLinearApiKey,
  });
  const answers = opts.yes ? defaults : await askAnswers(existing, defaults);

  // Validates op:// refs, clone-dir containment and thinking/backend values.
  const next = mergeInitConfig(existing, answers);
  saveConfig(next);
  console.log(`Wrote ${configPath()} (mode 0600).`);

  // The gh grant is considered configured when a token source exists —
  // either a config ref (incl. an op:// one) or FADER_GH_TOKEN.
  const ghGrant = next.sandbox?.toolGrants?.gh ?? true;
  const ghConfigured = Boolean(
    ghGrant && (next.sandbox?.toolGrants?.ghToken?.trim() || probe.faderGhToken),
  );
  if (ghConfigured) {
    const trust = await (deps.caTrustStatus ?? faderCaTrustStatus)();
    if (!trust.installed) {
      console.log(
        "Tip: trust the local MITM CA for gh stack — run: fader sandbox trust --install",
      );
    }
  }

  console.log("");
  console.log("Running fader doctor…");
  await (deps.runDoctor ?? (() => cmdDoctor({})))();

  console.log("");
  console.log("Next steps:");
  console.log('  fader spawn my-task --prompt "..."   # headless agent');
  console.log("  fader ui                             # interactive dashboard");
}
