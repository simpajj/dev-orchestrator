/**
 * Persistent telemetry ledger (`~/.fader/telemetry/runs.jsonl`).
 *
 * One JSON line is archived per cleaned task, immediately before `fader clean`
 * removes the task record and worktrees. The ledger is append-only and lives
 * under the state root (next to `audit/`), so it survives cleanup and can be
 * replayed/summarised by `fader retro` and (future) `fader eval`.
 *
 * Archiving is strictly best-effort: callers must treat extraction and
 * writing as optional observability, never as a precondition for cleanup.
 *
 * Secrets are redacted before anything is written. The ledger is host-owned
 * (~/.fader is denied to workers by Seatbelt), but a task prompt or failure
 * reason can legitimately contain a token the agent saw; log hygiene still
 * applies.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readMergeAudit, type MergeAuditEntry } from "./audit.ts";
import { expandTilde, mergeBase, revParse } from "./git.ts";
import { parseFindings } from "./review/findings.ts";
import { stateRoot, type Task } from "./state.ts";
import { readExecutionSummary, readMonitorLog, type ExecutionSummary, type MonitorLogEntry } from "./execution.ts";
import { eventsPathForRun, safeReadFile } from "./trusted.ts";
import { redactSecrets } from "./redact.ts";
import type { WorkerOutcome } from "./workers/classify.ts";
import { readWorkerOutcome } from "./workers/store.ts";
import { hasUsageEvidence, readRunUsage, type UsageSummary } from "./workers/usage.ts";

export const TELEMETRY_SCHEMA_VERSION = 1;

export type TelemetryFinalStatus = "completed" | "failed" | "interrupted" | "unknown";

export interface TelemetryReviewSummary {
  blockingCount: number;
  minorCount: number;
  /** Short titles of blocking findings, in review order (bounded). */
  blockingTitles: string[];
}

export interface TelemetryRunRecord {
  schemaVersion: 1;
  taskId: string;
  repo?: string;
  profile?: string;
  model?: string;
  thinking?: string;
  createdAt?: string;
  cleanedAt: string;

  finalStatus: TelemetryFinalStatus;
  merged: boolean;
  retryCount: number;

  turns?: number;
  durationSeconds?: number;
  tokensIn?: number;
  tokensOut?: number;
  estimatedCostUsd?: number;

  monitorWarnings?: Record<string, number>;
  toolCallCounts?: Record<string, number>;
  reviewSummary?: TelemetryReviewSummary;
  failureReason?: string;

  /** Replay seed for future `fader eval`. */
  baseCommit?: string;
  mergedCommit?: string;
  issueId?: string;
  prompt?: string;
}

/** Subset of a task worker run telemetry cares about (keeps extraction testable). */
export interface TelemetryWorkerRun {
  dir: string;
  startedAt: string;
  role?: "implementation" | "review";
  outcome?: TelemetryFinalStatus | "running";
  endedAt?: string;
  prompt?: string;
  model?: string;
  thinking?: string;
}

/**
 * Injectable evidence readers. Defaults use the real run artifacts; tests
 * pass deterministic fakes so extraction can be exercised without a live
 * worker.
 */
export interface TelemetrySources {
  readRunUsage(dir: string): UsageSummary | null;
  readExecutionSummary(dir: string): ExecutionSummary | null;
  readMonitorLog(dir: string): MonitorLogEntry[];
  readToolCallCounts(dir: string): Record<string, number>;
  readOutcome(dir: string): WorkerOutcome | null;
  readFindings(path: string): string | null;
  readAudit(): MergeAuditEntry[];
  resolveBaseCommit(repoRoot: string, branch: string, base: string | undefined): Promise<string | undefined>;
  resolveMergedCommit(repoRoot: string, branch: string, merged: boolean): Promise<string | undefined>;
}

export interface ExtractTelemetryOptions {
  /** Primary repo root (defaults to the task's first repo). */
  repoRoot?: string;
  /** Clock injection for deterministic tests. */
  now?: () => Date;
  sources?: Partial<TelemetrySources>;
}

/** Parse `tool_execution_start` records into tool-name counts. */
export function countToolCalls(text: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const raw = JSON.parse(trimmed) as Record<string, unknown>;
      if (raw["type"] !== "tool_execution_start") continue;
      const name = typeof raw["toolName"] === "string" ? raw["toolName"] : "";
      if (!name) continue;
      counts[name] = (counts[name] ?? 0) + 1;
    } catch {
      // malformed line — ignore, the ledger is best-effort
    }
  }
  return counts;
}

