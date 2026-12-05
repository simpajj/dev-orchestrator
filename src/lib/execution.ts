/**
 * Execution metadata — the observability layer (spec §9/§10).
 *
 * Every headless worker run gets an execution.json, written by the
 * supervisor to the run's trusted tree (with a compatibility mirror in the
 * run dir; readers prefer the trusted copy). It aggregates what the captured
 * evidence can prove: turns,
 * tool calls, command timeouts, recoveries, anomalies, deviations, token
 * usage and estimated cost (provider-reported — an estimate, never billing
 * data). This makes model comparison possible without a benchmark
 * framework: same task, different model, compare execution.json.
 *
 * Also here: the incremental JSONL tail the supervisor uses to watch the
 * event stream while the worker runs, and parsing of the worker
 * extension's monitor.jsonl (agent-side detail the raw stream lacks:
 * block decisions, convention notes, command timeouts, recovery markers).
 */

import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  ensureTrustedRunDir,
  isTrustedRun,
  safeReadFile,
  trustedExecutionPath,
  writeFileAtomic,
} from "./trusted.ts";

export interface ExecutionSummary {
  taskId: string;
  /** Run dir this summary describes. */
  runDir: string;
  model?: string;
  provider?: string;
  startedAt: string;
  endedAt?: string;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  commandsExecuted: number;
  /** Commands killed at the harness deadline. */
  commandTimeouts: number;
  /** Fresh-context recoveries performed within this run's lineage. */
  recoveries: number;
  modelEscalations: number;
  languageAnomalies: number;
  loopDetections: number;
  conventionDeviations: number;
  /** True when the run ended requiring human intervention. */
  interventionRequired: boolean;
  usage?: { totalTokens: number; estimatedCostUsd: number };
  /** Best-effort: PR URLs observed in assistant prose (never proof of correctness). */
  prUrls: string[];
  finalStatus: string;
  /** Why the run ended / needed intervention (short human string). */
  finalReason?: string;
}

/**
 * Atomic write: authoritative copy in the supervisor-owned tree plus a
 * best-effort compatibility mirror in the run dir. Readers prefer the
 * trusted copy, so a worker tampering with the mirror changes nothing.
 */
export function writeExecutionSummary(dir: string, summary: ExecutionSummary): string {
  const body = JSON.stringify(summary, null, 2) + "\n";
  mkdirSync(dir, { recursive: true });
  const trustedDir = ensureTrustedRunDir(dir);
  writeFileAtomic(trustedExecutionPath(dir), body, { tempDir: trustedDir });
  const mirror = join(dir, "execution.json");
  try {
    writeFileAtomic(mirror, body, { tempDir: trustedDir });
  } catch {
    // the trusted copy is authoritative; a mirror failure is not fatal
  }
  return mirror;
}

function parseExecution(text: string | null): ExecutionSummary | null {
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as ExecutionSummary;
    if (typeof parsed.taskId !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Read a run's execution.json; trusted first, legacy mirror second. */
export function readExecutionSummary(dir: string): ExecutionSummary | null {
  const trusted = parseExecution(safeReadFile(trustedExecutionPath(dir)));
  if (trusted) return trusted;
  // New runs ignore a forged run-dir mirror; only legacy runs read it.
  if (isTrustedRun(dir)) return null;
  return parseExecution(safeReadFile(join(dir, "execution.json")));
}

// --- incremental JSONL tail ------------------------------------------------------

export interface TailState {
  /** Byte offset of the next unread position. */
  offset: number;
  /** Trailing partial line (no LF yet) carried to the next read. */
  pending: string;
}

export interface TailResult {
  lines: string[];
  state: TailState;
  /** false when the file is missing (not started / cleaned up). */
  readable: boolean;
}

/**
 * Read complete new lines from a growing JSONL file. Tolerates truncation
 * and rotation: if the file shrank (rewritten), restart from zero.
 */
export function tailJsonl(path: string, state: TailState): TailResult {
  const text = safeReadFile(path);
  if (text === null) return { lines: [], state, readable: false };
  let offset = state.offset;
  if (text.length < offset) offset = 0; // rewritten file
  const chunk = text.slice(offset);
  const parts = chunk.split("\n");
  const pending = parts.pop() ?? "";
  const lines: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const piece = parts[i]!;
    if (i === 0 && state.pending) {
      // Complete the previously partial line.
      if ((state.pending + piece).trim().length > 0) lines.push(state.pending + piece);
    } else if (piece.trim().length > 0) {
      lines.push(piece);
    }
  }
  const carry = state.pending && parts.length === 0 ? state.pending + chunk : pending;
  return { lines, state: { offset: text.length, pending: carry }, readable: true };
}

export function freshTailState(): TailState {
  return { offset: 0, pending: "" };
}

/** Last-modified time of a file; null when it does not exist. */
export function mtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

// --- monitor log ------------------------------------------------------------------

export interface MonitorLogEntry {
  ts: string;
  type: string;
  [key: string]: unknown;
}

/** Parse complete monitor.jsonl lines; malformed lines are skipped. */
export function parseMonitorLines(lines: string[]): MonitorLogEntry[] {
  const out: MonitorLogEntry[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as MonitorLogEntry;
      if (typeof parsed.type === "string") out.push(parsed);
    } catch {
      // tolerant
    }
  }
  return out;
}

/** Read the whole monitor log of a run dir (missing file → empty). */
export function readMonitorLog(runDir: string): MonitorLogEntry[] {
  const text = safeReadFile(join(runDir, "monitor.jsonl"));
  return text === null ? [] : parseMonitorLines(text.split("\n"));
}

/** One-line human summary for status output. */
export function describeExecution(s: ExecutionSummary): string {
  const parts: string[] = [`${s.turns} turns`, `${s.toolCalls} tool calls`];
  if (s.commandTimeouts > 0) parts.push(`${s.commandTimeouts} command timeout${s.commandTimeouts === 1 ? "" : "s"}`);
  if (s.recoveries > 0) parts.push(`${s.recoveries} recover${s.recoveries === 1 ? "y" : "ies"}`);
  if (s.languageAnomalies > 0) parts.push(`${s.languageAnomalies} language anomal${s.languageAnomalies === 1 ? "y" : "ies"}`);
  if (s.loopDetections > 0) parts.push(`${s.loopDetections} loop detection${s.loopDetections === 1 ? "" : "s"}`);
  if (s.conventionDeviations > 0) parts.push(`${s.conventionDeviations} convention deviation${s.conventionDeviations === 1 ? "" : "s"}`);
  if (s.usage && s.usage.estimatedCostUsd > 0) {
    const usd = s.usage.estimatedCostUsd;
    parts.push(`~$${usd < 1 ? usd.toFixed(4) : usd.toFixed(2)} est`);
  }
  if (s.interventionRequired) parts.push("INTERVENTION REQUIRED");
  return parts.join(" · ");
}

/** Extract GitHub PR URLs from assistant prose (best-effort association). */
export function extractPrUrls(text: string): string[] {
  const matches = text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g);
  return [...new Set(matches ?? [])];
}
