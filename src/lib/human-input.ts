/**
 * Model-initiated human escalation — the file-based IPC used by the worker
 * extension and the orchestrator.
 *
 * Files rather than sockets because a sandboxed headless worker may write
 * only its run directory.
 * The extension therefore writes `input-request.json` there and blocks; the
 * detached supervisor (outside the sandbox) notices it, persists the pending
 * question on the task record, transitions the task to `needs_input`, sends
 * the notification, and pauses execution-monitor timers. `fader answer` writes
 * `input-answer.json` into the same run directory and clears the task state.
 * The extension polls for the answer and returns it as the tool result.
 *
 * This module has no state-file imports: it is loaded inside
 * the worker (and by unit tests) without pulling the orchestrator's state
 * graph.
 */

import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ensureTrustedRunDir, safeReadFile, writeFileAtomic } from "./trusted.ts";

export const INPUT_REQUEST_FILE = "input-request.json";
export const INPUT_ANSWER_FILE = "input-answer.json";

/** What the worker writes when it needs a human decision. */
export interface HumanInputRequest {
  /** Correlates one question with exactly one answer. */
  requestId: string;
  taskId: string;
  question: string;
  context?: string;
  options?: string[];
  askedAt: string;
}

/** What `fader answer` writes for the waiting worker. */
export interface HumanInputAnswer {
  requestId: string;
  response: string;
  answeredAt: string;
}

export function inputRequestPath(runDir: string): string {
  return join(runDir, INPUT_REQUEST_FILE);
}

export function inputAnswerPath(runDir: string): string {
  return join(runDir, INPUT_ANSWER_FILE);
}

function writeJsonAtomic(path: string, value: unknown, tempDir?: string): void {
  writeFileAtomic(path, JSON.stringify(value, null, 2) + "\n", {
    ...(tempDir ? { tempDir } : {}),
  });
}

function readJson(path: string): Record<string, unknown> | null {
  const text = safeReadFile(path);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  return items.length > 0 ? items : undefined;
}

/** Write the pending request atomically (the supervisor polls this file). */
export function writeHumanInputRequest(runDir: string, request: HumanInputRequest): void {
  // Worker-side write: temp stays in the worker-writable run dir.
  writeJsonAtomic(inputRequestPath(runDir), request);
}

/** Read the pending request; null when absent/corrupt/not yet written. */
export function readHumanInputRequest(runDir: string): HumanInputRequest | null {
  const raw = readJson(inputRequestPath(runDir));
  if (!raw) return null;
  if (
    typeof raw["requestId"] !== "string" ||
    typeof raw["taskId"] !== "string" ||
    typeof raw["question"] !== "string"
  ) {
    return null;
  }
  return {
    requestId: raw["requestId"],
    taskId: raw["taskId"],
    question: raw["question"],
    ...(typeof raw["context"] === "string" ? { context: raw["context"] } : {}),
    ...(stringArray(raw["options"]) ? { options: stringArray(raw["options"]) } : {}),
    askedAt: typeof raw["askedAt"] === "string" ? raw["askedAt"] : new Date(0).toISOString(),
  };
}

/** Write the answer atomically (the extension polls this file). */
export function writeHumanInputAnswer(runDir: string, answer: HumanInputAnswer): void {
  // Orchestrator-side write: temp in the supervisor-owned tree so a worker
  // cannot redirect it with a symlink.
  writeJsonAtomic(inputAnswerPath(runDir), answer, ensureTrustedRunDir(runDir));
}

/** Read the answer; null when absent/corrupt or for a different request. */
export function readHumanInputAnswer(runDir: string, requestId?: string): HumanInputAnswer | null {
  const raw = readJson(inputAnswerPath(runDir));
  if (!raw) return null;
  if (
    typeof raw["requestId"] !== "string" ||
    typeof raw["response"] !== "string" ||
    (requestId !== undefined && raw["requestId"] !== requestId)
  ) {
    return null;
  }
  return {
    requestId: raw["requestId"],
    response: raw["response"],
    answeredAt: typeof raw["answeredAt"] === "string" ? raw["answeredAt"] : new Date(0).toISOString(),
  };
}

/** Remove both IPC files (best effort — a missing file is fine). */
export function clearHumanInputFiles(runDir: string): void {
  for (const path of [inputRequestPath(runDir), inputAnswerPath(runDir)]) {
    try {
      unlinkSync(path);
    } catch {
      // already gone
    }
  }
}

export function newHumanInputRequestId(): string {
  return `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

/** Collapse whitespace and bound a question for notifications/status lines. */
export function summarizeQuestion(question: string, max = 160): string {
  const text = question.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** True while a task's worker is blocked on a human answer. */
export function isAwaitingHumanInput(task: { status: string }): boolean {
  return task.status === "needs_input";
}

export interface WaitForAnswerOptions {
  signal?: AbortSignal;
  /** Poll cadence (default 1000 ms). Lower values are useful in tests. */
  pollIntervalMs?: number;
  sleep?(ms: number): Promise<void>;
}

function waitForAbortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Block until `fader answer` writes a matching answer, or the signal aborts.
 * Returns null on abort. Never throws for missing files; malformed files are
 * ignored so a partial write can never satisfy the wrong question.
 */
export async function waitForHumanInputAnswer(
  runDir: string,
  requestId: string,
  opts: WaitForAnswerOptions = {},
): Promise<HumanInputAnswer | null> {
  const interval = Math.max(10, opts.pollIntervalMs ?? 1_000);
  const sleep = opts.sleep ?? ((ms: number) => waitForAbortableSleep(ms, opts.signal));
  for (;;) {
    const answer = readHumanInputAnswer(runDir, requestId);
    if (answer) return answer;
    if (opts.signal?.aborted) return null;
    await sleep(interval);
    if (opts.signal?.aborted) return null;
  }
}

/**
 * Wall-clock accounting that can be paused. Execution monitoring uses this
 * while a worker waits for human input: a paused tool call is not a stall,
 * and run-level limits must not expire because a human took ten minutes to
 * answer.
 */
export class PauseClock {
  private pausedAt: number | null = null;
  private totalPausedMs = 0;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Start a pause; returns false when already paused. */
  pause(): boolean {
    if (this.pausedAt !== null) return false;
    this.pausedAt = this.now();
    return true;
  }

  /** End a pause; returns the duration of this pause (0 when not paused). */
  resume(): number {
    if (this.pausedAt === null) return 0;
    const duration = Math.max(0, this.now() - this.pausedAt);
    this.totalPausedMs += duration;
    this.pausedAt = null;
    return duration;
  }

  get paused(): boolean {
    return this.pausedAt !== null;
  }

  /** Total paused time, including a currently-open pause. */
  get pausedMs(): number {
    return this.totalPausedMs + (this.pausedAt !== null ? Math.max(0, this.now() - this.pausedAt) : 0);
  }

  /** Active elapsed time from `originMs` to now, excluding paused time. */
  elapsed(originMs: number): number {
    return Math.max(0, this.now() - originMs - this.pausedMs);
  }
}