const WARNING_KINDS = new Set([
  "loop-warning",
  "loop-recover",
  "no-progress-warning",
  "no-progress-recover",
  "language-anomaly",
  "language-recover",
  "failing-command",
  "edit-churn",
  "convention-deviation",
  "command-timeout",
  "recovery-needed",
]);

/** True for the fixed monitor-signal vocabulary (safe to persist/prompt). */
export function isMonitorWarningType(type: string): boolean {
  return WARNING_KINDS.has(type);
}

/** Count monitor warning/block/recovery signals by type. */
export function countMonitorWarnings(entries: MonitorLogEntry[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of entries) {
    if (!isMonitorWarningType(entry.type)) continue;
    counts[entry.type] = (counts[entry.type] ?? 0) + 1;
  }
  return counts;
}

function mergeCounts(target: Record<string, number>, source: Record<string, number>): void {
  for (const [key, value] of Object.entries(source)) target[key] = (target[key] ?? 0) + value;
}

function primaryRepoRoot(task: Task, fallback?: string): string | undefined {
  return task.repos?.[0]?.repoRoot ?? fallback;
}

function primaryBase(task: Task): string | undefined {
  return task.repos?.[0]?.base ?? task.base;
}

function roleOf(run: TelemetryWorkerRun): "implementation" | "review" {
  return run.role ?? "implementation";
}

function latestRun(runs: TelemetryWorkerRun[], role: "implementation" | "review"): TelemetryWorkerRun | undefined {
  return runs.filter((r) => roleOf(r) === role).at(-1);
}

/**
 * Terminal status is derived from the most trustworthy evidence available:
 * the latest implementation outcome, then explicit task lifecycle states.
 * A merged task is complete even if an earlier run failed and was retried.
 */
export function deriveFinalStatus(task: Task, runs: TelemetryWorkerRun[]): TelemetryFinalStatus {
  if (task.status === "merged") return "completed";
  const lastImpl = latestRun(runs, "implementation");
  const outcome = lastImpl?.outcome;
  if (outcome === "completed" || outcome === "failed" || outcome === "interrupted" || outcome === "unknown") {
    return outcome;
  }
  if (task.status === "stopped") return "interrupted";
  return "unknown";
}

function failureReasonFor(
  task: Task,
  status: TelemetryFinalStatus,
  runs: TelemetryWorkerRun[],
  sources: TelemetrySources,
): string | undefined {
  if (status === "completed") return undefined;
  const lastImpl = runs.filter((r) => roleOf(r) === "implementation").at(-1);
  const reason = lastImpl ? sources.readOutcome(lastImpl.dir)?.reason : undefined;
  if (typeof reason === "string" && reason.trim()) return reason.trim();
  const recovered = task.execution?.lastRecoveryReason;
  return typeof recovered === "string" && recovered.trim() ? recovered.trim() : undefined;
}

function bounded(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}

function latestReviewSummary(runs: TelemetryWorkerRun[], sources: TelemetrySources): TelemetryReviewSummary | undefined {
  const reviewRuns = runs.filter((r) => roleOf(r) === "review");
  for (let i = reviewRuns.length - 1; i >= 0; i--) {
    const path = join(reviewRuns[i]!.dir, "findings.md");
    const text = sources.readFindings(path);
    if (text === null) continue;
    const doc = parseFindings(text);
    return {
      blockingCount: doc.counts.blocking,
      minorCount: doc.counts.minor,
      blockingTitles: doc.findings
        .filter((f) => f.severity === "blocking")
        .map((f) => bounded(f.title.trim(), 120))
        .filter(Boolean)
        .slice(0, 10),
    };
  }
  return undefined;
}

function durationSecondsOf(runs: TelemetryWorkerRun[], fallbackStart: string, fallbackEnd: string): number {
  let totalMs = 0;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]!;
    const start = Date.parse(run.startedAt);
    // A missing endedAt means the next run (or cleanup) bounds this one;
    // never charge idle time between non-contiguous legacy runs.
    const end = Date.parse(run.endedAt ?? runs[i + 1]?.startedAt ?? fallbackEnd);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) totalMs += end - start;
  }
  if (totalMs > 0) return Math.round(totalMs / 1000);
  const start = Date.parse(fallbackStart);
  const end = Date.parse(fallbackEnd);
  return Number.isFinite(start) && Number.isFinite(end) && end >= start
    ? Math.round((end - start) / 1000)
    : 0;
}

