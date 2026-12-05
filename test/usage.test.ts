import { test } from "node:test";
import { strict as assert } from "node:assert";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import {
  addUsage,
  emptyUsage,
  formatCost,
  formatTokens,
  formatUsage,
  hasUsageEvidence,
  readUsageSummary,
  summarizeUsage,
} from "../src/lib/workers/usage.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

test("summarizeUsage: sums assistant message_end usage, counts turns, ignores echoes", () => {
  const text = [
    JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/x" }),
    // user message_end exists in real streams — must not contribute
    JSON.stringify({ type: "message_end", message: { role: "user", content: "do it", usage: { input: 999, cost: { total: 5 } } } }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "openrouter",
        model: "z-ai/glm-5.3-flash",
        usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 3, reasoning: 7, totalTokens: 135, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } },
      },
    }),
    // turn_end echoes the same usage — must not double-count
    JSON.stringify({
      type: "turn_end",
      message: { role: "assistant", usage: { input: 100, output: 20, totalTokens: 135, cost: { total: 0.03 } } },
      toolResults: [],
    }),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n") + "\n";
  const u = summarizeUsage(text);
  assert.equal(u.costUsd, 0.03);
  assert.equal(u.inputTokens, 100);
  assert.equal(u.outputTokens, 20);
  assert.equal(u.cacheReadTokens, 5);
  assert.equal(u.cacheWriteTokens, 3);
  assert.equal(u.reasoningTokens, 7);
  assert.equal(u.totalTokens, 135);
  assert.equal(u.turns, 1);
  assert.deepEqual(u.providers, ["openrouter"]);
  assert.deepEqual(u.models, ["z-ai/glm-5.3-flash"]);
});

test("summarizeUsage: missing cost.total falls back to component sum; missing usage skipped", () => {
  const text = [
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", model: "m1", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { input: 0.002, output: 0.003 } } },
    }),
    // second message without usage at all
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [] } }),
  ].join("\n") + "\n";
  const u = summarizeUsage(text);
  assert.equal(u.costUsd, 0.005);
  assert.equal(u.totalTokens, 15);
  assert.equal(u.turns, 0); // no turn_end in stream
  assert.deepEqual(u.models, ["m1"]);
});

test("summarizeUsage: malformed lines and non-JSON garbage are tolerated", () => {
  const u = summarizeUsage('{"type":"message_end","message":{"role":"assistant"\nnot json at all\n\n');
  assert.equal(u.costUsd, 0);
  assert.equal(u.turns, 0);
});

test("summarizeUsage: captures the real fixture stream end-to-end", () => {
  const u = summarizeUsage(readFileSync(join(FIXTURES, "success.jsonl"), "utf8"));
  // Fixture: one turn, one assistant message_end, provider-reported total.
  assert.equal(u.turns, 1);
  assert.equal(u.costUsd, 0.000205062);
  assert.equal(u.inputTokens, 1889);
  assert.equal(u.outputTokens, 3);
  assert.equal(u.totalTokens, 1892);
  assert.deepEqual(u.providers, ["openrouter"]);
  assert.deepEqual(u.models, ["z-ai/glm-5.3-flash"]);
});

test("addUsage: merges totals and unions model/provider lists", () => {
  const a = { ...emptyUsage(), costUsd: 0.1, turns: 2, totalTokens: 100, models: ["m1"], providers: ["openrouter"] };
  const b = { ...emptyUsage(), costUsd: 0.2, turns: 3, totalTokens: 50, models: ["m1", "m2"], providers: ["github-copilot"] };
  const sum = addUsage(a, b);
  // Float addition (0.1 + 0.2); display formatting rounds, so assert loosely.
  assert.ok(Math.abs(sum.costUsd - 0.3) < 1e-9);
  assert.equal(sum.turns, 5);
  assert.equal(sum.totalTokens, 150);
  assert.deepEqual(sum.models, ["m1", "m2"]);
  assert.deepEqual(sum.providers, ["github-copilot", "openrouter"]);
  // inputs untouched
  assert.equal(a.turns, 2);
  assert.equal(b.turns, 3);
});

test("readUsageSummary: null for missing files, summary for real ones", () => {
  assert.equal(readUsageSummary(undefined), null);
  assert.equal(readUsageSummary(join(FIXTURES, "no-such-file.jsonl")), null);
  const u = readUsageSummary(join(FIXTURES, "success.jsonl"));
  assert.ok(u);
  assert.equal(u!.turns, 1);
});

test("formatting: costs, tokens, and the compact usage line", () => {
  assert.equal(formatCost(0.000205062), "$0.0002");
  assert.equal(formatCost(0.4321), "$0.4321");
  assert.equal(formatCost(2.104), "$2.10");
  assert.equal(formatCost(0), "$0.00");
  assert.equal(formatTokens(940), "940");
  assert.equal(formatTokens(51_300), "51.3k");
  assert.equal(formatTokens(1_240_000), "1.2m");
  const u = { ...emptyUsage(), costUsd: 0.4321, turns: 14, totalTokens: 51_300 };
  assert.equal(formatUsage(u), "$0.4321 · 14 turns · 51.3k tok");
});

test("no-usage-evidence streams render honestly — turns without a fake $0.00", () => {
  // Old-format captures and interactive lifecycle logs: turns, no usage.
  const legacy = summarizeUsage(
    [
      JSON.stringify({ type: "session", version: 3, id: "s", cwd: "/x" }),
      JSON.stringify({ type: "turn_end", message: { stopReason: "toolUse" } }),
      JSON.stringify({ type: "turn_end", message: { stopReason: "stop" } }),
    ].join("\n") + "\n",
  );
  assert.equal(legacy.turns, 2);
  assert.equal(legacy.totalTokens, 0);
  assert.equal(hasUsageEvidence(legacy), false);
  assert.equal(formatUsage(legacy), "2 turns · no usage data (older capture)");
  // A run with tokens but zero reported cost is real evidence, not absence.
  const free = { ...emptyUsage(), turns: 1, totalTokens: 100 };
  assert.equal(hasUsageEvidence(free), true);
});
