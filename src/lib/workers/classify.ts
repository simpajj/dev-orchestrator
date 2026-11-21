/**
 * Worker event parsing and outcome classification.
 *
 * Raw input is Pi's JSON event stream (docs/json.md), captured verbatim to
 * events.jsonl by the spawn wrapper. Parsing is deliberately forgiving:
 * partial final lines, malformed JSON, and unknown event types are counted,
 * never thrown.
 *
 * Verified Pi schema facts this module relies on (pi 1.5.2):
 * - First record: {"type":"session","version":3,"id":...,"cwd":...}
 * - Terminal evidence: the last turn_end.message.stopReason, one of
 *   "pending"|"stop"|"length"|"toolUse"|"error"|"aborted"|"deferred"
 * - agent_settled {aborted} can be false even when the run failed (exit 0);
 *   stopReason "error" carries errorMessage.
 * - tool_execution_end {isError} is per-tool, not run-level.
 */

export type WorkerStatus = "running" | "completed" | "failed" | "interrupted" | "unknown";

export type WorkerEvent =
  | { kind: "started"; sessionId?: string; cwd?: string }
  | { kind: "turn-ended"; stopReason: string; errorMessage?: string }
  | { kind: "tool-error"; toolName: string }
  | { kind: "settled"; aborted: boolean }
  | { kind: "malformed" }
  | { kind: "unknown"; rawType: string };

export interface WorkerOutcome {
  status: WorkerStatus;
  reason?: string;
  /** Pi's own exit code, from the exit-code file. Reported, never trusted alone. */
  exitCode: number | null;
  /** Pi session id from the stream's session header, when present. */
  piSessionId?: string;
  toolErrorCount: number;
  malformedLines: number;
  unknownEvents: number;
}

export interface ParsedStream {
  events: WorkerEvent[];
  partialLastLine: boolean;
}

/** Split a JSONL capture into normalized events. Tolerant by design. */
export function parseWorkerStream(text: string): ParsedStream {
  const events: WorkerEvent[] = [];
  const lines = text.split("\n");
  let partialLastLine = false;

  // A trailing chunk without LF is a partially written final line — drop it.
  const last = lines[lines.length - 1];
  if (last !== undefined && last !== "") {
    partialLastLine = true;
    lines.pop();
  } else if (lines.length > 0) {
    lines.pop(); // drop the empty trailing element from the final "\n"
  }

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      events.push({ kind: "malformed" });
      continue;
    }
    const type = typeof raw["type"] === "string" ? raw["type"] : "";
    switch (type) {
      case "session":
        events.push({
          kind: "started",
          sessionId: typeof raw["id"] === "string" ? raw["id"] : undefined,
          cwd: typeof raw["cwd"] === "string" ? raw["cwd"] : undefined,
        });
        break;
      case "turn_end": {
        const msg = raw["message"] as { stopReason?: unknown; errorMessage?: unknown } | undefined;
        events.push({
          kind: "turn-ended",
          stopReason: typeof msg?.stopReason === "string" ? msg.stopReason : "unknown",
          errorMessage: typeof msg?.errorMessage === "string" ? msg.errorMessage : undefined,
        });
        break;
      }
      case "tool_execution_end": {
        if (raw["isError"] === true) {
          events.push({
            kind: "tool-error",
            toolName: typeof raw["toolName"] === "string" ? raw["toolName"] : "unknown-tool",
          });
        }
        break;
      }
      case "agent_settled":
        events.push({ kind: "settled", aborted: raw["aborted"] === true });
        break;
      default:
        events.push({ kind: "unknown", rawType: type || "(no type)" });
        break;
    }
  }
  return { events, partialLastLine };
}

/**
 * Reduce normalized events + the worker's own exit code into an outcome.
 *
 * Rules:
 * - abort evidence wins over everything (an aborted run is interrupted)
 * - completed requires: last stopReason "stop", a non-aborted settled event,
 *   and no exit-code contradiction
 * - "error" and "length" stopReasons are terminal failures (with reasons)
 * - missing, empty, or contradictory evidence stays unknown
 * - tool errors never classify the run; they are counted
 */
export function classifyWorker(events: WorkerEvent[], exitCode: number | null): WorkerOutcome {
  const base: WorkerOutcome = {
    status: "unknown",
    exitCode,
    toolErrorCount: 0,
    malformedLines: 0,
    unknownEvents: 0,
  };
  if (events.length === 0) {
    return { ...base, status: "unknown", reason: "no events captured" };
  }

  let lastTurn: Extract<WorkerEvent, { kind: "turn-ended" }> | undefined;
  let settled: Extract<WorkerEvent, { kind: "settled" }> | undefined;
  for (const e of events) {
    if (e.kind === "turn-ended") lastTurn = e;
    else if (e.kind === "settled") settled = e;
    else if (e.kind === "tool-error") base.toolErrorCount++;
    else if (e.kind === "malformed") base.malformedLines++;
    else if (e.kind === "unknown") base.unknownEvents++;
    else if (e.kind === "started" && e.sessionId) base.piSessionId = e.sessionId;
  }

  const aborted =
    settled?.aborted === true || events.some((e) => e.kind === "turn-ended" && e.stopReason === "aborted");
  if (aborted) {
    return { ...base, status: "interrupted", reason: "agent run was aborted" };
  }

  if (!lastTurn) {
    return { ...base, status: "unknown", reason: "no terminal turn evidence" };
  }

  switch (lastTurn.stopReason) {
    case "stop": {
      if (!settled) {
        return { ...base, status: "unknown", reason: "run ended without agent_settled" };
      }
      if (exitCode !== null && exitCode !== 0) {
        return { ...base, status: "unknown", reason: `events say completed but exit code was ${exitCode}` };
      }
      return { ...base, status: "completed" };
    }
    case "error":
      return { ...base, status: "failed", reason: lastTurn.errorMessage ?? "agent error" };
    case "length":
      return { ...base, status: "failed", reason: "output truncated (stopReason: length)" };
    case "toolUse":
    case "deferred":
    case "pending":
      return { ...base, status: "unknown", reason: `abnormal terminal stopReason: ${lastTurn.stopReason}` };
    default:
      return { ...base, status: "unknown", reason: `unrecognized stopReason: ${lastTurn.stopReason}` };
  }
}
