import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Stats } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { projectKey, type Task, type WorkerRole } from "../state.ts";
import { classifyWorker, parseWorkerStream, type WorkerOutcome } from "./classify.ts";
import { addUsage, readRunUsage, type UsageSummary } from "./usage.ts";
import {
  eventsPathForRun,
  exitCodePathForRun,
  safeReadFile,
} from "../trusted.ts";
import type { SandboxPrepared } from "../sandbox/types.ts";

/**
 * Worker run storage lives outside the worktree so it survives worktree
 * cleanup: ~/.fader/projects/<primary-repo-key>/workers/<task-id>/<run-start>/.
 * Authoritative events.jsonl/exit-code/run.sh/env.sh live in the sibling
 * .trusted tree (see lib/trusted.ts); the run dir holds only worker-writable
 * IPC/monitor/handoff files.
 */

/**
 * Worker launcher. Args: worktree, events.jsonl, exit-code, model, thinking,
 * prompt. When a sandbox profile is configured, pi runs under the prefix
 * argv (seatbelt); proxy env routes all traffic through the task gateway
 * (NO_PROXY=localhost exempts the linear credential broker).
 *
 * Zero-secret workers (see sandbox/grants.ts): the launcher env carries no
 * credentials — a dummy GH_TOKEN replaced server-side by the gateway's MITM,
 * the broker endpoint for the linear CLI, SSL_CERT_FILE pointing at the
 * CA bundle (fader CA + macOS system roots), and env-scoped git config:
 * - commit.gpgsign is forced false unless the 1Password signing grant is on
 *   (sandbox denies the signing agent socket otherwise — with the grant,
 *   signatures go through op-ssh-sign with 1Password approval per sign).
 * - url.insteadOf redirects https://github.com/ remotes to ssh, so
 *   fetch/push authenticate via the 1Password agent (per-use approval),
 *   replacing the token-based gh credential helper.
 */

/** Launcher grant options — resolved by the sandbox backend, not by callers. */
export interface RunShOptions {
  /**
   * Launcher env written to the 0600 env.sh sourced by the launcher. Under
   * the zero-secret model these are non-secrets (dummy token, endpoints,
   * cert paths); the file stays 0600 for uniformity.
   */
  env?: Record<string, string>;
  /** When true, do not force commit.gpgsign=false (1Password signing grant). */
  signCommits?: boolean;
  /** Extra env-scoped git config entries (e.g. url.insteadOf for ssh pushes). */
  gitConfig?: Array<{ k: string; v: string }>;
}

function shellQuote(v: string): string {
  return "'" + v.replace(/'/g, "'\\''") + "'";
}

/** Env-scoped git config entries derived from the launcher grant options. */
function gitConfigLines(opts: RunShOptions): string {
  const entries: Array<{ k: string; v: string }> = [...(opts.gitConfig ?? [])];
  if (!opts.signCommits) entries.push({ k: "commit.gpgsign", v: "false" });
  if (entries.length === 0) return "";
  const lines = [`export GIT_CONFIG_COUNT=${entries.length}`];
  entries.forEach((e, i) => {
    lines.push(`export GIT_CONFIG_KEY_${i}=${e.k}`);
    lines.push(`export GIT_CONFIG_VALUE_${i}=${shellQuote(e.v)}`);
  });
  return lines.join("\n");
}
function redactFilterPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "redact-filter.ts");
}

