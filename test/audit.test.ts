import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendMergeAudit,
  readMergeAudit,
  verifyMergeAudit,
} from "../src/lib/audit.ts";

test("audit: append, read, and verify a single entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-audit-"));
  process.env.FADER_STATE_ROOT = dir;
  try {
    const entry = appendMergeAudit({
      ts: new Date().toISOString(),
      taskId: "task-1",
      repoRoot: "/tmp/repo",
      branch: "fader/task-1",
      target: "main",
      commits: ["abc123"],
      approvedBy: "user",
    });
    assert.equal(entry.taskId, "task-1");
    assert.ok(entry.signature.length > 0);

    const entries = readMergeAudit();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.taskId, "task-1");

    const verify = verifyMergeAudit();
    assert.equal(verify.valid, true);
    assert.equal(verify.count, 1);
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: hash chain links consecutive entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-audit-"));
  process.env.FADER_STATE_ROOT = dir;
  try {
    const first = appendMergeAudit({
      ts: new Date().toISOString(),
      taskId: "task-1",
      repoRoot: "/tmp/repo",
      branch: "fader/task-1",
      target: "main",
      commits: ["abc123"],
      approvedBy: "user",
    });
    const second = appendMergeAudit({
      ts: new Date().toISOString(),
      taskId: "task-2",
      repoRoot: "/tmp/repo",
      branch: "fader/task-2",
      target: "main",
      commits: ["def456"],
      approvedBy: "yes-flag",
    });
    assert.notEqual(first.previousHash, second.previousHash);
    assert.ok(second.previousHash.length > 0);

    const verify = verifyMergeAudit();
    assert.equal(verify.valid, true);
    assert.equal(verify.count, 2);
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: tampering is detected", () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-audit-"));
  process.env.FADER_STATE_ROOT = dir;
  try {
    appendMergeAudit({
      ts: new Date().toISOString(),
      taskId: "task-1",
      repoRoot: "/tmp/repo",
      branch: "fader/task-1",
      target: "main",
      commits: ["abc123"],
      approvedBy: "user",
    });
    // Tamper: change the task id in the log file.
    const logPath = join(dir, "audit", "merges.jsonl");
    const original = readFileSync(logPath, "utf8");
    const tampered = original.replace("task-1", "task-EVIL");
    writeFileSync(logPath, tampered);

    const verify = verifyMergeAudit();
    assert.equal(verify.valid, false);
    assert.equal(verify.firstBadIndex, 0);
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(dir, { recursive: true, force: true });
  }
});