function defaultSources(): TelemetrySources {
  return {
    readRunUsage,
    readExecutionSummary,
    readMonitorLog,
    readToolCallCounts: (dir) => {
      const text = safeReadFile(eventsPathForRun(dir));
      return text === null ? {} : countToolCalls(text);
    },
    readOutcome: (dir) => readWorkerOutcome(dir),
    readFindings: (path) => safeReadFile(path),
    readAudit: () => {
      try {
        return readMergeAudit();
      } catch {
        return [];
      }
    },
    resolveBaseCommit: async (repoRoot, branch, base) => {
      if (!base) return undefined;
      try {
        return await mergeBase(repoRoot, branch, base);
      } catch {
        return (await revParse(repoRoot, base)) ?? undefined;
      }
    },
    resolveMergedCommit: async (repoRoot, branch, merged) => {
      if (!merged) return undefined;
      return (await revParse(repoRoot, branch)) ?? undefined;
    },
  };
}

/**
 * Build one telemetry record from the task record plus captured run evidence.
 * Pure with respect to the task object; all filesystem/git access goes
 * through the injected sources.
 */
export async function extractTelemetryRecord(
  task: Task,
  options: ExtractTelemetryOptions = {},
): Promise<TelemetryRunRecord> {
  const sources: TelemetrySources = { ...defaultSources(), ...options.sources };
  const now = options.now ?? (() => new Date());
  const cleanedAt = now().toISOString();
  const repoRoot = primaryRepoRoot(task, options.repoRoot);
  const runs: TelemetryWorkerRun[] = (task.workers ?? []).map((w) => ({
    dir: w.dir,
    startedAt: w.startedAt,
    role: w.role,
    outcome: w.outcome,
    endedAt: w.endedAt,
    prompt: w.prompt,
    model: w.model,
    thinking: w.thinking,
  }));

  const implRuns = runs.filter((r) => roleOf(r) === "implementation");
  const lastImpl = implRuns.at(-1);
  const lastAnyWithModel = [...runs].reverse().find((r) => r.model || r.thinking);

  const finalStatus = deriveFinalStatus(task, runs);
  const merged = task.status === "merged";

  let turns = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let estimatedCostUsd = 0;
  let sawUsage = false;
  const monitorWarnings: Record<string, number> = {};
  const toolCallCounts: Record<string, number> = {};

  for (const run of runs) {
    const usage = sources.readRunUsage(run.dir);
    const execution = sources.readExecutionSummary(run.dir);
    if (usage) {
      // Legacy captures have turns but no per-message usage; do not archive
      // fake zero tokens/cost for them.
      if (hasUsageEvidence(usage) || usage.costUsd > 0) {
        sawUsage = true;
        tokensIn += usage.inputTokens;
        tokensOut += usage.outputTokens;
        estimatedCostUsd += usage.costUsd;
      }
      turns += usage.turns > 0 ? usage.turns : (execution?.turns ?? 0);
    } else if (execution) {
      turns += execution.turns;
      if (execution.usage) {
        sawUsage = true;
        estimatedCostUsd += execution.usage.estimatedCostUsd;
      }
    }
    mergeCounts(monitorWarnings, countMonitorWarnings(sources.readMonitorLog(run.dir)));
    mergeCounts(toolCallCounts, sources.readToolCallCounts(run.dir));
  }

  const reviewSummary = latestReviewSummary(runs, sources);
  const failureReason = failureReasonFor(task, finalStatus, runs, sources);
  const base = primaryBase(task);
  const baseCommit = repoRoot
    ? await sources.resolveBaseCommit(repoRoot, task.branch, base).catch(() => undefined)
    : undefined;

  let mergedCommit: string | undefined;
  if (merged) {
    for (const entry of [...sources.readAudit()].reverse()) {
      if (entry.taskId !== task.id) continue;
      if (Array.isArray(entry.commits) && typeof entry.commits[0] === "string") {
        mergedCommit = entry.commits[0];
        break;
      }
    }
    if (!mergedCommit && repoRoot) {
      mergedCommit = await sources
        .resolveMergedCommit(repoRoot, task.branch, merged)
        .catch(() => undefined);
    }
  }

  const record: TelemetryRunRecord = {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    taskId: task.id,
    cleanedAt,
    finalStatus,
    merged,
    retryCount: Math.max(0, implRuns.length - 1) + (task.reviewFixAttempts ?? 0),
  };
  if (repoRoot) record.repo = repoRoot;
  const profile = task.profile ?? task.plan?.profile;
  if (profile) record.profile = profile;
  const model = lastImpl?.model ?? lastAnyWithModel?.model;
  const thinking = lastImpl?.thinking ?? lastAnyWithModel?.thinking;
  if (model) record.model = model;
  if (thinking) record.thinking = thinking;
  if (task.createdAt) record.createdAt = task.createdAt;
  if (runs.length > 0) {
    record.turns = turns;
    record.durationSeconds = durationSecondsOf(runs, task.createdAt, cleanedAt);
  }
  if (sawUsage) {
    record.tokensIn = tokensIn;
    record.tokensOut = tokensOut;
    record.estimatedCostUsd = estimatedCostUsd;
  }
  if (Object.keys(monitorWarnings).length > 0) record.monitorWarnings = monitorWarnings;
  if (Object.keys(toolCallCounts).length > 0) record.toolCallCounts = toolCallCounts;
  if (reviewSummary) record.reviewSummary = reviewSummary;
  if (failureReason) record.failureReason = failureReason;
  if (baseCommit) record.baseCommit = baseCommit;
  if (mergedCommit) record.mergedCommit = mergedCommit;
  if (task.issue) record.issueId = task.issue;
  const prompt = lastImpl?.prompt ?? [...runs].reverse().find((r) => r.prompt)?.prompt;
  if (prompt) record.prompt = prompt;

  return redactTelemetryRecord(record);
}

