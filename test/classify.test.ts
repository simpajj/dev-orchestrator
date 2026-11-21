import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyWorker, parseWorkerStream } from "../src/lib/workers/classify.ts";
import { assistantTextFromStream } from "../src/lib/workers/store.ts";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const successStream = readFileSync(join(fixtures, "success.jsonl"), "utf8");
const failStream = readFileSync(join(fixtures, "fail.jsonl"), "utf8");

// --- real captured streams -------------------------------------------------

test("successful completion (real captured stream)", () => {
  const { events, partialLastLine } = parseWorkerStream(successStream);
  assert.equal(partialLastLine, false);
  const outcome = classifyWorker(events, 0);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.toolErrorCount, 0);
});

test("terminal agent error: exit 0 + settled{aborted:false} still classifies failed (real stream)", () => {
  const { events } = parseWorkerStream(failStream);
  const outcome = classifyWorker(events, 0);
  assert.equal(outcome.status, "failed");
  assert.ok(outcome.reason?.includes("not a valid model ID"));
});

test("assistant text extraction (real stream)", () => {
  const text = assistantTextFromStream(successStream);
  assert.match(text, /OK/);
});

// --- synthetic cases -------------------------------------------------------

function synthetic(lines: string[]): string {
  return lines.join("\n") + "\n";
}

const START = '{"type":"session","version":3,"id":"s1","cwd":"/x"}';
const SETTLED_OK = '{"type":"agent_settled","aborted":false}';

test("explicit agent abort → interrupted", () => {
  const stream = synthetic([
    START,
    '{"type":"agent_start"}',
    '{"type":"turn_start"}',
    '{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"aborted"}}',
    '{"type":"agent_end","messages":[],"willRetry":false}',
    '{"type":"agent_settled","aborted":true}',
  ]);
  const { events } = parseWorkerStream(stream);
  const outcome = classifyWorker(events, 130);
  assert.equal(outcome.status, "interrupted");
});

test("abort signal via settled alone → interrupted (even if stopReason looked normal)", () => {
  const stream = synthetic([
    START,
    '{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"stop"}}',
    '{"type":"agent_settled","aborted":true}',
  ]);
  const { events } = parseWorkerStream(stream);
  const outcome = classifyWorker(events, 130);
  assert.equal(outcome.status, "interrupted");
});

test("tool error followed by successful completion → completed, toolErrorCount 1", () => {
  const stream = synthetic([
    START,
    '{"type":"agent_start"}',
    '{"type":"tool_execution_start","toolCallId":"c1","toolName":"bash","args":{}}',
    '{"type":"tool_execution_end","toolCallId":"c1","toolName":"bash","result":{},"isError":true}',
    '{"type":"tool_execution_end","toolCallId":"c2","toolName":"edit","result":{},"isError":false}',
    '{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"stop"}}',
    '{"type":"agent_settled","aborted":false}',
  ]);
  const { events } = parseWorkerStream(stream);
  const outcome = classifyWorker(events, 0);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.toolErrorCount, 1);
});

test("unexpected termination (no turn_end/settled) → unknown", () => {
  const stream = synthetic([
    START,
    '{"type":"agent_start"}',
    '{"type":"tool_execution_start","toolCallId":"c1","toolName":"bash","args":{}}',
  ]);
  const { events } = parseWorkerStream(stream);
  const outcome = classifyWorker(events, 137);
  assert.equal(outcome.status, "unknown");
  assert.equal(outcome.exitCode, 137);
});

test("malformed final event (settled corrupted) → unknown + malformedLines", () => {
  const stream = synthetic([
    START,
    '{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"stop"}}',
    '{"type":"agent_settled","aborts":false', // corrupted JSON
  ]);
  const { events } = parseWorkerStream(stream);
  const outcome = classifyWorker(events, 0);
  assert.equal(outcome.status, "unknown");
  assert.equal(outcome.malformedLines, 1);
  assert.match(outcome.reason ?? "", /agent_settled|terminal/);
});

test("partial final line tolerated, does not crash or classify", () => {
  const text = synthetic([
    START,
    '{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"stop"}}',
    SETTLED_OK,
  ]) + '{"type":"agent_'; // partial write, no LF
  const { events, partialLastLine } = parseWorkerStream(text);
  assert.equal(partialLastLine, true);
  const outcome = classifyWorker(events, 0);
  assert.equal(outcome.status, "completed"); // settled survived; partial line dropped
  assert.equal(outcome.malformedLines, 0);
});

test("partial final line that was the only settled evidence → unknown", () => {
  const text = synthetic([
    START,
    '{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"stop"}}',
  ]) + '{"type":"agent_settled","aborted":false'; // partial, dropped
  const { events } = parseWorkerStream(text);
  const outcome = classifyWorker(events, 0);
  assert.equal(outcome.status, "unknown");
  assert.match(outcome.reason ?? "", /agent_settled/);
});

test("unknown future event type skipped and counted", () => {
  const stream = synthetic([
    START,
    '{"type":"quantum_sync","payload":{"qubits":3}}',
    '{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"stop"}}',
    SETTLED_OK,
  ]);
  const { events } = parseWorkerStream(stream);
  const outcome = classifyWorker(events, 0);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.unknownEvents, 1);
});

test("exit code inconsistent with completed events → unknown", () => {
  const { events } = parseWorkerStream(successStream);
  const outcome = classifyWorker(events, 1);
  assert.equal(outcome.status, "unknown");
  assert.match(outcome.reason ?? "", /exit code/);
});

test("empty / missing stream → unknown, not completed", () => {
  const { events } = parseWorkerStream("");
  const outcome = classifyWorker(events, null);
  assert.equal(outcome.status, "unknown");
  assert.match(outcome.reason ?? "", /no events/);
});

test("length truncation → failed with reason", () => {
  const stream = synthetic([
    START,
    '{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"length"}}',
    SETTLED_OK,
  ]);
  const { events } = parseWorkerStream(stream);
  const outcome = classifyWorker(events, 0);
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason ?? "", /truncated/);
});

test("abnormal terminal stopReason (toolUse at end) → unknown", () => {
  const stream = synthetic([
    START,
    '{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"toolUse"}}',
    SETTLED_OK,
  ]);
  const { events } = parseWorkerStream(stream);
  const outcome = classifyWorker(events, 0);
  assert.equal(outcome.status, "unknown");
  assert.match(outcome.reason ?? "", /toolUse/);
});

test("malformed non-final lines counted, outcome unaffected", () => {
  const stream = synthetic([
    START,
    'not json at all',
    '{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"stop"}}',
    SETTLED_OK,
  ]);
  const { events } = parseWorkerStream(stream);
  const outcome = classifyWorker(events, 0);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.malformedLines, 1);
});