export function runShContent(
  gatewayPort?: number,
  sandboxPrefix?: string[],
  agentDir?: string,
  filterPath?: string,
  opts: RunShOptions = {},
): string {
  const gitSignOff = gitConfigLines(opts);
  const cacheLines =
    gatewayPort === undefined
      ? ""
      : [
          `export XDG_CACHE_HOME="$RUN_CACHE"`,
          `export npm_config_cache="$RUN_CACHE/npm"`,
        ].join("\n");
  const proxyLines =
    gatewayPort === undefined
      ? ""
      : [
          `export RUN_CACHE="\${FADER_RUN_DIR:-$(dirname "$2")}/cache"`,
          `mkdir -p "$RUN_CACHE/npm"`,
          `export HTTP_PROXY=http://localhost:${gatewayPort}`,
          `export HTTPS_PROXY=http://localhost:${gatewayPort}`,
          `export http_proxy=http://localhost:${gatewayPort}`,
          `export https_proxy=http://localhost:${gatewayPort}`,
          `export ALL_PROXY=http://localhost:${gatewayPort}`,
          `export all_proxy=http://localhost:${gatewayPort}`,
          // localhost is the linear credential broker's only exemption;
          // everything else must traverse the gateway.
          `export NO_PROXY="localhost" no_proxy="localhost"`,
        ].join("\n");
  const prefixLine = sandboxPrefix && sandboxPrefix.length > 0 ? `PREFIX=(${sandboxPrefix.map((a) => JSON.stringify(a)).join(" ")})` : `PREFIX=()`;
  const agentDirLine = agentDir ? `export PI_CODING_AGENT_DIR="${agentDir}"` : "";
  const envSource = `_env="$(dirname "$0")/env.sh"; [ -f "$_env" ] && . "$_env"; unset _env`;
  // Anti-hang defaults for tool-driven runs, after env.sh so a per-task
  // env override wins. CI=true stops test runners from auto-entering
  // watch mode on a TTY (jest/vitest hang forever waiting for keystrokes
  // no one will send); npm_config_yes stops npx's interactive "Ok to
  // proceed?" install prompt, which blocks forever on closed stdin.
  const antiHangLines = [
    `export CI="true"`,
    `export npm_config_yes="true"`,
  ].join("\n");
  const redactPipe = filterPath
    ? `| "${process.execPath}" ${JSON.stringify(filterPath)}`
    : "";
  // Execution monitor extension (worker-monitor.ts): loaded only when the
  // launcher env names it (FADER_MONITOR_EXTENSION, sourced from env.sh).
  // Inert env keeps legacy runs byte-identical.
  const monitorExtLine = `if [ -n "\${FADER_MONITOR_EXTENSION:-}" ]; then piArgs+=(-e "$FADER_MONITOR_EXTENSION"); fi`;
  return `#!/bin/bash
# Generated by fader spawn - do not edit.
# Args: 1=worktree 2=events.jsonl 3=exit-code 4=model 5=thinking 6=prompt
#       7=optional pi --session file ref (resume a previous conversation)
set -u
cd "$1" || exit 127
${agentDirLine}
${envSource}
${antiHangLines}
${gitSignOff}
${proxyLines}
${cacheLines}
${prefixLine}
piArgs=(--mode json --provider openrouter --model "$4" --thinking "$5")
if [ -n "\${7:-}" ]; then piArgs+=(--session "$7"); fi
${monitorExtLine}
"\${PREFIX[@]+"\${PREFIX[@]}"}" pi "\${piArgs[@]}" -- "$6" 2>&1 ${redactPipe} | tee "$2"
code=\${PIPESTATUS[0]}
printf '%s' "$code" > "$3"
exit "$code"
`;
}

export const RUN_SH = runShContent();

/**
 * Write the worker-launcher env file with 0600 perms — the launcher itself
 * (0755) only sources it. Under the zero-secret model this carries non-secret
 * launcher env (dummy GH_TOKEN, broker endpoint, cert path); legacy callers
 * may still pass secrets, which also stay out of the wide-readable launcher.
 */
export function writeWorkerEnv(dir: string, env: Record<string, string> | undefined): void {
  if (!env || Object.keys(env).length === 0) return;
  const body = Object.entries(env)
    .map(([k, v]) => `export ${k}=${shellQuote(v)}`)
    .join("\n") + "\n";
  writeFileSync(join(dir, "env.sh"), body, { mode: 0o600 });
}

export function writeRunSh(
  dir: string,
  gatewayPort?: number,
  sandboxPrefix?: string[],
  agentDir?: string,
  opts?: RunShOptions,
): string {
  mkdirSync(dir, { recursive: true });
  writeWorkerEnv(dir, opts?.env);
  const path = join(dir, "run.sh");
  writeFileSync(path, runShContent(gatewayPort, sandboxPrefix, agentDir, redactFilterPath(), opts), { mode: 0o755 });
  return path;
}

export function workerDirPath(repoRoot: string, taskId: string, runStartedAt: string): string {
  const stamp = runStartedAt.replace(/[:.]/g, "-");
  return join(homedir(), ".fader", "projects", projectKey(repoRoot), "workers", taskId, stamp);
}

/** Most recent worker run directory for a role (default: implementation). */
export function latestWorkerDir(task: Task, role: WorkerRole = "implementation"): string | undefined {
  const runs = (task.workers ?? []).filter((w) => (w.role ?? "implementation") === role);
  const last = runs[runs.length - 1];
  return last?.dir;
}

/**
 * Read and classify the latest (or given) worker run. Returns null when no
 * run exists; outcome is "unknown" when files are missing or unreadable.
 */
export function readWorkerOutcome(workerDir: string | undefined): WorkerOutcome | null {
  if (!workerDir) return null;
  const streamText = safeReadFile(eventsPathForRun(workerDir)) ?? "";
  const exitRaw = safeReadFile(exitCodePathForRun(workerDir));
  let exitCode: number | null = null;
  if (exitRaw !== null) {
    const parsed = Number.parseInt(exitRaw.trim(), 10);
    if (Number.isFinite(parsed)) exitCode = parsed;
  }
  const { events } = parseWorkerStream(streamText);
  return classifyWorker(events, exitCode);
}

/**
 * Locate a pi session file by (partial) id across candidate agent-dir
 * session roots. pi stores sessions as <root>/<munged-cwd>/<ts>-<id>.jsonl,
 * so the search recurses. Returns the file's absolute path and its path
 * relative to the root it was found under (callers copy it into a new agent
 * dir preserving that structure).
 */
