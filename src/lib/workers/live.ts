import { readFileSync, statSync } from "node:fs";

/**
 * Live worker signals from the captured event stream, for workers that are
 * STILL RUNNING. Complements classify.ts (which only speaks about finished
 * runs) with the two things a human watching a long worker needs to know:
 *
 * - STALL: the events file has not been written for a while. `tee` appends
 *   every Pi event line, so file mtime is a faithful last-activity signal.
 *   A silent worker is not always stuck (a long tool run or a slow model
 *   call produces no events) — the flag says "look", not "kill".
 * - RUNAWAY: the run accumulated many tool errors. tool_execution_end
 *   events carry no timestamp, so there is no per-window attribution; a
 *   cumulative threshold on a live run is the honest, evidence-based
 *   version of "this worker is flailing".
 */

/** No writes to events.jsonl for this long on a running worker → stalled. */
export const STALL_AFTER_MS = 10 * 60_000;

/** Cumulative tool errors on a live run before it is flagged as runaway. */
export const RUNAWAY_MIN_TOOL_ERRORS = 8;

export interface LiveSignals {
  /** ms since the events file was last written; null when unknowable. */
  silentMs: number | null;
  toolErrorCount: number;
  stalled: boolean;
  runaway: boolean;
}

/**
 * Read live signals from a worker run's events.jsonl. Returns null when
 * there is no readable file (no run yet, cleaned up) — "no evidence" is
 * distinct from "healthy", per the project's classification rules.
 */
export function liveSignals(eventsPath: string | undefined, now: number = Date.now()): LiveSignals | null {
  if (!eventsPath) return null;
  let silentMs: number | null;
  try {
    silentMs = Math.max(0, now - statSync(eventsPath).mtimeMs);
  } catch {
    return null;
  }
  let toolErrorCount = 0;
  try {
    const text = readFileSync(eventsPath, "utf8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const raw = JSON.parse(trimmed) as { type?: unknown; isError?: unknown };
        if (raw.type === "tool_execution_end" && raw.isError === true) toolErrorCount++;
      } catch {
        // malformed line — not a signal, skip
      }
    }
  } catch {
    // file vanished between stat and read — mtime evidence is still valid
  }
  return {
    silentMs,
    toolErrorCount,
    stalled: silentMs >= STALL_AFTER_MS,
    runaway: toolErrorCount >= RUNAWAY_MIN_TOOL_ERRORS,
  };
}

/** One-line human rendering for status/wait output. */
export function describeSignals(s: LiveSignals): string {
  const parts: string[] = [];
  if (s.silentMs !== null) parts.push(`last event ${Math.max(1, Math.round(s.silentMs / 60_000))}m ago`);
  parts.push(`${s.toolErrorCount} tool error${s.toolErrorCount === 1 ? "" : "s"}`);
  const flags: string[] = [];
  if (s.stalled) flags.push(`STALLED (no writes ≥ ${Math.round(STALL_AFTER_MS / 60_000)}m)`);
  if (s.runaway) flags.push(`RUNAWAY (≥ ${RUNAWAY_MIN_TOOL_ERRORS} tool errors)`);
  return parts.join(", ") + (flags.length > 0 ? ` — ⚠ ${flags.join(", ")}` : "");
}
