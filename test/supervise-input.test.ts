import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/lib/config.ts";
import {
  clearHumanInputFiles,
  writeHumanInputRequest,
  type HumanInputRequest,
} from "../src/lib/human-input.ts";
import { deliverHumanInputAnswer } from "../src/lib/needs-input.ts";
import { findTask, projectKey, upsertTask, type Task } from "../src/lib/state.ts";
import { superviseImplRun, type SuperviseDeps } from "../src/lib/execution/supervise.ts";

/**
 * Integration-level proof of the monitor pause: with a 1-minute run limit and
 * Two fake minutes elapsing while the worker waits on ask_human, the
 * supervisor must not stop the run. Without PauseClock the limit check fires
 * on the next poll and returns interventionRequired.
 */
test("supervisor: run limits and stall checks do not accrue while awaiting input", async () => {
  const root = mkdtempSync(join(tmpdir(), "fader-supervise-input-"));
  process.env["FADER_STATE_ROOT"] = root;
  const repoRoot = join(root, "repo");
  mkdirSync(repoRoot, { recursive: true });
  const runDir = join(root, "projects", projectKey(repoRoot), "workers", "blocked", "run-1");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "events.jsonl"), "");

  const task: Task = {
    id: "blocked",
    branch: "fader/blocked",
    worktree: join(root, "blocked.worktree"),
    base: "main",
    status: "running",
    createdAt: "2026-01-01T00:00:00.000Z",
    sessionId: "session-1",
    agentPaneId: "pane-1",
    workers: [{ dir: runDir, startedAt: "2026-01-01T00:00:00.000Z", role: "implementation" }],
    repos: [{ repoRoot, worktree: join(root, "blocked.worktree"), branch: "fader/blocked" }],
  };
  upsertTask(repoRoot, task);

  const request: HumanInputRequest = {
    requestId: "req-pause",
    taskId: "blocked",
    question: "Ship behind a flag or wait for the release branch?",
    askedAt: "2026-01-01T00:00:00.000Z",
  };
  writeHumanInputRequest(runDir, request);

  let now = 0;
  let waits = 0;
  const notifications: string[] = [];
  const logs: string[] = [];

  const deps: SuperviseDeps = {
    now: () => now,
    sleep: async () => undefined,
    log: (line) => logs.push(line),
    loadTask: (id) => findTask(repoRoot, id),
    save: (t) => upsertTask(repoRoot, t),
    awaitWorkerExit: async () => {
      waits++;
      if (waits === 1) {
        // The task was marked needs_input before the first wait.
        assert.equal(findTask(repoRoot, "blocked")!.status, "needs_input");
        // Two wall-clock minutes pass while the human reads the question.
        now = 120_000;
        return { kind: "timeout", exitCode: null };
      }
      if (waits === 2) {
        const delivered = deliverHumanInputAnswer(repoRoot, "blocked", "Wait for release");
        assert.ok(delivered);
        clearHumanInputFiles(runDir);
        return { kind: "timeout", exitCode: null };
      }
      return { kind: "exited", exitCode: 0 };
    },
    closePane: async () => undefined,
    relaunchInSession: async () => "pane",
    loadConfig: () =>
      ({
        defaultModel: "test-model",
        defaultThinking: "max",
        execution: { limits: { maxDurationMinutes: 1 } },
      }) as Config,
    gitEvidence: async () => ({ status: "", diffStat: "", hasUncommittedChanges: false }),
    findRunPid: async () => null,
    findPiPid: async () => null,
    killPids: async () => ({ targeted: [], survived: [], forced: false }),
    listDescendants: async () => [],
    notify: (_id, message) => notifications.push(message),
  };

  const result = await superviseImplRun("blocked", deps);
  assert.equal(result.interventionRequired, false, "a human wait must not exceed the run limit");
  assert.equal(result.status, "unknown", "the fake run exits without a completed event");
  assert.equal(waits, 3);
  assert.equal(notifications.length, 1, "one notification per pending question");
  assert.match(notifications[0]!, /needs input/);
  assert.match(notifications[0]!, /Ship behind a flag/);
  assert.ok(logs.some((line) => line.includes("timers paused while awaiting human input")));
  assert.ok(logs.some((line) => line.includes("human input received")));

  const fresh = findTask(repoRoot, "blocked")!;
  assert.equal(fresh.status, "running", "delivery restored the running state");
  assert.equal(fresh.needsInput, undefined);

  delete process.env["FADER_STATE_ROOT"];
});
