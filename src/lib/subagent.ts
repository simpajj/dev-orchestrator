/**
 * Read-only research sub-agents (`subagent_research`).
 *
 * A worker can delegate codebase archaeology to a short-lived Pi process so
 * the exploration never enters the parent conversation. The child is:
 * - launched in the same worktree with a READ-ONLY Seatbelt profile (the
 *   worktree is explicitly denied writes; only its own run-dir scratch space
 *   is writable),
 * - restricted to read/grep/find/ls/bash tools, with all extensions disabled
 *   (no recursion: the child cannot load subagent_research),
 * - bounded by a hard wall-clock deadline and a per-parent-run call budget,
 * - asked to return a concise, cited answer.
 *
 * Its token/cost usage is appended to the parent run's capture
 * (`subagent-usage.jsonl`) so fader cost/diff and execution summaries include
 * the delegated work.
 */

import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { WORKTREE_READ_DENY_PATTERN, envDenyPatterns, seatbeltProfile } from "./sandbox/seatbelt.ts";
import { seedModelsConfig } from "./sandbox/models-json.ts";
import type { SandboxPolicy } from "./sandbox/types.ts";
import {
  DEFAULT_SUBAGENT_CONFIG,
  resolveSubagentConfig,
  type ResolvedSubagentConfig,
  type SubagentConfig,
} from "./subagent-config.ts";
import {
  appendSubagentUsage,
  emptyUsage,
  summarizeUsage,
  type UsageSummary,
} from "./workers/usage.ts";
import {
  ensureTrustedRunDir,
  safeReadFile,
  trustedSubagentRoot,
  writeFileAtomic,
} from "./trusted.ts";

export const SUBAGENT_RESEARCH_TOOL_NAME = "subagent_research";
export const SUBAGENT_DEPTH_ENV = "FADER_SUBAGENT_DEPTH";
export const SUBAGENT_CONFIG_ENV = "FADER_SUBAGENT_CONFIG";
export const SUBAGENT_MODEL_ENV = "FADER_MODEL";
export const SUBAGENT_GATEWAY_ENV = "FADER_SANDBOX_GATEWAY_PORT";
export const SUBAGENT_REQUEST_FILE = "subagent-request.json";
export const SUBAGENT_RESPONSE_PREFIX = "subagent-response-";

const SUBAGENT_TOOLS = "read,grep,find,ls,bash";
const MAX_CAPTURE_BYTES = 5 * 1024 * 1024;

export const SUBAGENT_SYSTEM_PROMPT = `You are a read-only codebase research sub-agent working inside one task worktree.

Your job is to answer the research question with evidence, not to implement anything.
- Never modify files, create/delete files, commit, push, stash, or change git state.
- Use read, grep, find, ls and read-only shell commands (git log/show/diff, rg, etc.).
- Every important claim must cite an exact \`path/to/file.ext:line\` and the relevant symbol name.
- Return only a concise answer, at most about 30 lines. No preamble, no restating the question.
- If the evidence is insufficient, say exactly what is missing rather than guessing.`;

export interface SubagentEnvResolution {
  config: ResolvedSubagentConfig;
  gatewayPort?: number;
  sandboxed: boolean;
  depth: number;
}

export function shouldRegisterSubagentResearch(depth: number): boolean {
  return depth === 0;
}

