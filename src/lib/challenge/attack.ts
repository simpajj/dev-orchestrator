import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { prepareSandbox } from "../sandbox/launch.ts";
import { runSubagentProcess } from "../subagent.ts";
import { ensureTrustedRunDir, safeReadFile, trustedEventsPath } from "../trusted.ts";
import type { MutantResult } from "./mutate.ts";

/**
 * Phase 2: an adversarial Pi worker in the ephemeral worktree.
 *
 * The worker writes reproduction tests into the disposable checkout, runs
 * them with the repo's own verification commands, and records the results
 * in a JSON report under its run dir. The host re-runs every reported
 * failing command before calling it verified — model prose alone never
 * proves a break.
 */

export interface AttackBreak {
  title: string;
  /** Source location under attack (`path:line`). */
  file?: string;
  /** Reproduction test path created by the worker. */
  testFile?: string;
  /** Exact command that fails against the implementation. */
  command?: string;
  /** Repo name/path the command must run in (multi-repo tasks). */
  repo?: string;
  why?: string;
  risk?: string;
}

export interface MatrixProbe {
  title: string;
  dimensions?: string[];
  cases?: number;
  counterexample?: string;
  testFile?: string;
  command?: string;
  repo?: string;
}

export interface AttackConcern {
  title: string;
  file?: string;
  why?: string;
  suggestedTest?: string;
}

export interface AttackReport {
  verifiedBreaks: AttackBreak[];
  unverifiedConcerns: AttackConcern[];
  matrix: MatrixProbe[];
  notes?: string;
}

export interface AttackVerifyResult extends AttackBreak {
  verified: boolean;
  /** Host verification evidence. */
  reason: string;
}

export interface AttackPhaseResult {
  report: AttackReport;
  verifiedBreaks: AttackVerifyResult[];
  /** The final assistant text, for diagnostics when no JSON report exists. */
  finalText?: string;
  error?: string;
  runDir: string;
  eventsPath?: string;
}

export const ATTACK_SYSTEM_PROMPT = `You are an adversarial verification agent. You did NOT write this implementation and you are not here to approve it.

Your job is to try to break it and to prove whether its tests are real. Work only in the disposable worktree(s) you are given. Never touch the task's real worktree or branch; never commit, push, or merge.

Three techniques, in this order:

1. Targeted attack tests — read the diff against its merge-base and find high-risk failure modes: authorization bypasses, cross-tenant leaks, boundary/off-by-one errors, state corruption, and unhandled error paths. For each concrete concern, write a small failing reproduction test.

2. Exhaustive matrix / property probing — when the diff introduces or modifies a pure policy, permission check, validator, parser, or calculation, write a fast cartesian-product or property test that sweeps the input combinations (for example actorRole × tenantMatch × targetState × edge values) and asserts the core invariants across the whole matrix. Prefer many cheap cases over a single anecdote.

3. Run every generated test with the repository's own verification commands. Report ONLY executable breaks — tests that actually fail against the implementation — in verifiedBreaks. Any concern you could not turn into a failing test goes in unverifiedConcerns. Never label a passing test a break.

Write the machine-readable report to EXACTLY the path given in the prompt, and write reproduction/matrix tests into the worktree (never outside it). The host will re-run every command in verifiedBreaks; a command that passes is downgraded to unverified.`;

/** Pi argv for the writable adversarial pass (tests are the deliverable). */
export function buildAttackArgs(model: string, thinking: string, prompt: string): string[] {
  return [
    "--mode", "json",
    "-p",
    "--no-session",
    "--provider", "openrouter",
    "--model", model,
    "--thinking", thinking,
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-mcp",
    "--no-approve",
    "--tools", "read,write,edit,bash,grep,find,ls",
    "--append-system-prompt", ATTACK_SYSTEM_PROMPT,
    prompt,
  ];
}

export interface AttackPromptInput {
  taskId: string;
  focus?: string;
  diff: string;
  survivingMutants: readonly MutantResult[];
  repos: Array<{ name: string; worktree: string; base: string }>;
  reportPath: string;
  detectedCommand?: string;
  /** Optional previous verified breaks (not used by the first pass). */
  notes?: string;
}

const MAX_PROMPT_DIFF = 120_000;

