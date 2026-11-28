/**
 * events.jsonl line → StreamEvent for the monitor engine.
 *
 * The supervisor runs the SAME engine over the captured stream that the
 * worker extension runs in-process. The captured stream is the redacted,
 * complete record (Pi JSON mode, docs/json.md); this parser maps the
 * subset of event shapes the engine consumes and ignores the rest.
 * Tolerant by design: malformed lines yield nothing, never throw.
 */

import type { StreamEvent } from "./types.ts";

interface RawMessage {
  role?: unknown;
  content?: unknown;
  model?: unknown;
  provider?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
  usage?: { totalTokens?: unknown; cost?: { total?: unknown } };
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: string } => typeof b === "object" && b !== null)
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
}

/**
 * Map one parsed JSON record to zero or one StreamEvent. Returns null for
 * records the engine does not consume (session headers carry no decisions;
 * turn boundaries are counted from turn_start/turn_end only).
 */
export function streamEventFromRecord(raw: Record<string, unknown>): StreamEvent | null {
  const type = typeof raw["type"] === "string" ? raw["type"] : "";
  switch (type) {
    case "turn_start":
      return { type: "turn_start" };
    case "turn_end": {
      const msg = raw["message"] as RawMessage | undefined;
      return {
        type: "turn_end",
        stopReason: typeof msg?.stopReason === "string" ? msg.stopReason : undefined,
        errorMessage: typeof msg?.errorMessage === "string" ? msg.errorMessage : undefined,
      };
    }
    case "message_end": {
      const msg = raw["message"] as RawMessage | undefined;
      if (!msg) return null;
      const role = msg.role;
      const normalizedRole =
        role === "assistant" || role === "user" || role === "toolResult" ? role : "other";
      const usage = msg.usage;
      return {
        type: "message_end",
        role: normalizedRole,
        text: textFromContent(msg.content),
        model: typeof msg.model === "string" ? msg.model : undefined,
        provider: typeof msg.provider === "string" ? msg.provider : undefined,
        usage: {
          totalTokens: typeof usage?.totalTokens === "number" ? usage.totalTokens : undefined,
          costTotal: typeof usage?.cost?.total === "number" ? usage.cost.total : undefined,
        },
      };
    }
    case "tool_execution_start": {
      const toolCallId = typeof raw["toolCallId"] === "string" ? raw["toolCallId"] : "";
      const toolName = typeof raw["toolName"] === "string" ? raw["toolName"] : "";
      if (!toolCallId || !toolName) return null;
      return { type: "tool_start", toolCallId, toolName, args: raw["args"] };
    }
    case "tool_execution_end": {
      const toolCallId = typeof raw["toolCallId"] === "string" ? raw["toolCallId"] : "";
      const toolName = typeof raw["toolName"] === "string" ? raw["toolName"] : "";
      if (!toolCallId || !toolName) return null;
      return {
        type: "tool_end",
        toolCallId,
        toolName,
        isError: raw["isError"] === true,
        durationMs: typeof raw["durationMs"] === "number" ? raw["durationMs"] : undefined,
      };
    }
    default:
      return null;
  }
}

/** Parse a batch of raw JSONL lines into stream events. */
export function streamEventsFromLines(lines: string[]): StreamEvent[] {
  const out: StreamEvent[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = streamEventFromRecord(JSON.parse(trimmed) as Record<string, unknown>);
      if (ev) out.push(ev);
    } catch {
      // malformed line — skipped (counted upstream by classify.ts if needed)
    }
  }
  return out;
}
