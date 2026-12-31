import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  tailJsonl,
  freshTailState,
  parseMonitorLines,
  writeExecutionSummary,
  readExecutionSummary,
  describeExecution,
  extractPrUrls,
} from "../src/lib/execution.ts";
import { streamEventFromRecord, streamEventsFromLines } from "../src/lib/monitor/stream.ts";
import { buildCheckpoint, writeCheckpoint, readCheckpoint, inferPhase } from "../src/lib/monitor/handoff.ts";
import { resolveExecution } from "../src/lib/config.ts";
import type { ExecutionSummary } from "../src/lib/execution.ts";

// --- tail ---------------------------------------------------------------------

test("tailJsonl: incremental reads with partial-line carry", () => {
  const dir = mkdtempSync(join(tmpdir(), "tail-"));
  const path = join(dir, "stream.jsonl");
  writeFileSync(path, '{"a":1}\n{"a":2}\n{"a');
  let state = freshTailState();
  let r = tailJsonl(path, state);
  assert.deepEqual(r.lines, ['{"a":1}', '{"a":2}']);
  assert.equal(r.state.pending, '{"a');
  writeFileSync(path, '{"a":1}\n{"a":2}\n{"a":3}\n');
  r = tailJsonl(path, r.state);
  assert.deepEqual(r.lines, ['{"a":3}']);
  assert.equal(r.state.pending, "");
  assert.deepEqual(tailJsonl(path, r.state).lines, []);
});

test("tailJsonl: missing file is not readable; shrunken file restarts from zero", () => {
  const dir = mkdtempSync(join(tmpdir(), "tail-"));
  const path = join(dir, "x.jsonl");
  assert.equal(tailJsonl(path, freshTailState()).readable, false);
  writeFileSync(path, "line1\nline2\n");
  let state = tailJsonl(path, freshTailState()).state;
  writeFileSync(path, "reset\n");
  const r = tailJsonl(path, state);
  assert.deepEqual(r.lines, ["reset"]);
});

// --- monitor log ----------------------------------------------------------------

test("parseMonitorLines: tolerant of malformed lines", () => {
  const entries = parseMonitorLines(['{"ts":"t","type":"command-timeout"}', "not json", "", '{"type":"loop-recover"}']);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.type, "command-timeout");
  assert.equal(entries[1]!.type, "loop-recover");
});

// --- stream parsing -------------------------------------------------------------

test("streamEventFromRecord maps the consumed subset and ignores the rest", () => {
  assert.equal(streamEventFromRecord({ type: "agent_start" }), null);
  const start = streamEventFromRecord({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "npm test" } });
  assert.deepEqual(start, { type: "tool_start", toolCallId: "c1", toolName: "bash", args: { command: "npm test" } });
  const end = streamEventFromRecord({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: true, durationMs: 12 });
  assert.equal((end as { isError: boolean }).isError, true);
  const msg = streamEventFromRecord({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "hello" }], model: "m", provider: "p", usage: { totalTokens: 5, cost: { total: 0.1 } } },
  });
  assert.deepEqual(msg, {
    type: "message_end",
    role: "assistant",
    text: "hello",
    model: "m",
    provider: "p",
    usage: { totalTokens: 5, costTotal: 0.1 },
  });
});

test("streamEventsFromLines skips malformed lines without throwing", () => {
  const events = streamEventsFromLines(['{"type":"turn_start"}', "garbage", "", '{"type":"turn_end"}']);
  assert.equal(events.length, 2);
});

// --- execution summary ------------------------------------------------------------

const summary = (over: Partial<ExecutionSummary> = {}): ExecutionSummary => ({
  taskId: "fix-login",
  runDir: "/runs/1",
  startedAt: "2025-01-01T00:00:00Z",
  turns: 34,
  toolCalls: 51,
  toolErrors: 3,
  commandsExecuted: 20,
  commandTimeouts: 1,
  recoveries: 1,
  modelEscalations: 0,
  languageAnomalies: 1,
  loopDetections: 2,
  conventionDeviations: 3,
  interventionRequired: false,
  prUrls: [],
  finalStatus: "completed",
  ...over,
});

test("execution summary: atomic write + read round-trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "exec-"));
  writeExecutionSummary(dir, summary());
  const read = readExecutionSummary(dir);
  assert.equal(read?.taskId, "fix-login");
  assert.equal(read?.commandTimeouts, 1);
  // No temp files left behind by the atomic write.
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith(".")), []);
});