export function buildAttackPrompt(input: AttackPromptInput): string {
  const diff =
    input.diff.length > MAX_PROMPT_DIFF
      ? `${input.diff.slice(0, MAX_PROMPT_DIFF)}\n[diff truncated after ${MAX_PROMPT_DIFF} characters — inspect the worktree for the rest]`
      : input.diff;
  const repoBlock = input.repos
    .map(
      (r, i) =>
        `${i + 1}. ${r.name} — worktree: ${r.worktree}\n   diff against: ${r.base}${i === 0 ? " (your working directory)" : ""}`,
    )
    .join("\n");
  const surviving = input.survivingMutants.filter((m) => m.status === "survived");
  const mutantBlock =
    surviving.length === 0
      ? "(none — mutation testing found no survivors)"
      : surviving
          .map(
            (m) =>
              `- ${m.file}:${m.line} — ${m.description}\n  original: ${JSON.stringify(m.original)}\n  mutant:   ${JSON.stringify(m.replacement)}`,
          )
          .join("\n");

  return `Adversarial challenge for task ${input.taskId}.

Your environment — disposable detached worktrees at the task's current HEAD.
They are yours to modify: write attack tests, run them, and report.
${repoBlock}

${input.focus ? `Focus area (prioritize this): ${input.focus}\n\n` : ""}Repository verification command: ${
    input.detectedCommand ?? "(discover it from package.json / AGENTS.md / Makefile)"
  }

## Surviving mutants from deterministic mutation testing

These mutations of the implementation did NOT make the test suite fail. That
is strong evidence of a weakly asserted or missing test. Inspect each location
and write a test that would have killed the mutant (it must fail on the mutated
behavior, not merely exercise the line).
${mutantBlock}

## Diff against the merge-base

\`\`\`diff
${diff}
\`\`\`

## What to produce

1. Targeted attack tests for concrete high-risk behaviors in the diff.
2. Matrix/property tests for pure logic introduced or changed by the diff.
3. A report at exactly this path:

${input.reportPath}

Report JSON schema (all fields optional except the three arrays):

{
  "verifiedBreaks": [
    {
      "title": "short failure name",
      "risk": "authz | cross-tenant | boundary | state | error-path | matrix | other",
      "file": "source/path.ts:123",
      "testFile": "test/path.test.ts",
      "command": "the exact command that exits non-zero on this implementation",
      "repo": "optional repo name when the task spans several repos",
      "why": "one or two sentences on the invariant that is violated"
    }
  ],
  "unverifiedConcerns": [
    { "title": "...", "file": "path:line", "why": "...", "suggestedTest": "..." }
  ],
  "matrix": [
    {
      "title": "policy matrix: role × tenant × state",
      "dimensions": ["actorRole", "tenantMatch", "targetState"],
      "cases": 36,
      "counterexample": "actorRole=viewer, tenantMatch=false, targetState=published",
      "testFile": "test/policy-matrix.test.ts",
      "command": "the exact command that exits non-zero",
      "repo": "optional repo name"
    }
  ],
  "notes": "anything the host should know"
}

Rules:
- Every entry in verifiedBreaks MUST name a command that actually exits
  non-zero against the implementation. The host re-runs it; passing commands
  are downgraded to unverifiedConcerns.
- Keep matrix dimensions and edge values explicit, and keep the matrix fast
  (seconds, not minutes).
- Do not modify production code to make a test pass. You may only add tests.
- Do not report a concern as a break if you could not make it fail.
- Do not commit, push, stash, or change git branches.`;
}

/** Parse the worker's JSON report; tolerate a code fence and leading prose. */
export function parseAttackReport(text: string): AttackReport {
  const empty: AttackReport = { verifiedBreaks: [], unverifiedConcerns: [], matrix: [] };
  const candidates: string[] = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/g;
  for (const m of text.matchAll(fence)) if (m[1]) candidates.push(m[1]);
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  candidates.push(text);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      return normalizeAttackReport(parsed);
    } catch {
      // try the next candidate
    }
  }
  return empty;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function normalizeAttackReport(raw: Record<string, unknown>): AttackReport {
  const breaks = asArray(raw["verifiedBreaks"])
    .map((entry): AttackBreak | null => {
      if (typeof entry !== "object" || entry === null) return null;
      const e = entry as Record<string, unknown>;
      const title = asString(e["title"]);
      if (!title) return null;
      return {
        title,
        ...(asString(e["file"]) ? { file: asString(e["file"])! } : {}),
        ...(asString(e["testFile"]) ? { testFile: asString(e["testFile"])! } : {}),
        ...(asString(e["command"]) ? { command: asString(e["command"])! } : {}),
        ...(asString(e["repo"]) ? { repo: asString(e["repo"])! } : {}),
        ...(asString(e["why"]) ? { why: asString(e["why"])! } : {}),
        ...(asString(e["risk"]) ? { risk: asString(e["risk"])! } : {}),
      };
    })
    .filter((x): x is AttackBreak => x !== null);
  const concerns = asArray(raw["unverifiedConcerns"])
    .map((entry): AttackConcern | null => {
      if (typeof entry !== "object" || entry === null) return null;
      const e = entry as Record<string, unknown>;
      const title = asString(e["title"]);
      if (!title) return null;
      return {
        title,
        ...(asString(e["file"]) ? { file: asString(e["file"])! } : {}),
        ...(asString(e["why"]) ? { why: asString(e["why"])! } : {}),
        ...(asString(e["suggestedTest"]) ? { suggestedTest: asString(e["suggestedTest"])! } : {}),
      };
    })
    .filter((x): x is AttackConcern => x !== null);
  const matrix = asArray(raw["matrix"])
    .map((entry): MatrixProbe | null => {
      if (typeof entry !== "object" || entry === null) return null;
      const e = entry as Record<string, unknown>;
      const title = asString(e["title"]);
      if (!title) return null;
      const dimensions = asArray(e["dimensions"])
        .map((d) => asString(d))
        .filter((d): d is string => d !== undefined);
      return {
        title,
        ...(dimensions.length > 0 ? { dimensions } : {}),
        ...(asNumber(e["cases"]) !== undefined ? { cases: asNumber(e["cases"])! } : {}),
        ...(asString(e["counterexample"]) ? { counterexample: asString(e["counterexample"])! } : {}),
        ...(asString(e["testFile"]) ? { testFile: asString(e["testFile"])! } : {}),
        ...(asString(e["command"]) ? { command: asString(e["command"])! } : {}),
        ...(asString(e["repo"]) ? { repo: asString(e["repo"])! } : {}),
      };
    })
    .filter((x): x is MatrixProbe => x !== null);
  return {
    verifiedBreaks: breaks,
    unverifiedConcerns: concerns,
    matrix,
    ...(asString(raw["notes"]) ? { notes: asString(raw["notes"])! } : {}),
  };
}

