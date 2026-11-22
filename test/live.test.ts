import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RUNAWAY_MIN_TOOL_ERRORS,
  STALL_AFTER_MS,
  describeSignals,
  liveSignals,
} from "../src/lib/workers/live.ts";

function stream(...toolErrorCounts: boolean[]): string {
  const lines = [JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/x" })];
  for (const isError of toolErrorCounts) {
    lines.push(JSON.stringify({ type: "tool_execution_end", toolCallId: "c", toolName: "bash", isError }));
  }
  return lines.join("\n") + "\n";
}

test("liveSignals: fresh file, few errors → healthy (no flags)", () => {
  const dir = mkdtempSync(join(tmpdir(), "live-"));
  const p = join(dir, "events.jsonl");
  writeFileSync(p, stream(false, true));
  const now = Date.now();
  const s = liveSignals(p, now)!;
  assert.equal(s.stalled, false);
  assert.equal(s.runaway, false);
  assert.ok(s.silentMs !== null && s.silentMs < STALL_AFTER_MS);
  assert.equal(s.toolErrorCount, 1);
  rmSync(dir, { recursive: true, force: true });
});

test("liveSignals: old mtime → stalled (mtime is the last-activity evidence)", () => {
  const dir = mkdtempSync(join(tmpdir(), "live-"));
  const p = join(dir, "events.jsonl");
  writeFileSync(p, stream());
  const stale = new Date(Date.now() - STALL_AFTER_MS - 60_000);
  utimesSync(p, stale, stale);
  const s = liveSignals(p, Date.now())!;
  assert.equal(s.stalled, true);
  assert.equal(s.runaway, false);
  assert.ok((s.silentMs ?? 0) >= STALL_AFTER_MS);
  rmSync(dir, { recursive: true, force: true });
});

test("liveSignals: many tool errors on a live run → runaway", () => {
  const dir = mkdtempSync(join(tmpdir(), "live-"));
  const p = join(dir, "events.jsonl");
  writeFileSync(p, stream(...Array.from({ length: RUNAWAY_MIN_TOOL_ERRORS }, () => true)));
  const s = liveSignals(p, Date.now())!;
  assert.equal(s.runaway, true);
  assert.equal(s.stalled, false);
  assert.equal(s.toolErrorCount, RUNAWAY_MIN_TOOL_ERRORS);
  rmSync(dir, { recursive: true, force: true });
});

test("liveSignals: missing file → null (no evidence is distinct from healthy)", () => {
  assert.equal(liveSignals(undefined), null);
  assert.equal(liveSignals(join(tmpdir(), "live-missing-dir", "events.jsonl")), null);
});

test("describeSignals: renders ages, counts, and flags", () => {
  const quiet = describeSignals({ silentMs: 12 * 60_000, toolErrorCount: 0, stalled: true, runaway: false });
  assert.match(quiet, /last event 12m ago/);
  assert.match(quiet, /STALLED/);
  assert.doesNotMatch(quiet, /RUNAWAY/);

  const flailing = describeSignals({ silentMs: 30_000, toolErrorCount: 9, stalled: false, runaway: true });
  assert.match(flailing, /9 tool errors/);
  assert.match(flailing, /RUNAWAY/);
  assert.doesNotMatch(flailing, /STALLED/);

  const healthy = describeSignals({ silentMs: 60_000, toolErrorCount: 1, stalled: false, runaway: false });
  assert.match(healthy, /last event 1m ago, 1 tool error/);
  assert.doesNotMatch(healthy, /⚠/);
});
