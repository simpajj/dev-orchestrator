/**
 * Shared shapes for the execution monitor — consumed by BOTH the in-Pi
 * worker extension (exact, in-process view: pre-execution tool calls,
 * blocking decisions) and the detached supervisor (backstop: tails the
 * captured events.jsonl). Keeping one engine means both views agree on
 * thresholds and vocabulary; neither invents its own semantics.
 *
 * The engine is deliberately small: it observes events that are already
 * available (Pi JSON stream / extension callbacks) and emits decisions.
 * It is NOT an agent framework — no LLM judging, no second source of
 * truth for worker state (task state stays in tasks.json).
 */

/** Normalized stream event. Produced from Pi events (extension) or parsed
 *  events.jsonl lines (supervisor). Fields are optional where the source
 *  may not provide them; the engine treats absence as "no evidence". */
export type StreamEvent =
  | { type: "session"; id?: string; cwd?: string }
  | { type: "turn_start" }
  | { type: "turn_end"; stopReason?: string; errorMessage?: string }
  | {
      type: "message_end";
      role: "assistant" | "user" | "toolResult" | "other";
      /** Concatenated text blocks (assistant prose; empty otherwise). */
      text: string;
      model?: string;
      provider?: string;
      usage?: { totalTokens?: number; costTotal?: number };
    }
  | { type: "tool_start"; toolCallId: string; toolName: string; args?: unknown }
  | { type: "tool_end"; toolCallId: string; toolName: string; isError: boolean; durationMs?: number };

/** What the engine decided after consuming an event. */
export type MonitorDecision =
  | { action: "log"; kind: MonitorEventKind; detail?: string }
  | {
      /** Tell the agent something (steer). Delivered once per episode. */
      action: "warn";
      kind: MonitorEventKind;
      message: string;
      detail?: string;
    }
  | {
      /** Block a proposed tool call (extension-side only; supervisor logs). */
      action: "block-tool";
      kind: MonitorEventKind;
      toolCallId: string;
      reason: string;
    }
  | {
      /** Ask the agent for a structured progress report (becomes handoff). */
      action: "progress-report";
      kind: MonitorEventKind;
      message: string;
    }
  | {
      /** Execution is unhealthy; the supervisor should recover. */
      action: "recover";
      kind: MonitorEventKind;
      reason: string;
    };

export type MonitorEventKind =
  | "loop-warning"
  | "loop-recover"
  | "failing-command"
  | "edit-churn"
  | "no-progress-warning"
  | "no-progress-recover"
  | "language-anomaly"
  | "language-recover"
  | "convention-deviation"
  | "command-timeout"
  | "handoff"
  | "usage";

/** Tool names whose repetition is inspection, not a loop (spec: repeated
 *  read-only inspection is not necessarily a loop). */
export const READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  // A blocked human question is not a repeated mutation; repeating it after
  // a failed/ambiguous answer must not trip the identical-call loop.
  "ask_human",
]);

/** Monitor thresholds (all configurable via ~/.dev/config.json). */
export interface MonitorThresholds {
  /** Consecutive identical tool calls before a warning. */
  identicalToolCallWarn: number;
  /** Consecutive identical tool calls before recovery intervention. */
  identicalToolCallRecover: number;
  /** Turns without observable progress before requesting a progress report. */
  noProgressWarn: number;
  /** Turns without observable progress before recovery. */
  noProgressRecover: number;
  /** Consecutive assistant messages in an unexpected language before recovery. */
  languageRecoverAfter: number;
  /** Edits of the same file without an intervening successful command
   *  before the churn counts as thrash rather than progress. */
  editChurnThreshold: number;
  /** Same failing command repeated this many times before a warning. */
  failingCommandWarn: number;
  /** Same failing command repeated this many times before recovery. */
  failingCommandRecover: number;
  /** Unjustified bypasses of an established repo script before blocking. */
  conventionDeviationBlock: number;
}

export const DEFAULT_THRESHOLDS: MonitorThresholds = {
  identicalToolCallWarn: 3,
  identicalToolCallRecover: 5,
  noProgressWarn: 5,
  noProgressRecover: 8,
  languageRecoverAfter: 2,
  editChurnThreshold: 4,
  failingCommandWarn: 3,
  failingCommandRecover: 5,
  conventionDeviationBlock: 3,
};

/** Stable JSON stringify with sorted keys (tool-call signature). */
export function stableArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  if (typeof args !== "object") return String(args);
  const seen = new Set<Record<string, unknown>>();
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      if (seen.has(obj)) return "[circular]";
      seen.add(obj);
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(obj).sort()) out[k] = walk(obj[k]);
      seen.delete(obj);
      return out;
    }
    return v;
  };
  return JSON.stringify(walk(args));
}

/** Extract the file path an edit/write-style tool call targets, if any. */
export function mutatedPath(toolName: string, args: unknown): string | undefined {
  if (toolName !== "edit" && toolName !== "write") return undefined;
  if (!args || typeof args !== "object") return undefined;
  const path = (args as Record<string, unknown>)["path"];
  return typeof path === "string" ? path : undefined;
}
