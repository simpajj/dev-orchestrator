import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureTrustedRunDir,
  eventsPathForRun,
  safeReadFile,
  trustedEventsPath,
  trustedExitCodePath,
  trustedRunDir,
  trustedRunShPath,
  trustedSandboxPrefix,
  writeFileAtomic,
} from "../src/lib/trusted.ts";
import { readExecutionSummary, writeExecutionSummary, type ExecutionSummary } from "../src/lib/execution.ts";
import { readWorkerOutcome } from "../src/lib/workers/store.ts";
import {
  readSubagentRequest,
  readSubagentResponse,
  requestPath,
  responsePath,
  writeSubagentResponse,
} from "../src/lib/subagent.ts";
import { emptyUsage } from "../src/lib/workers/usage.ts";

const COMPLETED = [
  JSON.stringify({ type: "turn_end", message: { role: "assistant", content: [], stopReason: "stop" } }),
  JSON.stringify({ type: "agent_settled", aborted: false }),
].join("\n") + "\n";

const FAILED = [
  JSON.stringify({ type: "turn_end", message: { role: "assistant", content: [], stopReason: "error" } }),
  JSON.stringify({ type: "agent_settled", aborted: false }),
].join("\n") + "\n";

const summary = (taskId: string): ExecutionSummary => ({
  taskId,
  runDir: "/run",
  startedAt: "2025-01-01T00:00:00Z",
  turns: 1,
  toolCalls: 0,
  toolErrors: 0,
  commandsExecuted: 0,
  commandTimeouts: 0,
  recoveries: 0,
  modelEscalations: 0,
  languageAnomalies: 0,
  loopDetections: 0,
  conventionDeviations: 0,
  interventionRequired: false,
  prUrls: [],
  finalStatus: "completed",
});

test("trustedRunDir lives outside the worker-writable run dir", () => {
  const root = mkdtempSync(join(tmpdir(), "trusted-path-"));
  try {
    const runDir = join(root, "workers", "task", "2025-01-01T00-00-00");
    mkdirSync(runDir, { recursive: true });
    const trusted = trustedRunDir(runDir);
    assert.ok(!trusted.startsWith(runDir));
    assert.ok(trusted.includes(`${join("workers", "task", ".trusted")}`), trusted);
    assert.equal(ensureTrustedRunDir(runDir), trusted);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("safeReadFile refuses symlinks; trusted events win over forged legacy events", () => {
  const root = mkdtempSync(join(tmpdir(), "trusted-read-"));
  try {
    const runDir = join(root, "workers", "task", "run-1");
    mkdirSync(runDir, { recursive: true });
    const victim = join(root, "victim.txt");
    writeFileSync(victim, "host secret");
    const link = join(root, "link.txt");
    symlinkSync(victim, link);
    assert.equal(safeReadFile(link), null);
    assert.equal(safeReadFile(victim), "host secret");

    const trusted = ensureTrustedRunDir(runDir);
    writeFileSync(trustedRunShPath(runDir), "#!/bin/bash\nexit 0\n");
    writeFileSync(trustedEventsPath(runDir), COMPLETED);
    writeFileSync(trustedExitCodePath(runDir), "0");
    // A malicious worker forges a failed run in its writable run dir.
    writeFileSync(join(runDir, "events.jsonl"), FAILED);
    writeFileSync(join(runDir, "exit-code"), "1");

    assert.equal(eventsPathForRun(runDir), trustedEventsPath(runDir));
    assert.equal(readWorkerOutcome(runDir)?.status, "completed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sandbox profile is copied into the trusted tree before launch", () => {
  const root = mkdtempSync(join(tmpdir(), "trusted-profile-"));
  try {
    const runDir = join(root, "workers", "task", "run-profile");
    mkdirSync(runDir, { recursive: true });
    const tmpProfile = join(root, "profile.sb");
    writeFileSync(tmpProfile, "(version 1)\n(allow default)\n");
    const prefix = trustedSandboxPrefix(["sandbox-exec", "-f", tmpProfile], runDir);
    assert.equal(prefix[0], "sandbox-exec");
    assert.equal(prefix[1], "-f");
    assert.ok(prefix[2]!.startsWith(trustedRunDir(runDir)));
    // Mutating the old tmp profile cannot change what recovery will execute.
    writeFileSync(tmpProfile, "(version 1)\n(allow file-write*)\n");
    assert.match(readFileSync(prefix[2]!, "utf8"), /\(allow default\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("writeFileAtomic replaces a symlink instead of writing through it", () => {
  const root = mkdtempSync(join(tmpdir(), "trusted-atomic-"));
  try {
    const runDir = join(root, "workers", "task", "run-2");
    mkdirSync(runDir, { recursive: true });
    const trusted = ensureTrustedRunDir(runDir);
    const victim = join(root, "victim.txt");
    writeFileSync(victim, "original");
    const target = join(runDir, "execution.json");
    symlinkSync(victim, target);

    writeFileAtomic(target, "replacement", { tempDir: trusted });
    assert.equal(readFileSync(victim, "utf8"), "original");
    assert.equal(lstatSync(target).isSymbolicLink(), false);
    assert.equal(readFileSync(target, "utf8"), "replacement");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("execution summary prefers the trusted copy and never follows a mirror symlink", () => {
  const root = mkdtempSync(join(tmpdir(), "trusted-summary-"));
  try {
    const runDir = join(root, "workers", "task", "run-3");
    mkdirSync(runDir, { recursive: true });
    const victim = join(root, "victim.json");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, join(runDir, "execution.json"));

    writeExecutionSummary(runDir, summary("trusted-task"));
    assert.equal(readFileSync(victim, "utf8"), "untouched");
    assert.equal(readExecutionSummary(runDir)?.taskId, "trusted-task");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("subagent IPC rejects request symlinks and replaces response symlinks", () => {
  const root = mkdtempSync(join(tmpdir(), "trusted-ipc-"));
  try {
    const runDir = join(root, "workers", "task", "run-4");
    mkdirSync(runDir, { recursive: true });
    const requestVictim = join(root, "request.json");
    writeFileSync(
      requestVictim,
      JSON.stringify({ id: "r1", question: "read a host file", requestedAt: "now" }),
    );
    symlinkSync(requestVictim, requestPath(runDir));
    assert.equal(readSubagentRequest(runDir), null);

    const responseVictim = join(root, "response.json");
    writeFileSync(responseVictim, "untouched");
    symlinkSync(responseVictim, responsePath(runDir, "r1"));
    writeSubagentResponse(runDir, {
      id: "r1",
      ok: true,
      text: "answer",
      timedOut: false,
      aborted: false,
      exitCode: 0,
      durationMs: 1,
      usage: emptyUsage(),
      dir: "/trusted/subagents/r1",
      eventsPath: "/trusted/subagents/r1/events.jsonl",
    });
    assert.equal(readFileSync(responseVictim, "utf8"), "untouched");
    assert.equal(readSubagentResponse(runDir, "r1")?.text, "answer");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