export function findPiSessionFile(
  searchRoots: string[],
  sessionId: string,
): { path: string; root: string; rel: string } | undefined {
  for (const root of searchRoots) {
    const base = join(root);
    let stack: string[] = [base];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue; // root or subdir absent — try the next
      }
      for (const e of entries) {
        const full = join(dir, e);
        let st: Stats;
        try {
          st = lstatSync(full);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          stack.push(full);
        } else if (st.isFile() && e.endsWith(".jsonl") && e.includes(sessionId)) {
          return { path: full, root: base, rel: full.slice(base.length + 1) };
        }
      }
    }
  }
  return undefined;
}

/**
 * Resolve pi-conversation resume for a relaunch (fader restart / fader start):
 * find the previous session file (private run-dir pi-agent first — sandboxed
 * runs — then the default agent dir) and, when the new run is sandboxed,
 * copy it into the new run's private agent dir preserving pi's per-cwd
 * layout (the seatbelt denies reads of the default agent dir). Returns the
 * --session reference (path) for the launcher, the session id for the run
 * record, and whether a carry happened.
 */
export function resolvePiSessionResume(
  prevRunDir: string | undefined,
  newAgentDir: string | undefined,
): { ref?: string; piSessionId?: string; carried: boolean } {
  const piSessionId = prevRunDir ? readPiSessionIdFromEvents(eventsPathForRun(prevRunDir)) : undefined;
  if (!piSessionId) return { piSessionId: undefined, carried: false };
  const prevSessions = prevRunDir ? join(prevRunDir, "pi-agent", "sessions") : "";
  const hit = findPiSessionFile(
    [prevSessions, join(homedir(), ".pi", "agent", "sessions")].filter(Boolean),
    piSessionId,
  );
  if (!hit) return { piSessionId, carried: false };
  if (newAgentDir) {
    const target = join(newAgentDir, "sessions", hit.rel);
    const content = safeReadFile(hit.path);
    if (content === null) return { piSessionId, carried: false };
    mkdirSync(join(newAgentDir, "sessions", hit.rel.split("/").slice(0, -1).join("/")), { recursive: true });
    writeFileSync(target, content, { mode: 0o600 });
    return { ref: target, piSessionId, carried: true };
  }
  return { ref: hit.path, piSessionId, carried: false };
}

/**
 * Extract the pi session id from a worker's events.jsonl (the lifecycle
 * recorder streams the `session` event with its id at startup). Returns
 * undefined for missing/empty/unparseable files — callers treat that as
 * "no session to resume".
 */
export function readPiSessionIdFromEvents(eventsPath: string): string | undefined {
  const text = safeReadFile(eventsPath);
  if (text === null) return undefined;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const raw = JSON.parse(trimmed) as { type?: string; id?: string };
      if (raw.type === "session" && typeof raw.id === "string" && raw.id) return raw.id;
    } catch {
      // skip malformed line
    }
  }
  return undefined;
}

/**
 * Record the pi session id on the latest worker run entry, if known and not
 * already set. Returns true when the task changed (caller should persist).
 */
export function attachPiSession(task: Task, outcome: WorkerOutcome | null): boolean {
  if (!outcome?.piSessionId) return false;
  const runs = task.workers ?? [];
  const last = runs[runs.length - 1];
  if (!last || last.piSessionId === outcome.piSessionId) return false;
  last.piSessionId = outcome.piSessionId;
  task.workers = runs;
  return true;
}

/**
 * Aggregate token/cost usage for a task across all captured worker runs
 * (implementation + review). Interactive `fader start` sessions do not
 * capture event streams, so their usage is invisible. Returns
 * null when no run captured any usage (never a fake zero).
 */
export function taskUsage(task: Task): UsageSummary | null {
  let total: UsageSummary | null = null;
  let sawAny = false;
  for (const run of task.workers ?? []) {
    const u = readRunUsage(run.dir);
    if (!u) continue;
    sawAny = true;
    total = total ? addUsage(total, u) : u;
  }
  return sawAny ? total : null;
}

/** Usage across one role's runs (implementation or review); null when none. */
export function usageForRole(task: Task, role: WorkerRole): UsageSummary | null {
  let total: UsageSummary | null = null;
  for (const run of task.workers ?? []) {
    if ((run.role ?? "implementation") !== role) continue;
    const u = readRunUsage(run.dir);
    if (!u) continue;
    total = total ? addUsage(total, u) : u;
  }
  return total;
}

/** Extract assistant text messages from a raw event stream (for logs fallback). */
export function assistantTextFromStream(text: string): string {
  const messages: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const raw = JSON.parse(trimmed) as {
        type?: string;
        message?: { role?: string; content?: unknown };
      };
      if (raw.type !== "message_end" || raw.message?.role !== "assistant") continue;
      const content = raw.message.content;
      if (!Array.isArray(content)) continue;
      const textParts = content
        .filter((b): b is { type: string; text?: string } => typeof b === "object" && b !== null)
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string);
      if (textParts.length > 0) messages.push(textParts.join(""));
    } catch {
      // malformed line — ignore for text extraction
    }
  }
  return messages.join("\n\n");
}
