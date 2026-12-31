import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { loadConfig } from "../config.ts";
import { gitOut, mergeBase, revParse } from "../git.ts";
import { prepareSandbox } from "../sandbox/launch.ts";
import { buildSubagentArgs, runSubagentProcess } from "../subagent.ts";
import { walkthroughHeadKey, walkthroughsDir } from "./cache.ts";
import { splitDiffPatches } from "./diff.ts";
import { ASK_SYSTEM_PROMPT, WALKTHROUGH_SYSTEM_PROMPT, buildAskPrompt, buildWalkthroughPrompt } from "./prompt.ts";
import type {
  CollectedRepoDiff,
  GeneratedWalkthrough,
  WalkthroughData,
  WalkthroughPatch,
} from "./types.ts";
import { emptyWalkthrough, fallbackWalkthrough, parseWalkthroughOutput } from "./validate.ts";

/** Keep prompts bounded; the model can inspect the worktree for the rest. */
export const MAX_WALKTHROUGH_DIFF_CHARS = 150_000;

export interface WalkthroughRepoInput {
  repoRoot: string;
  worktree: string;
  branch: string;
  /** Effective base (repo-level base already resolved over the task base). */
  base: string;
}

function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

/** Collect one repo's diff exactly like `fader diff <slug>`: merge-base, then
 *  uncommitted changes and untracked files. */
export async function collectRepoDiff(repo: WalkthroughRepoInput): Promise<CollectedRepoDiff> {
  const name = basename(repo.repoRoot) || repo.repoRoot.split("/").filter(Boolean).pop() || "repo";
  const base: CollectedRepoDiff = {
    name,
    repoRoot: repo.repoRoot,
    worktree: repo.worktree,
    branch: repo.branch,
    base: repo.base,
    mergeBase: null,
    head: null,
    files: [],
    stat: "",
    diff: "",
    untracked: [],
    truncated: false,
    patches: [],
  };
  if (!existsSync(repo.worktree)) {
    return { ...base, error: `worktree missing: ${repo.worktree}` };
  }

  const mb = await mergeBase(repo.worktree, repo.base, "HEAD").catch(() => null);
  const from = mb ?? repo.base;
  const [head, commits, committedStat, committed, dirty, untrackedRaw, committedNames, dirtyNames] =
    await Promise.all([
      revParse(repo.worktree, "HEAD"),
      gitOut(repo.worktree, ["log", "--oneline", `${from}..HEAD`]).catch(() => ""),
      gitOut(repo.worktree, ["diff", "--stat", from, "HEAD"]).catch(() => ""),
      gitOut(repo.worktree, ["diff", from, "HEAD"]).catch(() => ""),
      gitOut(repo.worktree, ["diff"]).catch(() => ""),
      gitOut(repo.worktree, ["ls-files", "--others", "--exclude-standard"]).catch(() => ""),
      gitOut(repo.worktree, ["diff", "--name-only", from, "HEAD"]).catch(() => ""),
      gitOut(repo.worktree, ["diff", "--name-only"]).catch(() => ""),
    ]);

  const untracked = splitLines(untrackedRaw);
  const files = uniqueSorted([
    ...splitLines(committedNames),
    ...splitLines(dirtyNames),
    ...untracked,
  ]);
  const fullDiff = [commits ? `Commits:\n${commits}` : "", committed, dirty]
    .filter((part) => part.trim() !== "")
    .join("\n");
  const truncated = fullDiff.length > MAX_WALKTHROUGH_DIFF_CHARS;
  const diff = truncated
    ? `${fullDiff.slice(0, MAX_WALKTHROUGH_DIFF_CHARS)}\n[diff truncated after ${MAX_WALKTHROUGH_DIFF_CHARS} characters]`
    : fullDiff;

  return {
    ...base,
    mergeBase: mb,
    head,
    files,
    stat: committedStat,
    diff,
    untracked,
    truncated,
    patches: splitDiffPatches(diff),
  };
}

/** Collect every repo's diff for a multi-repo task. */
export async function collectTaskDiffs(
  repos: readonly WalkthroughRepoInput[],
): Promise<CollectedRepoDiff[]> {
  const diffs = await Promise.all(repos.map((repo) => collectRepoDiff(repo)));
  if (diffs.length <= 1) return diffs;
  // Step file paths are "<repo>/<path>" in multi-repo walkthroughs; keep the
  // cached patches in the same namespace.
  return diffs.map((diff) => ({
    ...diff,
    patches: diff.patches.map((patch) => ({
      path: `${diff.name}/${patch.path}`,
      patch: patch.patch,
    })),
  }));
}

