import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  ensureTrustedRunDir,
  eventsPathForRun,
  isTrustedRun,
  safeReadFile,
  trustedUsagePath,
} from "../trusted.ts";

/**
 * Token/cost aggregation from captured Pi event streams (events.jsonl).
 *
 * Pi's JSON stream records per-message usage on `message_end` events for
 * assistant messages (input/output/cache/reasoning token counts plus a
 * provider-reported cost breakdown). The same usage object is echoed on
 * `turn_end` and `agent_end` — summing those would double-count, so only
 * `message_end` rows feed the totals. This mirrors the project's evidence
 * model: costs come from the captured stream, never from guesses.
 *
 * Coverage note: headless runs (fader spawn, review workers) capture full
 * streams; interactive `fader start` sessions only record the exit code, so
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
 * Parse a raw events.jsonl capture into a usage summary. Malformed lines,
 * unknown event types, and missing usage fields are skipped; the totals
 * reflect only what the stream recorded.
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
  const text = safeReadFile(eventsPath);
  return text === null ? null : summarizeUsage(text);
}

// --- research sub-agent usage ----------------------------------------------------

/** Per-run file written by the worker extension for subagent_research calls. */
export const SUBAGENT_USAGE_FILE = "subagent-usage.jsonl";

export interface SubagentUsageRecord {
  ts: string;
  id: string;
  model?: string;
  status: "completed" | "timeout" | "aborted" | "failed";
  durationMs?: number;
  usage: UsageSummary;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((v): v is string => typeof v === "string" && v.length > 0))].sort()
    : [];
}

function usageFromUnknown(raw: unknown): UsageSummary | null {
  if (typeof raw !== "object" || raw === null) return null;
  const u = raw as Partial<UsageSummary>;
  return {
    costUsd: num(u.costUsd),
    inputTokens: num(u.inputTokens),
    outputTokens: num(u.outputTokens),
    cacheReadTokens: num(u.cacheReadTokens),
    cacheWriteTokens: num(u.cacheWriteTokens),
    reasoningTokens: num(u.reasoningTokens),
    totalTokens: num(u.totalTokens),
    turns: num(u.turns),
    providers: stringList(u.providers),
    models: stringList(u.models),
  };
}

/** Append one sub-agent usage record to the trusted parent-run capture. */
export function appendSubagentUsage(runDir: string, record: SubagentUsageRecord): void {
  ensureTrustedRunDir(runDir);
  appendFileSync(trustedUsagePath(runDir), JSON.stringify(record) + "\n", { mode: 0o600 });
}

/** Read the parent run's sub-agent usage records (missing/corrupt → []). */
export function readSubagentUsageRecords(runDir: string): SubagentUsageRecord[] {
  // Trusted first. Only legacy runs may fall back to the worker-writable file.
  const trustedText = safeReadFile(trustedUsagePath(runDir));
  const text =
    trustedText ?? (isTrustedRun(runDir) ? null : safeReadFile(join(runDir, SUBAGENT_USAGE_FILE)));
  if (text === null) return [];
  const records: SubagentUsageRecord[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const raw = JSON.parse(trimmed) as Record<string, unknown>;
      const usage = usageFromUnknown(raw["usage"]);
      if (!usage || typeof raw["id"] !== "string") continue;
      const status = raw["status"];
      records.push({
        ts: typeof raw["ts"] === "string" ? raw["ts"] : "",
        id: raw["id"],
        ...(typeof raw["model"] === "string" ? { model: raw["model"] } : {}),
        status:
          status === "completed" || status === "timeout" || status === "aborted" || status === "failed"
            ? status
            : "failed",
        ...(typeof raw["durationMs"] === "number" && Number.isFinite(raw["durationMs"])
          ? { durationMs: raw["durationMs"] }
          : {}),
        usage,
      });
    } catch {
      // tolerant: one corrupt record must not hide the rest
    }
  }
  return records;
}

/** Number of sub-agent calls already attributed to this run (call cap). */
export function countSubagentUsageRecords(runDir: string): number {
  return readSubagentUsageRecords(runDir).length;
}

/** Aggregate sub-agent usage for one run; null when no records exist. */
export function readSubagentUsage(runDir: string): UsageSummary | null {
  const records = readSubagentUsageRecords(runDir);
  if (records.length === 0) return null;
  let total = emptyUsage();
  for (const record of records) total = addUsage(total, record.usage);
  return total;
}

/**
 * A run's complete usage: the parent event stream plus attributed sub-agent
 * research. Null only when neither source captured anything.
 */
export function readRunUsage(runDir: string): UsageSummary | null {
  const parent = readUsageSummary(eventsPathForRun(runDir));
  const subagents = readSubagentUsage(runDir);
  if (!parent && !subagents) return null;
  return addUsage(parent ?? emptyUsage(), subagents ?? emptyUsage());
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