/** Redact secret-bearing fields. Safe to run more than once. */
export function redactTelemetryRecord(record: TelemetryRunRecord): TelemetryRunRecord {
  const out: TelemetryRunRecord = { ...record };
  if (out.prompt !== undefined) out.prompt = redactSecrets(out.prompt);
  if (out.failureReason !== undefined) {
    out.failureReason = bounded(redactSecrets(out.failureReason), 500);
  }
  if (out.reviewSummary) {
    out.reviewSummary = {
      ...out.reviewSummary,
      blockingTitles: out.reviewSummary.blockingTitles.map((t) => redactSecrets(t)),
    };
  }
  return out;
}

/** `~/.fader/telemetry/runs.jsonl` (honours FADER_STATE_ROOT for tests). */
export function telemetryLogPath(): string {
  return join(stateRoot(), "telemetry", "runs.jsonl");
}

/**
 * Append one redacted record. Writes are fsynced and the file is created
 * 0600. Throws on failure — callers decide whether that is fatal (clean
 * treats it as a warning).
 */
export function appendTelemetryRecord(
  record: TelemetryRunRecord,
  path: string = telemetryLogPath(),
): void {
  const line = JSON.stringify(redactTelemetryRecord(record)) + "\n";
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(path, "a", 0o600);
  try {
    writeSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export interface TelemetryReadResult {
  records: TelemetryRunRecord[];
  /** Lines skipped because they were not a valid telemetry record. */
  malformed: number;
  /** True when the ledger does not exist yet. */
  missing: boolean;
}

function isTelemetryRecord(value: unknown): value is TelemetryRunRecord {
  if (typeof value !== "object" || value === null) return false;
  const raw = value as Record<string, unknown>;
  const status = raw["finalStatus"];
  return (
    raw["schemaVersion"] === TELEMETRY_SCHEMA_VERSION &&
    typeof raw["taskId"] === "string" &&
    typeof raw["cleanedAt"] === "string" &&
    (status === "completed" || status === "failed" || status === "interrupted" || status === "unknown") &&
    typeof raw["merged"] === "boolean" &&
    typeof raw["retryCount"] === "number" &&
    Number.isFinite(raw["retryCount"])
  );
}

/** Parse JSONL tolerantly: blank lines are ignored, bad lines are counted. */
export function parseTelemetryJsonl(text: string): { records: TelemetryRunRecord[]; malformed: number } {
  const records: TelemetryRunRecord[] = [];
  let malformed = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isTelemetryRecord(parsed)) {
        malformed++;
        continue;
      }
      records.push(parsed);
    } catch {
      malformed++;
    }
  }
  return { records, malformed };
}

/** Read the ledger. A missing file is an empty ledger, not an error. */
export function readTelemetryRecords(path: string = telemetryLogPath()): TelemetryReadResult {
  if (!existsSync(path)) return { records: [], malformed: 0, missing: true };
  const text = readFileSync(path, "utf8");
  return { ...parseTelemetryJsonl(text), missing: false };
}

/** Filter by repo, then take the most recent `last` records. */
export function selectTelemetryRecords(
  records: TelemetryRunRecord[],
  options: { last?: number; repo?: string } = {},
): TelemetryRunRecord[] {
  let selected = records;
  if (options.repo) {
    const wanted = normalizeRepoFilter(options.repo);
    selected = selected.filter((r) => r.repo !== undefined && normalizeRepoFilter(r.repo) === wanted);
  }
  const last = options.last ?? 20;
  if (Number.isFinite(last) && last > 0) selected = selected.slice(-last);
  return selected;
}

function normalizeRepoFilter(repo: string): string {
  return resolve(expandTilde(repo.trim())).replace(/\/+$/, "");
}