function parseGatewayPort(env: NodeJS.ProcessEnv): number | undefined {
  const direct = env[SUBAGENT_GATEWAY_ENV];
  if (direct !== undefined) {
    const n = Number.parseInt(direct, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
    const value = env[key];
    if (!value) continue;
    const match = /(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)/.exec(value);
    if (match?.[1]) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return undefined;
}

/**
 * Resolve the sub-agent settings written into the worker's env by spawn.
 * The extension runs inside the worker, so it does not read config.json.
 */
export function resolveSubagentEnv(env: NodeJS.ProcessEnv = process.env): SubagentEnvResolution {
  let raw: Record<string, unknown> = {};
  try {
    const text = env[SUBAGENT_CONFIG_ENV];
    if (text) raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // malformed config: defaults (and no gateway) keep the tool fail-closed
  }
  const depthRaw = Number.parseInt(env[SUBAGENT_DEPTH_ENV] ?? "0", 10);
  const depth = Number.isFinite(depthRaw) && depthRaw > 0 ? depthRaw : 0;
  const model =
    typeof raw["model"] === "string" && raw["model"].trim().length > 0
      ? raw["model"].trim()
      : (env[SUBAGENT_MODEL_ENV] ?? DEFAULT_SUBAGENT_CONFIG.model);
  const config = resolveSubagentConfig({
    model,
    maxDurationSeconds:
      typeof raw["maxDurationSeconds"] === "number" ? raw["maxDurationSeconds"] : undefined,
    maxCallsPerRun: typeof raw["maxCallsPerRun"] === "number" ? raw["maxCallsPerRun"] : undefined,
  } satisfies SubagentConfig);
  const gatewayPort =
    typeof raw["gatewayPort"] === "number" && Number.isFinite(raw["gatewayPort"])
      ? raw["gatewayPort"]
      : parseGatewayPort(env);
  return {
    config,
    ...(gatewayPort !== undefined ? { gatewayPort } : {}),
    sandboxed: raw["sandboxed"] !== false && gatewayPort !== undefined,
    depth,
  };
}

/** The prompt handed to the child; the system prompt carries the rules. */
export function buildSubagentPrompt(question: string, scope?: string): string {
  const q = question.trim();
  const s = scope?.trim();
  return [
    `Research question: ${q}`,
    ...(s ? [`Scope: ${s}`] : []),
    "",
    "Investigate this repository and answer the question above.",
    "Return a concise answer (under ~30 lines) with exact file:line citations and symbol names.",
    "Do not modify files or git state. If you cannot establish an answer, say what evidence is missing.",
  ].join("\n");
}

export interface SubagentArgsOptions {
  model: string;
  prompt: string;
  systemPrompt?: string;
}

/**
 * Build the child Pi argv. Extensions are disabled explicitly: even if a
 * sub-worker somehow starts inside the worker agent dir, it cannot recurse
 * into subagent_research.
 */
export function buildSubagentArgs(options: SubagentArgsOptions): string[] {
  return [
    "--mode", "json",
    "-p",
    "--no-session",
    "--provider", "openrouter",
    "--model", options.model,
    "--thinking", "low",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-mcp",
    "--no-approve",
    "--tools", SUBAGENT_TOOLS,
    "--append-system-prompt", options.systemPrompt ?? SUBAGENT_SYSTEM_PROMPT,
    options.prompt,
  ];
}

/** Child env: isolate the agent dir and mark the depth (recursion guard). */
export function buildSubagentEnv(
  parentEnv: NodeJS.ProcessEnv,
  agentDir: string,
  parentDepth: number,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...parentEnv };
  for (const key of [
    "FADER_MONITOR_EXTENSION",
    "FADER_MONITOR_LOG",
    "FADER_MONITOR_CONFIG",
    "FADER_RUN_DIR",
    "FADER_TASK_ID",
    SUBAGENT_CONFIG_ENV,
  ]) {
    delete env[key];
  }
  env[SUBAGENT_DEPTH_ENV] = String(parentDepth + 1);
  env.PI_CODING_AGENT_DIR = agentDir;
  return env;
}

export interface SubagentSeatbeltOptions {
  /** Parent worktree — readable, never writable by the child. */
  cwd: string;
  /** Child scratch/agent dir (writable), inside the parent run dir. */
  subagentDir: string;
  gatewayPort: number;
  /** Other task worktrees/context dirs whose root .env* files stay denied. */
  envDenyRoots?: string[];
}

/** Pure profile builder, exported for tests. */
export function buildSubagentSeatbeltProfile(options: SubagentSeatbeltOptions): string {
  const policy: SandboxPolicy = {
    writablePaths: [options.subagentDir],
    readOnlyPaths: [options.cwd],
    sessionStorePath: join(options.subagentDir, "pi-agent", "sessions"),
    gatewayPort: options.gatewayPort,
    // The child gets the same read isolation as the parent: no orchestrator
    // state tree, no sibling task worktrees. It may read its own scratch,
    // the task worktree, other task repos and context dirs.
    deniedReadPaths: [join(homedir(), ".fader"), join(homedir(), ".dev")],
    deniedReadPatterns: [WORKTREE_READ_DENY_PATTERN],
    readPathSubpaths: [...new Set([options.cwd, options.subagentDir, ...(options.envDenyRoots ?? [])])],
    deniedFileReadPatterns: envDenyPatterns([options.cwd, ...(options.envDenyRoots ?? [])]),
  };
  return seatbeltProfile(policy);
}

function subagentId(now: Date): string {
  return `${now.toISOString().replace(/[:.]/g, "-")}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
}

function seedSubagentAgentDir(parentEnv: NodeJS.ProcessEnv, agentDir: string): void {
  mkdirSync(agentDir, { recursive: true });
  const parentAgentDir = parentEnv.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  seedAuth();
  seedModelCatalog();
  // Same routing/compat overrides as the parent run: prefer the parent
  // worker's (already sanitized) copy, fall back to the host's.
  seedModelsConfig(agentDir, [
    join(parentAgentDir, "models.json"),
    join(homedir(), ".pi", "agent", "models.json"),
  ]);

  function seedAuth(): void {
    const target = join(agentDir, "auth.json");
    if (existsSync(target)) return;
    for (const source of [
      join(parentAgentDir, "auth.json"),
      join(homedir(), ".pi", "agent", "auth.json"),
    ]) {
      const content = safeReadFile(source);
      if (content === null) continue;
      writeFileSync(target, content, { mode: 0o600 });
      return;
    }
    if (parentEnv.OPENROUTER_API_KEY) {
      writeFileSync(
        target,
        JSON.stringify({ openrouter: { type: "api_key", key: parentEnv.OPENROUTER_API_KEY } }, null, 2),
        { mode: 0o600 },
      );
    }
  }

  // The child runs offline (PI_OFFLINE inherited) and cannot read the host's
  // agent dir, so copy the cached model catalog alongside the credential —
  // otherwise models newer than the bundled release resolve to pi's custom
  // model id fallback. Prefer the parent worker's copy (already seeded).
  function seedModelCatalog(): void {
    const target = join(agentDir, "models-store.json");
    for (const source of [
      join(parentAgentDir, "models-store.json"),
      join(homedir(), ".pi", "agent", "models-store.json"),
    ]) {
      const content = safeReadFile(source);
      if (content === null) continue;
      if (existsSync(target) && safeReadFile(target) === content) return;
      writeFileSync(target, content, { mode: 0o600 });
      return;
    }
  }
}

export type SpawnSubagentProcess = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ["ignore", "pipe", "pipe"];
    detached: boolean;
  },
) => ChildProcess;

export type KillSubagentTree = (pid: number, signal: NodeJS.Signals, child: ChildProcess) => void;

export interface SubagentProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  graceMs?: number;
  hardKillWaitMs?: number;
  eventsPath?: string;
  signal?: AbortSignal;
  spawnFn?: SpawnSubagentProcess;
  killTree?: KillSubagentTree;
  now?: () => number;
}

export interface SubagentProcessResult {
  timedOut: boolean;
  aborted: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  error?: string;
}

function defaultKillTree(pid: number, signal: NodeJS.Signals, child: ChildProcess): void {
  if (pid > 1) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // group gone or not a group leader — fall through to the direct pid
    }
  }
  try {
    child.kill(signal);
  } catch {
    // already gone
  }
}

/** Run one child with a hard deadline, capturing its JSONL stdout. */
export function runSubagentProcess(options: SubagentProcessOptions): Promise<SubagentProcessResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const graceMs = options.graceMs ?? 2_000;
  const hardKillWaitMs = options.hardKillWaitMs ?? 1_000;
  const spawnFn = options.spawnFn ?? (spawn as unknown as SpawnSubagentProcess);
  const kill = (pid: number, signal: NodeJS.Signals, child: ChildProcess): void =>
    (options.killTree ?? defaultKillTree)(pid, signal, child);

  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnFn(options.command, options.args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (err) {
      resolve({
        timedOut: false,
        aborted: false,
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        durationMs: now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let exited = false;
    let exitCode: number | null = null;
    let termSignal: NodeJS.Signals | null = null;
    let stdout = "";
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let hardTimer: NodeJS.Timeout | undefined;

    const capture = (chunk: Buffer | string, which: "stdout" | "stderr"): void => {
      const text = chunk.toString();
      if (which === "stdout") {
        if (stdout.length < MAX_CAPTURE_BYTES) stdout += text.slice(0, MAX_CAPTURE_BYTES - stdout.length);
      } else if (stderr.length < MAX_CAPTURE_BYTES) {
        stderr += text.slice(0, MAX_CAPTURE_BYTES - stderr.length);
      }
      if (options.eventsPath && which === "stdout") {
        try {
          appendFileSync(options.eventsPath, chunk);
        } catch {
          // capture is best effort; the parent session must not break
        }
      }
    };

    const finish = (error?: string): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // best effort
      }
      resolve({
        timedOut,
        aborted,
        exitCode: timedOut ? 124 : aborted ? (exitCode ?? 130) : exitCode,
        signal: termSignal,
        stdout,
        stderr,
        durationMs: now() - startedAt,
        ...(error ? { error } : {}),
      });
    };

    const onAbort = (): void => {
      if (settled || exited) return;
      aborted = true;
      if (child.pid) kill(child.pid, "SIGTERM", child);
      killTimer = setTimeout(() => {
        if (settled) return;
        if (child.pid) kill(child.pid, "SIGKILL", child);
        hardTimer = setTimeout(() => finish(), hardKillWaitMs);
      }, graceMs);
    };

    child.stdout?.on("data", (chunk: Buffer | string) => capture(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer | string) => capture(chunk, "stderr"));
    child.on("error", (err: Error) => finish(err.message));
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      exited = true;
      exitCode = code;
      termSignal = signal;
      finish();
    });

    timer = setTimeout(() => {
      if (settled || exited) return;
      timedOut = true;
      if (child.pid) kill(child.pid, "SIGTERM", child);
      killTimer = setTimeout(() => {
        if (settled) return;
        if (child.pid) kill(child.pid, "SIGKILL", child);
        hardTimer = setTimeout(() => finish(), hardKillWaitMs);
      }, graceMs);
    }, Math.max(1, options.timeoutMs));

    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/** Last assistant text in a captured Pi JSONL stream (partial-safe). */
export function extractSubagentAnswer(stdout: string): string {
  let answer = "";
  for (const line of stdout.split("\n")) {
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
      const text = content
        .filter((block): block is { type: string; text?: string } => typeof block === "object" && block !== null)
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text as string)
        .join("");
      if (text.trim()) answer = text.trim();
    } catch {
      // partial/corrupt line — keep the last complete answer
    }
  }
  return answer;
}

export interface RunResearchSubagentOptions {
  question: string;
  scope?: string;
  cwd: string;
  runDir: string;
  model: string;
  maxDurationSeconds: number;
  gatewayPort?: number;
  /** Other task worktrees/context dirs: keep their root .env* files denied. */
  protectedReadRoots?: string[];
  parentEnv?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Test hooks. */
  id?: string;
  spawnFn?: SpawnSubagentProcess;
  killTree?: KillSubagentTree;
  now?: () => number;
  graceMs?: number;
  hardKillWaitMs?: number;
  eventsPath?: string;
}

export interface ResearchSubagentResult {
  ok: boolean;
  text: string;
  timedOut: boolean;
  aborted: boolean;
  exitCode: number | null;
  durationMs: number;
  usage: UsageSummary;
  error?: string;
  dir: string;
  eventsPath: string;
}

export interface SubagentResearchRequest {
  id: string;
  question: string;
  scope?: string;
  requestedAt: string;
}

export interface SubagentResearchResponse {
  id: string;
  ok: boolean;
  text: string;
  timedOut: boolean;
  aborted: boolean;
  exitCode: number | null;
  durationMs: number;
  usage: UsageSummary;
  error?: string;
  dir: string;
  eventsPath: string;
}

function atomicWriteJson(path: string, value: unknown, tempDir?: string): void {
  writeFileAtomic(path, JSON.stringify(value, null, 2) + "\n", {
    ...(tempDir ? { tempDir } : {}),
  });
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

const SUBAGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Ids become file names; reject traversal before the supervisor writes. */
function isSafeSubagentId(id: string): boolean {
  return SUBAGENT_ID_RE.test(id) && !id.includes("..");
}

export function requestPath(runDir: string): string {
  return join(runDir, SUBAGENT_REQUEST_FILE);
}

export function responsePath(runDir: string, id: string): string {
  return join(runDir, `${SUBAGENT_RESPONSE_PREFIX}${id}.json`);
}

/** Worker side: persist a research request for the detached supervisor. */
export function writeSubagentRequest(runDir: string, request: SubagentResearchRequest): void {
  atomicWriteJson(requestPath(runDir), request);
}

/** Supervisor side: read and claim the pending request (missing → null). */
export function readSubagentRequest(runDir: string): SubagentResearchRequest | null {
  const text = safeReadFile(requestPath(runDir));
  if (text === null) return null;
  try {
    const raw = JSON.parse(text) as SubagentResearchRequest;
    if (
      typeof raw.id !== "string" ||
      !isSafeSubagentId(raw.id) ||
      typeof raw.question !== "string" ||
      raw.question.trim().length === 0
    ) {
      return null;
    }
    return {
      id: raw.id,
      question: raw.question,
      ...(typeof raw.scope === "string" && raw.scope.trim() ? { scope: raw.scope.trim() } : {}),
      requestedAt: typeof raw.requestedAt === "string" ? raw.requestedAt : "",
    };
  } catch {
    return null;
  }
}

export function clearSubagentRequest(runDir: string): void {
  removeQuietly(requestPath(runDir));
}

export function writeSubagentResponse(runDir: string, response: SubagentResearchResponse): void {
  // The target lives in the worker-writable run dir; the temp file must not.
  atomicWriteJson(responsePath(runDir, response.id), response, ensureTrustedRunDir(runDir));
}

export function readSubagentResponse(runDir: string, id: string): SubagentResearchResponse | null {
  const text = safeReadFile(responsePath(runDir, id));
  if (text === null) return null;
  try {
    const raw = JSON.parse(text) as SubagentResearchResponse;
    if (raw.id !== id || typeof raw.ok !== "boolean" || typeof raw.text !== "string") return null;
    const usage = raw.usage && typeof raw.usage === "object" ? raw.usage : emptyUsage();
    return {
      id: raw.id,
      ok: raw.ok,
      text: raw.text,
      timedOut: raw.timedOut === true,
      aborted: raw.aborted === true,
      exitCode: typeof raw.exitCode === "number" ? raw.exitCode : null,
      durationMs: typeof raw.durationMs === "number" ? raw.durationMs : 0,
      usage: {
        ...emptyUsage(),
        ...usage,
      },
      ...(typeof raw.error === "string" ? { error: raw.error } : {}),
      dir: typeof raw.dir === "string" ? raw.dir : "",
      eventsPath: typeof raw.eventsPath === "string" ? raw.eventsPath : "",
    };
  } catch {
    return null;
  }
}

export function clearSubagentResponse(runDir: string, id: string): void {
  removeQuietly(responsePath(runDir, id));
}

export interface RequestSubagentResearchOptions {
  runDir: string;
  question: string;
  scope?: string;
  maxDurationSeconds: number;
  signal?: AbortSignal;
  /** Test hooks. */
  id?: string;
  pollIntervalMs?: number;
  waitMarginMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Worker side: hand the request to the supervisor and wait for its answer.
 * The supervisor (outside the worker sandbox) owns the read-only child, so
 * nested sandbox-exec — which Seatbelt forbids — is never attempted.
 */
export async function requestSubagentResearch(
  options: RequestSubagentResearchOptions,
): Promise<ResearchSubagentResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const startedAt = now();
  const id = options.id ?? subagentId(new Date());
  const request: SubagentResearchRequest = {
    id,
    question: options.question,
    ...(options.scope ? { scope: options.scope } : {}),
    requestedAt: new Date().toISOString(),
  };
  const fail = (error: string, timedOut = false): ResearchSubagentResult => ({
    ok: false,
    text: "",
    timedOut,
    aborted: options.signal?.aborted === true,
    exitCode: null,
    durationMs: now() - startedAt,
    usage: emptyUsage(),
    error,
    dir: "",
    eventsPath: "",
  });

  try {
    writeSubagentRequest(options.runDir, request);
  } catch (err) {
    return fail(
      `subagent_research: cannot persist the request in ${options.runDir}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const marginMs = options.waitMarginMs ?? 30_000;
  const deadline = startedAt + Math.max(1, options.maxDurationSeconds * 1_000) + marginMs;
  const pollMs = Math.max(25, options.pollIntervalMs ?? 200);
  try {
    for (;;) {
      const response = readSubagentResponse(options.runDir, id);
      if (response) {
        clearSubagentResponse(options.runDir, id);
        return {
          ok: response.ok,
          text: response.text,
          timedOut: response.timedOut,
          aborted: response.aborted,
          exitCode: response.exitCode,
          durationMs: response.durationMs,
          usage: response.usage,
          ...(response.error ? { error: response.error } : {}),
          dir: response.dir,
          eventsPath: response.eventsPath,
        };
      }
      if (options.signal?.aborted) {
        clearSubagentRequest(options.runDir);
        return fail("subagent_research was cancelled", false);
      }
      if (now() > deadline) {
        clearSubagentRequest(options.runDir);
        return fail(
          `subagent_research: supervisor did not answer within ${options.maxDurationSeconds}s + ${Math.round(marginMs / 1_000)}s`,
          true,
        );
      }
      await sleep(pollMs);
    }
  } finally {
    // The supervisor deletes the request when it claims it. On timeout or
    // abort this removes a request the supervisor has not picked up yet.
    clearSubagentRequest(options.runDir);
  }
}

export interface ProcessSubagentResearchOptions {
  runDir: string;
  cwd: string;
  model: string;
  maxDurationSeconds: number;
  gatewayPort?: number;
  protectedReadRoots?: string[];
  parentEnv?: NodeJS.ProcessEnv;
  log?(entry: Record<string, unknown>): void;
  /** Test hook: replace the real read-only child runner. */
  runner?(options: RunResearchSubagentOptions): Promise<ResearchSubagentResult>;
}

/**
 * Supervisor side: claim and execute one pending request, then publish the
 * answer for the blocked worker tool call. Returns false when idle.
 */
export async function processSubagentResearchRequest(
  options: ProcessSubagentResearchOptions,
): Promise<boolean> {
  const request = readSubagentRequest(options.runDir);
  if (!request) return false;
  clearSubagentRequest(options.runDir);
  options.log?.({
    type: "subagent-research-request",
    id: request.id,
    question: request.question.slice(0, 300),
    ...(request.scope ? { scope: request.scope.slice(0, 300) } : {}),
    model: options.model,
  });
  const runner = options.runner ?? runResearchSubagent;
  let result: ResearchSubagentResult;
  try {
    result = await runner({
      question: request.question,
      ...(request.scope ? { scope: request.scope } : {}),
      cwd: options.cwd,
      runDir: options.runDir,
      model: options.model,
      maxDurationSeconds: options.maxDurationSeconds,
      ...(options.gatewayPort !== undefined ? { gatewayPort: options.gatewayPort } : {}),
      ...(options.protectedReadRoots ? { protectedReadRoots: options.protectedReadRoots } : {}),
      ...(options.parentEnv ? { parentEnv: options.parentEnv } : {}),
      id: request.id,
    });
  } catch (err) {
    result = {
      ok: false,
      text: "",
      timedOut: false,
      aborted: false,
      exitCode: null,
      durationMs: 0,
      usage: emptyUsage(),
      error: err instanceof Error ? err.message : String(err),
      dir: "",
      eventsPath: "",
    };
  }
  try {
    writeSubagentResponse(options.runDir, {
      id: request.id,
      ok: result.ok,
      text: result.text,
      timedOut: result.timedOut,
      aborted: result.aborted,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      usage: result.usage,
      ...(result.error ? { error: result.error } : {}),
      dir: result.dir,
      eventsPath: result.eventsPath,
    });
  } catch (err) {
    options.log?.({
      type: "subagent-research-response-error",
      id: request.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  options.log?.({
    type: "subagent-research-response",
    id: request.id,
    ok: result.ok,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    totalTokens: result.usage.totalTokens,
    estimatedCostUsd: result.usage.costUsd,
  });
  return true;
}

export async function runResearchSubagent(
  options: RunResearchSubagentOptions,
): Promise<ResearchSubagentResult> {
  const parentEnv = options.parentEnv ?? process.env;
  const model = options.model.trim();
  const now = options.now ?? Date.now;
  const startedAt = now();
  const id = options.id ?? subagentId(new Date());
  const dir = join(trustedSubagentRoot(options.runDir), id);
  const eventsPath = options.eventsPath ?? join(dir, "events.jsonl");
  const emptyResult = (error: string): ResearchSubagentResult => ({
    ok: false,
    text: "",
    timedOut: false,
    aborted: false,
    exitCode: null,
    durationMs: now() - startedAt,
    usage: emptyUsage(),
    error,
    dir,
    eventsPath,
  });

  if (!model) {
    return emptyResult("subagent_research: no model configured (execution.subagent.model or task model)");
  }
  if (options.gatewayPort === undefined) {
    return emptyResult(
      "subagent_research: read-only Seatbelt profile requires the task gateway — launch the worker with sandboxing enabled",
    );
  }

  mkdirSync(dir, { recursive: true });
  const agentDir = join(dir, "pi-agent");
  seedSubagentAgentDir(parentEnv, agentDir);
  const profilePath = join(dir, "profile.sb");
  writeFileSync(
    profilePath,
    buildSubagentSeatbeltProfile({
      cwd: options.cwd,
      subagentDir: dir,
      gatewayPort: options.gatewayPort,
      ...(options.protectedReadRoots ? { envDenyRoots: options.protectedReadRoots } : {}),
    }),
  );
  writeFileSync(eventsPath, "");

  const depthRaw = Number.parseInt(parentEnv[SUBAGENT_DEPTH_ENV] ?? "0", 10);
  const parentDepth = Number.isFinite(depthRaw) && depthRaw > 0 ? depthRaw : 0;
  const env = buildSubagentEnv(parentEnv, agentDir, parentDepth);
  const prompt = buildSubagentPrompt(options.question, options.scope);
  const args = buildSubagentArgs({ model, prompt });
  const proc = await runSubagentProcess({
    command: "sandbox-exec",
    args: ["-f", profilePath, "pi", ...args],
    cwd: options.cwd,
    env,
    timeoutMs: Math.max(1, Math.floor(options.maxDurationSeconds * 1_000)),
    ...(options.graceMs !== undefined ? { graceMs: options.graceMs } : {}),
    ...(options.hardKillWaitMs !== undefined ? { hardKillWaitMs: options.hardKillWaitMs } : {}),
    ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
    ...(options.killTree ? { killTree: options.killTree } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    eventsPath,
  });

  const usage = summarizeUsage(proc.stdout);
  const text = extractSubagentAnswer(proc.stdout);
  const status = proc.timedOut
    ? "timeout"
    : proc.aborted
      ? "aborted"
      : proc.exitCode === 0
        ? "completed"
        : "failed";
  try {
    appendSubagentUsage(options.runDir, {
      ts: new Date().toISOString(),
      id,
      model,
      status,
      durationMs: proc.durationMs,
      usage,
    });
  } catch {
    // attribution is best effort; the answer still reaches the parent
  }

  let error: string | undefined;
  if (proc.error) {
    error = `subagent_research failed to start: ${proc.error}`;
  } else if (proc.timedOut) {
    error = `subagent_research timed out after ${options.maxDurationSeconds}s`;
  } else if (proc.aborted) {
    error = "subagent_research was cancelled";
  } else if (proc.exitCode !== 0) {
    const detail = proc.stderr.trim().slice(-2_000);
    error = `subagent_research exited with code ${proc.exitCode}${detail ? `: ${detail}` : ""}`;
  } else if (!text) {
    error = "subagent_research returned no answer";
  }

  return {
    ok: error === undefined,
    text,
    timedOut: proc.timedOut,
    aborted: proc.aborted,
    exitCode: proc.exitCode,
    durationMs: proc.durationMs,
    usage,
    ...(error ? { error } : {}),
    dir,
    eventsPath,
  };
}

/** Per-run call budget (sequential tool execution makes this race-free). */
export class SubagentCallBudget {
  readonly max: number;
  private used: number;
  constructor(max: number, initialUsed = 0) {
    this.max = max;
    this.used = Math.max(0, Math.min(initialUsed, Math.max(0, max)));
  }

  get count(): number {
    return this.used;
  }

  get remaining(): number {
    return Math.max(0, this.max - this.used);
  }

  tryAcquire(): boolean {
    if (this.used >= this.max) return false;
    this.used++;
    return true;
  }
}
