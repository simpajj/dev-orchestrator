import type { Config, ProfileConfig } from "../config.ts";

/**
 * Pure argument assembly for the `n` guided task launcher.
 *
 * The TTY layer only collects answers (mode, Linear issue/slug, profile,
 * params, prompt and option toggles) and then dispatches the returned `fader`
 * commands. Keeping the assembly here means the launcher can be unit-tested
 * without a terminal and can never forget a flag or invent a new state path.
 */
export type LauncherMode = "headless" | "interactive";

export interface LauncherAnswers {
  mode: LauncherMode;
  /** Linear issue id or URL (`fader spawn --issue`). Headless only. */
  issue?: string;
  /** Manual task slug. Optional for headless --issue, required otherwise. */
  slug?: string;
  /** Named workflow profile (`fader spawn --profile`). */
  profile?: string;
  /** Resolved profile params, in declaration order. */
  params?: Record<string, string>;
  /** Inline task instructions (`fader spawn --prompt`). */
  prompt?: string;
  /** Plan-first execution (`fader spawn --plan`). */
  plan?: boolean;
  /** Implementation → review workflow (`fader spawn --review` / `fader start --review`). */
  review?: boolean;
  /** Automatic adversarial challenge (`fader spawn --adversarial`). */
  adversarial?: boolean;
}

/** One selectable profile, including the metadata the picker needs. */
export interface LauncherProfileOption {
  name: string;
  /** The profile supplies its own prompt (inline or file), so do not ask. */
  promptSupplied: boolean;
  /** The profile already enters plan mode (read-only). */
  plan: boolean;
  /** The profile already runs read-only; adversarial work is invalid. */
  readOnly: boolean;
  params: LauncherParamOption[];
}

/** One declared profile parameter, ready for the guided prompt. */
export interface LauncherParamOption {
  name: string;
  required: boolean;
  default?: string;
  description?: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

function clean(value: string | null | undefined): string {
  return (value ?? "").trim();
}

/** Profiles in deterministic picker order (alphabetical by name). */
export function launcherProfiles(
  config: Pick<Config, "profiles"> | null | undefined,
): LauncherProfileOption[] {
  const profiles = config?.profiles;
  if (!profiles) return [];
  return Object.entries(profiles)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, raw]) => profileOption(name, raw));
}

function profileOption(name: string, raw: ProfileConfig): LauncherProfileOption {
  const params = Object.entries(raw.params ?? {}).map(([param, spec]) => ({
    name: param,
    required: spec.required === true,
    ...(spec.default !== undefined ? { default: spec.default } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
  }));
  return {
    name,
    promptSupplied:
      (raw.prompt !== undefined && raw.prompt.trim() !== "") ||
      (raw.promptFile !== undefined && raw.promptFile.trim() !== ""),
    plan: raw.plan === true,
    readOnly: raw.readOnly === true,
    params,
  };
}

/** Prompt label for one profile param (name + description/default). */
export function launcherParamLabel(param: LauncherParamOption): string {
  const details = [
    param.description,
    param.default !== undefined ? `default: ${param.default}` : "",
    param.required ? "required" : "optional",
  ]
    .filter((part) => part !== undefined && part !== "")
    .join(" · ");
  return `${param.name}${details === "" ? "" : ` (${details})`}: `;
}

/**
 * Validate the answers before any child process starts. Returns a
 * user-facing message, or null when the launch can proceed.
 */
export function validateLauncherAnswers(answers: LauncherAnswers): string | null {
  const issue = clean(answers.issue);
  const slug = clean(answers.slug);
  if (answers.mode === "interactive") {
    if (issue !== "") {
      return "Interactive sessions do not take a Linear issue — enter a task slug instead.";
    }
    if (slug === "") return "A task slug is required for an interactive session.";
  } else if (issue === "" && slug === "") {
    return "Enter a Linear issue ID/URL or a task slug.";
  }
  if (slug !== "" && !SLUG_RE.test(slug)) {
    return `Invalid task slug "${slug}" — use lowercase letters, digits and hyphens.`;
  }
  if (answers.plan === true && answers.adversarial === true) {
    return "--adversarial cannot be combined with --plan (a plan run is read-only).";
  }
  return null;
}

/**
 * Assemble the exact `fader` invocations (without the node/cli prelude).
 * Headless mode returns one `fader spawn`; interactive mode returns `fader new`
 * followed by `fader start`, stopping before start if creation fails.
 */
export function buildLauncherCommands(answers: LauncherAnswers): string[][] {
  const slug = clean(answers.slug);
  const issue = clean(answers.issue);
  if (answers.mode === "interactive") {
    if (slug === "") return [];
    const start = ["start", slug];
    if (answers.review === true) start.push("--review");
    return [["new", slug], start];
  }

  const args = ["spawn"];
  if (slug !== "") args.push(slug);
  if (issue !== "") args.push("--issue", issue);
  const profile = clean(answers.profile);
  if (profile !== "") args.push("--profile", profile);
  for (const [key, value] of Object.entries(answers.params ?? {})) {
    if (key === "") continue;
    args.push("--param", `${key}=${value}`);
  }
  const prompt = answers.prompt ?? "";
  if (prompt.trim() !== "") args.push("--prompt", prompt);
  if (answers.plan === true) args.push("--plan");
  if (answers.review === true) args.push("--review");
  if (answers.adversarial === true) args.push("--adversarial");
  return [args];
}

/**
 * Find the task a launcher dispatch just created: a key that was not present
 * before, or the explicitly requested slug as a fallback (re-running spawn on
 * an existing task). Returns null when neither is available.
 */
export function findCreatedEntryKey(
  beforeKeys: ReadonlySet<string>,
  after: ReadonlyArray<{ key: string; slug: string }>,
  preferredSlug: string | null | undefined,
): string | null {
  // An explicitly requested slug wins (re-running spawn/start on an existing
  // task should land on that task, not on some other newly created one).
  const slug = clean(preferredSlug);
  if (slug !== "") {
    const requested = after.find((entry) => entry.slug === slug);
    if (requested) return requested.key;
  }
  return after.find((entry) => !beforeKeys.has(entry.key))?.key ?? null;
}