export function readAttackReport(reportPath: string): AttackReport | null {
  // The report lives in a worker-writable run dir. Never follow a symlink:
  // a sandboxed worker could otherwise make the host read an arbitrary file.
  const text = safeReadFile(reportPath);
  if (text === null) return null;
  try {
    return normalizeAttackReport(JSON.parse(text) as Record<string, unknown>);
  } catch {
    return null;
  }
}

export interface AttackRunRequest {
  taskId: string;
  primaryRepoRoot: string;
  worktrees: string[];
  cwd: string;
  prompt: string;
  model: string;
  thinking: string;
  timeoutMs: number;
  runDir: string;
}

export interface AttackRunResult {
  ok: boolean;
  text: string;
  error?: string;
}

export type AttackRunner = (request: AttackRunRequest) => Promise<AttackRunResult>;

function lastAssistantText(stdout: string): string {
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
        .filter(
          (block): block is { type: string; text?: string } =>
            typeof block === "object" && block !== null,
        )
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

/** Default attack runner: one writable, sandboxed, one-shot Pi pass. */
export async function runAttackAgent(request: AttackRunRequest): Promise<AttackRunResult> {
  let sandbox;
  try {
    sandbox = await prepareSandbox({
      taskId: `${request.taskId}-challenge`,
      worktrees: request.worktrees,
      runDir: request.runDir,
      ephemeral: true,
    });
  } catch (err) {
    return {
      ok: false,
      text: "",
      error: `cannot prepare sandbox: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const proxy = `http://localhost:${sandbox.gatewayPort}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...sandbox.env,
    PI_CODING_AGENT_DIR: sandbox.agentDir,
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    PI_OFFLINE: "1",
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    ALL_PROXY: proxy,
    all_proxy: proxy,
    NO_PROXY: "localhost",
    no_proxy: "localhost",
  };
  // Events are host-owned in the trusted tree; the worker-writable run dir
  // must never be the append target (symlink swap would become a host write).
  ensureTrustedRunDir(request.runDir);
  const eventsPath = trustedEventsPath(request.runDir);
  try {
    const proc = await runSubagentProcess({
      command: sandbox.prefix[0] ?? "sandbox-exec",
      args: [
        ...sandbox.prefix.slice(1),
        "pi",
        ...buildAttackArgs(request.model, request.thinking, request.prompt),
      ],
      cwd: request.cwd,
      env,
      timeoutMs: request.timeoutMs,
      eventsPath,
    });
    if (proc.error) return { ok: false, text: "", error: `pi failed to start: ${proc.error}` };
    if (proc.timedOut) {
      return {
        ok: false,
        text: "",
        error: `adversarial worker timed out after ${Math.round(request.timeoutMs / 1000)}s`,
      };
    }
    if (proc.exitCode !== 0) {
      const detail = proc.stderr.trim().slice(-2_000);
      return {
        ok: false,
        text: lastAssistantText(proc.stdout),
        error: `pi exited with code ${proc.exitCode}${detail ? `: ${detail}` : ""}`,
      };
    }
    return { ok: true, text: lastAssistantText(proc.stdout) };
  } finally {
    sandbox.prepared?.cleanup();
    if (sandbox.gatewayPid !== undefined) {
      try {
        process.kill(sandbox.gatewayPid, "SIGTERM");
      } catch {
        // already gone
      }
    }
  }
}

export function attackRunDir(challengeDir: string): string {
  const dir = join(challengeDir, `attack-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
