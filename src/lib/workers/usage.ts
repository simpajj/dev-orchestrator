import { readFileSync } from "node:fs";

/**
 * Token/cost aggregation from captured Pi event streams (events.jsonl).
 *
 * Pi's JSON stream records per-message usage on `message_end` events for
 * ASSISTANT messages (input/output/cache/reasoning token counts plus a
 * provider-reported cost breakdown). The same usage object is echoed on
 * `turn_end` and `agent_end` — summing those would double-count, so only
 * `message_end` rows feed the totals. This mirrors the project's evidence
 * model: costs come from the captured stream, never from guesses.
 *
 * Coverage note: headless runs (dev spawn, review workers) capture full
 * streams; interactive `dev start` sessions only record the exit code, so
 * their usage is invisible here (documented limitation).
 */

export interface UsageSummary {
  /** Total cost in USD (provider-reported when present, else derived). */
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  /** Number of agent turns (turn_end events). */
  turns: number;
  /** Distinct providers/models seen on assistant messages (sorted). */
  providers: string[];
  models: string[];
}

export function emptyUsage(): UsageSummary {
  return {
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    turns: 0,
    providers: [],
    models: [],
  };
}

/** Merge b into a (new object; inputs untouched). Lists are unioned. */
export function addUsage(a: UsageSummary, b: UsageSummary): UsageSummary {
  return {
    costUsd: a.costUsd + b.costUsd,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    turns: a.turns + b.turns,
    providers: [...new Set([...a.providers, ...b.providers])].sort(),
    models: [...new Set([...a.models, ...b.models])].sort(),
  };
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function pushUnique(list: string[], value: unknown): void {
  if (typeof value === "string" && value && !list.includes(value)) list.push(value);
}

/**
 * Parse a raw events.jsonl capture into a usage summary. Tolerant by
 * design: malformed lines, unknown event types, and missing usage fields
 * are skipped — the totals simply reflect what the stream provably recorded.
 */
export function summarizeUsage(text: string): UsageSummary {
  const usage = emptyUsage();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = raw["type"];
    if (type === "turn_end") {
      usage.turns++;
      continue;
    }
    if (type !== "message_end") continue;
    // Only assistant messages carry the authoritative per-message usage;
    // user message_end rows exist and must not contribute.
    const message = raw["message"] as { role?: unknown; usage?: unknown; provider?: unknown; model?: unknown } | undefined;
    if (!message || message.role !== "assistant") continue;
    pushUnique(usage.providers, message.provider);
    pushUnique(usage.models, message.model);
    const u = message.usage as
      | {
          input?: unknown;
          output?: unknown;
          cacheRead?: unknown;
          cacheWrite?: unknown;
          reasoning?: unknown;
          totalTokens?: unknown;
          cost?: { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; total?: unknown };
        }
      | undefined;
    if (!u) continue;
    usage.inputTokens += num(u.input);
    usage.outputTokens += num(u.output);
    usage.cacheReadTokens += num(u.cacheRead);
    usage.cacheWriteTokens += num(u.cacheWrite);
    usage.reasoningTokens += num(u.reasoning);
    usage.totalTokens += num(u.totalTokens) || num(u.input) + num(u.output) + num(u.cacheRead) + num(u.cacheWrite);
    const cost = u.cost;
    if (cost) {
      const total = num(cost.total);
      usage.costUsd += total > 0 ? total : num(cost.input) + num(cost.output) + num(cost.cacheRead) + num(cost.cacheWrite);
    }
  }
  return usage;
}

/**
 * Read and summarize a worker run's events.jsonl. Returns null when the
 * path is missing/unreadable (no run, cleaned up, or never captured) —
 * callers treat that as "no usage evidence", never as zero.
 */
export function readUsageSummary(eventsPath: string | undefined): UsageSummary | null {
  if (!eventsPath) return null;
  try {
    return summarizeUsage(readFileSync(eventsPath, "utf8"));
  } catch {
    return null;
  }
}

/** $0.4321 below a dollar, $2.10 above — always prefixed. */
export function formatCost(usd: number): string {
  return usd > 0 && usd < 1 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/**
 * Streams captured by older pi versions (and interactive lifecycle logs)
 * record turns but no per-message usage. Zero tokens with turns present
 * means "no cost evidence", never "free" — displays must not fake a zero.
 */
export function hasUsageEvidence(u: UsageSummary): boolean {
  return u.totalTokens > 0;
}

/** 940 → "940", 51_300 → "51.3k", 1_240_000 → "1.2m". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** "$0.4321 · 14 turns · 51.3k tok" — the compact per-task line. */
export function formatUsage(u: UsageSummary): string {
  if (!hasUsageEvidence(u)) {
    return `${u.turns} turn${u.turns === 1 ? "" : "s"} · no usage data (older capture)`;
  }
  const parts = [formatCost(u.costUsd), `${u.turns} turn${u.turns === 1 ? "" : "s"}`, `${formatTokens(u.totalTokens)} tok`];
  return parts.join(" · ");
}