test("readExecutionSummary: missing or corrupt file → null, never throws", () => {
  const dir = mkdtempSync(join(tmpdir(), "exec-"));
  assert.equal(readExecutionSummary(dir), null);
  writeFileSync(join(dir, "execution.json"), "{not json");
  assert.equal(readExecutionSummary(dir), null);
});

test("describeExecution: concise, includes the salient counts", () => {
  const line = describeExecution(summary({ interventionRequired: true, usage: { totalTokens: 100, estimatedCostUsd: 1.234 } }));
  assert.match(line, /34 turns/);
  assert.match(line, /51 tool calls/);
  assert.match(line, /1 command timeout/);
  assert.match(line, /1 recovery/);
  assert.match(line, /language anomal/);
  assert.match(line, /INTERVENTION REQUIRED/);
  assert.match(line, /\$1\.23/);
});

test("extractPrUrls: dedupes GitHub pull URLs", () => {
  const urls = extractPrUrls("see https://github.com/acme/core/pull/12 and https://github.com/acme/core/pull/12 plus noise");
  assert.deepEqual(urls, ["https://github.com/acme/core/pull/12"]);
});

// --- checkpoint ------------------------------------------------------------------

test("checkpoint: build, atomic write, read round-trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "ckpt-"));
  const cp = buildCheckpoint({
    taskId: "fix-login",
    issue: "ACME-9",
    prompt: "Fix the thing",
    snapshot: {
      turns: 9,
      toolCalls: 12,
      toolErrors: 4,
      filesModified: ["/w/src/a.ts"],
      commands: [
        { command: "npm test", isError: true, seq: 0 },
        { command: "npx jest", isError: false, seq: 1 },
      ],
      languageAnomalies: 0,
      conventionDeviations: 1,
      provider: "openrouter",
      model: "z-ai/glm-5.3-flash",
      totalTokens: 100,
      estimatedCostUsd: 0.01,
    },
    git: { status: " M src/a.ts\n", diffStat: " src/a.ts | 2 +-\n", hasUncommittedChanges: true },
    branch: "fader/fix-login",
    base: "main",
    worktree: "/w",
    attempt: 1,
    reason: "loop",
  });
  assert.equal(cp.phase, "verifying");
  writeCheckpoint(dir, cp);
  const read = readCheckpoint(dir);
  assert.equal(read?.taskId, "fix-login");
  assert.equal(read?.evidence.toolErrors, 4);
  assert.equal(read?.git.hasUncommittedChanges, true);
  // Temp file cleaned up by the atomic write.
  mkdirSync(join(dir, "sub"), { recursive: true });
  assert.equal(readCheckpoint(join(dir, "sub")), null);
});

test("inferPhase: evidence-based, informational", () => {
  const base = {
    turns: 1,
    toolCalls: 1,
    toolErrors: 0,
    filesModified: [],
    commands: [],
    languageAnomalies: 0,
    conventionDeviations: 0,
    provider: undefined,
    model: undefined,
    totalTokens: 0,
    estimatedCostUsd: 0,
  };
  assert.equal(inferPhase({ ...base, commands: [{ command: "rg TODO", isError: false, seq: 0 }] }), "investigating");
  assert.equal(inferPhase({ ...base, filesModified: ["/w/a.ts"] }), "implementing");
  assert.equal(inferPhase({ ...base, filesModified: ["/w/a.ts"], commands: [{ command: "npm test", isError: false, seq: 0 }] }), "verifying");
});

// --- config ----------------------------------------------------------------------

test("resolveExecution: defaults + overrides merge", () => {
  const resolved = resolveExecution({
    monitoring: { thresholds: { identicalToolCallWarn: 2 } },
    recovery: { fallbackModel: "anthropic/claude-sonnet-4-5" },
    process: { commandTimeoutSeconds: 120 },
    limits: { maxDurationMinutes: 30 },
    language: { expectedLanguage: "en" },
  });
  assert.equal(resolved.monitoring.thresholds.identicalToolCallWarn, 2);
  assert.equal(resolved.monitoring.thresholds.noProgressWarn, 5); // default preserved
  assert.equal(resolved.recovery.maxAttempts, 1);
  assert.equal(resolved.recovery.fallbackModel, "anthropic/claude-sonnet-4-5");
  assert.equal(resolved.process.commandTimeoutSeconds, 120);
  assert.equal(resolved.process.terminationGraceSeconds, 5);
  assert.equal(resolved.limits.maxEstimatedCostUsd, null);
  // Fully absent block → pure defaults, monitoring enabled.
  const defaults = resolveExecution(undefined);
  assert.equal(defaults.monitoring.enabled, true);
  assert.equal(defaults.recovery.enabled, true);
});