/** Cheap HEAD-only key for cache checks (no diff work). */
export async function collectTaskHeadKey(
  repos: readonly WalkthroughRepoInput[],
): Promise<string> {
  const heads = await Promise.all(
    repos.map(async (repo) => ({
      repoRoot: repo.repoRoot,
      sha: existsSync(repo.worktree) ? await revParse(repo.worktree, "HEAD") : null,
    })),
  );
  return walkthroughHeadKey(heads);
}

export interface ReadOnlyPiRequest {
  taskId: string;
  primaryRepoRoot: string;
  worktrees: string[];
  cwd: string;
  prompt: string;
  systemPrompt: string;
  model: string;
  timeoutMs: number;
  runDir: string;
}

export interface ReadOnlyPiResult {
  ok: boolean;
  text: string;
  error?: string;
}

/** Test seam: replace the sandboxed Pi invocation. */
export type ReadOnlyPiRunner = (request: ReadOnlyPiRequest) => Promise<ReadOnlyPiResult>;

/**
 * One-shot read-only Pi pass. Uses the same Seatbelt read-only profile as
 * review snapshots and research sub-agents: worktrees readable, never
 * writable; only the run dir (prompt/events) is writable; egress via the
 * task gateway.
 */
async function runReadOnlyPi(request: ReadOnlyPiRequest): Promise<ReadOnlyPiResult> {
  let sandbox;
  try {
    sandbox = await prepareSandbox({
      taskId: `${request.taskId}-${basename(request.runDir)}`,
      worktrees: [],
      readOnlyPaths: request.worktrees,
      runDir: request.runDir,
      ephemeral: true,
    });
  } catch (err) {
    return {
      ok: false,
      text: "",
      error: `cannot prepare read-only sandbox: ${err instanceof Error ? err.message : String(err)}`,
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

  try {
    const proc = await runSubagentProcess({
      command: sandbox.prefix[0] ?? "sandbox-exec",
      args: [
        ...sandbox.prefix.slice(1),
        "pi",
        ...buildSubagentArgs({
          model: request.model,
          prompt: request.prompt,
          systemPrompt: request.systemPrompt,
        }),
      ],
      cwd: request.cwd,
      env,
      timeoutMs: request.timeoutMs,
      eventsPath: join(request.runDir, "events.jsonl"),
    });
    if (proc.error) return { ok: false, text: "", error: `pi failed to start: ${proc.error}` };
    if (proc.timedOut) {
      return {
        ok: false,
        text: "",
        error: `pi timed out after ${Math.round(request.timeoutMs / 1000)}s`,
      };
    }
    if (proc.exitCode !== 0) {
      const detail = proc.stderr.trim().slice(-2_000);
      return {
        ok: false,
        text: "",
        error: `pi exited with code ${proc.exitCode}${detail ? `: ${detail}` : ""}`,
      };
    }
    const text = lastAssistantText(proc.stdout);
    if (!text) return { ok: false, text: "", error: "pi returned no answer" };
    return { ok: true, text };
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

/** Last assistant text in a captured Pi JSONL stream (partial-safe). */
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

/**
 * Private run dir under the project state tree. Keeping auth.json here is a
 * security boundary: every sandboxed worker is denied reads of ~/.fader, so
 * one task cannot read another's OpenRouter credential. The Seatbelt profile
 * adds literal read allows for this path's ancestors so Pi's realpath() and
 * auth-store locking can lstat() them; contents remain denied.
 */
function makeRunDir(primaryRepoRoot: string, label: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = join(walkthroughsDir(primaryRepoRoot), "runs", `${label}-${stamp}-${process.pid}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function displayPath(diff: CollectedRepoDiff, path: string, multiRepo: boolean): string {
  return multiRepo ? `${diff.name}/${path}` : path;
}

function fallbackFor(repos: CollectedRepoDiff[], reason: string): WalkthroughData {
  const multiRepo = repos.length > 1;
  const files = repos.flatMap((diff) => diff.files.map((file) => displayPath(diff, file, multiRepo)));
  return fallbackWalkthrough(files, reason);
}

export interface GenerateWalkthroughOptions {
  taskId: string;
  issue?: string;
  repos: CollectedRepoDiff[];
  primaryRepoRoot: string;
  model?: string;
  timeoutMs?: number;
  /** Test seam. */
  runner?: ReadOnlyPiRunner;
}

/** Run the semantic grouping pass and fall back deterministically on failure. */
export async function generateWalkthrough(
  options: GenerateWalkthroughOptions,
): Promise<GeneratedWalkthrough> {
  const patches: WalkthroughPatch[] = options.repos.flatMap((repo) => repo.patches);
  if (options.repos.every((repo) => repo.files.length === 0)) {
    return { walkthrough: emptyWalkthrough(), patches, source: "empty" };
  }

  const config = loadConfig();
  const model = options.model ?? config.execution?.subagent?.model ?? config.defaultModel;
  if (!model) {
    return {
      walkthrough: fallbackFor(options.repos, "no model configured"),
      patches,
      source: "fallback",
      warning: "no model configured (execution.subagent.model or defaultModel)",
    };
  }

  const runDir = makeRunDir(options.primaryRepoRoot, `${options.taskId}-walkthrough`);
  const prompt = buildWalkthroughPrompt({
    taskId: options.taskId,
    ...(options.issue ? { issue: options.issue } : {}),
    repos: options.repos,
  });
  writeFileSync(join(runDir, "prompt.md"), prompt, { mode: 0o600 });

  const runner = options.runner ?? runReadOnlyPi;
  const primary = options.repos[0];
  const result = await runner({
    taskId: options.taskId,
    primaryRepoRoot: options.primaryRepoRoot,
    worktrees: options.repos.map((repo) => repo.worktree),
    cwd: primary?.worktree ?? options.primaryRepoRoot,
    prompt,
    systemPrompt: WALKTHROUGH_SYSTEM_PROMPT,
    model,
    timeoutMs: options.timeoutMs ?? 180_000,
    runDir,
  });
  if (!result.ok) {
    return {
      walkthrough: fallbackFor(options.repos, result.error ?? "model pass failed"),
      patches,
      source: "fallback",
      warning: result.error ?? "model pass failed",
      runDir,
    };
  }

  const parsed = parseWalkthroughOutput(result.text);
  if (!parsed.ok) {
    return {
      walkthrough: fallbackFor(options.repos, `output rejected: ${parsed.reason}`),
      patches,
      source: "fallback",
      warning: `output rejected by walkthrough validator: ${parsed.reason}`,
      runDir,
    };
  }
  if (parsed.walkthrough.steps.length === 0) {
    return {
      walkthrough: fallbackFor(options.repos, "model returned no steps"),
      patches,
      source: "fallback",
      warning: "model returned a walkthrough with no steps",
      runDir,
    };
  }
  return { walkthrough: parsed.walkthrough, patches, source: "model", runDir };
}

export interface AskWalkthroughOptions {
  taskId: string;
  issue?: string;
  question: string;
  repos: CollectedRepoDiff[];
  primaryRepoRoot: string;
  cachedSummary?: string;
  model?: string;
  timeoutMs?: number;
  /** Test seam. */
  runner?: ReadOnlyPiRunner;
}

export interface AskWalkthroughResult {
  ok: boolean;
  answer: string;
  error?: string;
  runDir?: string;
}

/** Run the fast read-only Q&A pass against the task worktree + diff. */
export async function answerWalkthroughQuestion(
  options: AskWalkthroughOptions,
): Promise<AskWalkthroughResult> {
  const question = options.question.trim();
  if (!question) return { ok: false, answer: "", error: "question is empty" };

  const config = loadConfig();
  const model = options.model ?? config.execution?.subagent?.model ?? config.defaultModel;
  if (!model) {
    return { ok: false, answer: "", error: "no model configured (execution.subagent.model or defaultModel)" };
  }

  const runDir = makeRunDir(options.primaryRepoRoot, `${options.taskId}-ask`);
  const prompt = buildAskPrompt({
    taskId: options.taskId,
    ...(options.issue ? { issue: options.issue } : {}),
    question,
    repos: options.repos,
    ...(options.cachedSummary ? { cachedSummary: options.cachedSummary } : {}),
  });
  writeFileSync(join(runDir, "prompt.md"), prompt, { mode: 0o600 });

  const runner = options.runner ?? runReadOnlyPi;
  const primary = options.repos[0];
  const result = await runner({
    taskId: options.taskId,
    primaryRepoRoot: options.primaryRepoRoot,
    worktrees: options.repos.map((repo) => repo.worktree),
    cwd: primary?.worktree ?? options.primaryRepoRoot,
    prompt,
    systemPrompt: ASK_SYSTEM_PROMPT,
    model,
    timeoutMs: options.timeoutMs ?? 90_000,
    runDir,
  });
  if (!result.ok) {
    return { ok: false, answer: "", error: result.error ?? "Q&A pass failed", runDir };
  }
  const answer = result.text.trim();
  if (!answer) return { ok: false, answer: "", error: "Q&A pass returned no answer", runDir };
  return { ok: true, answer, runDir };
}
