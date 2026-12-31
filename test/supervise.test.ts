import { test } from "node:test";
import { strict as assert } from "node:assert";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upsertTask, findTask, type Task } from "../src/lib/state.ts";
import { loadConfig } from "../src/lib/config.ts";
import { superviseImplRun, type SuperviseDeps } from "../src/lib/execution/supervise.ts";
import type { GitEvidence } from "../src/lib/monitor/handoff.ts";
import { emptyUsage } from "../src/lib/workers/usage.ts";
import { readSubagentResponse, writeSubagentRequest } from "../src/lib/subagent.ts";
import {
  ensureTrustedRunDir,
  eventsPathForRun,
  trustedEnvShPath,
  trustedRunShPath,
  trustedUsagePath,
} from "../src/lib/trusted.ts";

/**
 * Integration fixture: a real state file (isolated FADER_STATE_ROOT) plus a
 * fully-scripted dependency set. No live processes, no live model — the
 * events.jsonl files are synthesized, and the recovery relaunch is a
 * recording stub that mimics relaunchInSession's state effect.
 */
class Fixture {
  root: string;
  repoRoot: string;
  task: Task;
  fakeNow = 1_000_000;
  script: Array<{ lines?: string; monitorLines?: string; result: "timeout" | "exited" | "failed"; exitCode?: number | null; advanceMs?: number }> = [];
  relaunches: Array<{ args: string[]; label: string }> = [];
  kills: number[][] = [];
  closedPanes: Array<[string, string]> = [];
  notifications: string[] = [];
  logs: string[] = [];
  subagentRuns: Array<{ question: string; model: string }> = [];
  runShPids = new Map<string, number>(); // runDir -> fake pid

  constructor(taskOver: Partial<Task> = {}) {
    this.root = mkdtempSync(join(tmpdir(), "sup-state-"));
    process.env.FADER_STATE_ROOT = this.root;
    this.repoRoot = mkdtempSync(join(tmpdir(), "sup-repo-"));
    const runDir = mkdtempSync(join(tmpdir(), "sup-run-"));
    // New runs have a trusted launcher; recovery must never reuse files from
    // the worker-writable run dir.
    const trustedDir = ensureTrustedRunDir(runDir);
    writeFileSync(join(trustedDir, "run.sh"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(trustedDir, "env.sh"), "export X=1\n", { mode: 0o600 });
    this.task = {
      id: "fix-login",
      branch: "fader/fix-login",
      worktree: this.repoRoot,
      base: "main",
      status: "running",
      createdAt: new Date().toISOString(),
      sessionId: "sess-1",
      agentPaneId: "pane-1",
      repos: [{ repoRoot: this.repoRoot, worktree: this.repoRoot, branch: "fader/fix-login", base: "main" }],
      workers: [{ dir: runDir, startedAt: new Date().toISOString(), role: "implementation", prompt: "Fix the off-by-one in quota.ts.", model: "z-ai/glm-5.3-flash", thinking: "max" }],
      ...taskOver,
    };
    upsertTask(this.repoRoot, this.task);
    this.runShPids.set(runDir, 555);
  }

  get runDir(): string {
    const t = findTask(this.repoRoot, this.task.id)!;
    const run = t.workers!.at(-1)!;
    return run.dir;
  }

  writeConfig(config: unknown): void {
    writeFileSync(join(this.root, "config.json"), JSON.stringify(config));
  }

  appendEvents(lines: string[]): void {
    appendFileSync(eventsPathForRun(this.runDir), lines.join("\n") + "\n");
  }

  deps(): SuperviseDeps {
    const self = this;
    return {
      now: () => self.fakeNow,
      sleep: () => Promise.resolve(),
      log: (line) => self.logs.push(line),
      loadTask: (id) => (id === self.task.id ? findTask(self.repoRoot, id) : undefined),
      save: (task) => upsertTask(self.repoRoot, task),
      awaitWorkerExit: async (_sessionId, _paneId, _seconds) => {
        const step = self.script.shift() ?? { result: "exited" as const, exitCode: 0 };
        if (step.lines) self.appendEvents(step.lines.split("\n"));
        if (step.monitorLines) appendFileSync(join(self.runDir, "monitor.jsonl"), step.monitorLines + "\n");
        self.fakeNow += step.advanceMs ?? 0;
        return { kind: step.result, exitCode: step.exitCode ?? null };
      },
      closePane: async (sessionId, paneId) => {
        self.closedPanes.push([sessionId, paneId]);
      },
      relaunchInSession: async (task, _fallbackRoot, args, label) => {
        // Mimic relaunchInSession's persisted effect minimally: new pane.
        task.agentPaneId = `pane-${self.relaunches.length + 2}`;
        task.status = "running";
        upsertTask(self.repoRoot, task);
        self.relaunches.push({ args, label });
        return task.agentPaneId;
      },
      loadConfig: () => {
        // Real config loader against the isolated state root — reads
        // $FADER_STATE_ROOT/config.json (or defaults when absent).
        return loadConfig();
      },
      gitEvidence: async (): Promise<GitEvidence> => ({
        status: " M src/a.ts\n?? src/b.ts\n",
        diffStat: " src/a.ts | 2 +-\n",
        hasUncommittedChanges: true,
      }),
      findRunPid: async () => 555 + self.relaunches.length,
      findPiPid: async () => 42,
      killPids: async (pids) => {
        self.kills.push(pids);
        return { targeted: pids, survived: [], forced: false };
      },
      listDescendants: async () => [43],
      notify: (taskId, message) => self.notifications.push(`${taskId}: ${message}`),
      runSubagent: async (options) => {
        self.subagentRuns.push({ question: options.question, model: options.model });
        return {
          ok: true,
          text: "src/a.ts:12 — answer()",
          timedOut: false,
          aborted: false,
          exitCode: 0,
          durationMs: 1,
          usage: { ...emptyUsage(), costUsd: 0.001, totalTokens: 10 },
          dir: join(self.runDir, "subagents", options.id ?? "test"),
          eventsPath: join(self.runDir, "subagents", options.id ?? "test", "events.jsonl"),
        };
      },
    };
  }
}

const editLine = (id: number, path = "/w/src/a.ts"): string =>
  JSON.stringify({ type: "tool_execution_start", toolCallId: `c${id}`, toolName: "edit", args: { path, edits: [] } });

const LOOP_EVENTS = [1, 2, 3, 4, 5].map((i) => editLine(i)).join("\n");
const COMPLETION_EVENTS = [
  JSON.stringify({ type: "turn_end", message: { role: "assistant", content: [], stopReason: "stop" } }),
  JSON.stringify({ type: "agent_settled", aborted: false }),
].join("\n");

// --- recovery from a loop ------------------------------------------------------

test("recovery from a loop: kill, checkpoint, fresh session, same model", async () => {
  const fx = new Fixture();
  fx.script = [
    { lines: LOOP_EVENTS, result: "timeout" }, // loop detected → recovery 1
    { lines: COMPLETION_EVENTS, result: "exited", exitCode: 0 }, // new run completes
  ];
  const result = await superviseImplRun(fx.task.id, fx.deps());

  assert.equal(result.status, "completed");
  assert.equal(result.interventionRequired, false);
  assert.equal(result.recoveries, 1);
  assert.equal(result.escalations, 0);

  // The worker was killed including its descendants.
  assert.deepEqual(fx.kills[0], [555, 43]);
  assert.deepEqual(fx.closedPanes[0], ["sess-1", "pane-1"]);

  // A fresh session was launched with the same model (no escalation).
  assert.equal(fx.relaunches.length, 1);
  const args = fx.relaunches[0]!.args;
  assert.equal(args[0], "bash");
  assert.equal(args[5], "z-ai/glm-5.3-flash"); // model
  assert.equal(args[6], "max"); // thinking
  const prompt = args[7]!;
  assert.match(prompt, /do NOT restart the task/i);
  assert.match(prompt, /Fix the off-by-one in quota\.ts\./); // original task
  assert.match(prompt, /git status/); // diff-first instruction
  assert.match(prompt, /checkpoint/); // deterministic evidence
  assert.match(prompt, /Commit message rules/); // conventions recomposed

  // The recovery run is recorded as a new run, linked to the old one.
  const task = findTask(fx.repoRoot, fx.task.id)!;
  const runs = task.workers!;
  assert.equal(runs.length, 2);
  assert.equal(runs[1]!.recoveredFrom, runs[0]!.dir);
  assert.equal(runs[1]!.escalated, undefined);
  assert.equal(task.execution?.recoveries, 1);
  assert.equal(task.execution?.recoveryInProgress, false);

  // The recovery run dir lives inside the old run dir (sandbox stays valid)
  // and got its own events file.
  assert.ok(runs[1]!.dir.startsWith(runs[0]!.dir));
  assert.ok(existsSync(eventsPathForRun(runs[1]!.dir)));

  // Deterministic checkpoint captured evidence + git state.
  const checkpoint = JSON.parse(readFileSync(join(runs[0]!.dir, "checkpoint.json"), "utf8")) as { evidence: { turns: number }; git: { status: string } };
  assert.equal(checkpoint.evidence.turns, 0); // no turns yet, only tool calls
  assert.match(checkpoint.git.status, /src\/a\.ts/);

  // Execution summary written for the terminal run.
  assert.ok(existsSync(join(runs[1]!.dir, "execution.json")));
});

// --- escalation ----------------------------------------------------------------

test("second recovery failure escalates to the fallback model", async () => {
  const fx = new Fixture();
  fx.writeConfig({ execution: { recovery: { maxAttempts: 3, fallbackModel: "anthropic/claude-sonnet-4-5", fallbackThinking: "high" } } });
  fx.script = [
    { lines: LOOP_EVENTS, result: "timeout" }, // recovery 1 (same model)
    { lines: LOOP_EVENTS, result: "timeout" }, // recovery run loops again → recovery 2 ESCALATED
    { lines: COMPLETION_EVENTS, result: "exited", exitCode: 0 },
  ];
  const result = await superviseImplRun(fx.task.id, fx.deps());
  assert.equal(result.status, "completed");
  assert.equal(result.recoveries, 2);
  assert.equal(result.escalations, 1);
  assert.equal(fx.relaunches[0]!.args[5], "z-ai/glm-5.3-flash"); // first: same model
  assert.equal(fx.relaunches[1]!.args[5], "anthropic/claude-sonnet-4-5"); // second: fallback
  assert.equal(fx.relaunches[1]!.args[6], "high");
  const task = findTask(fx.repoRoot, fx.task.id)!;
  assert.equal(task.workers!.at(-1)!.escalated, true);
});

// --- give-up -------------------------------------------------------------------

test("recovery exhausted: worker stopped, intervention required", async () => {
  const fx = new Fixture();
  fx.script = [
    { lines: LOOP_EVENTS, result: "timeout" }, // recovery 1 (max)
    { lines: LOOP_EVENTS, result: "timeout" }, // recovery run loops again → give up
  ];
  const result = await superviseImplRun(fx.task.id, fx.deps());
  assert.equal(result.status, "interrupted");
  assert.equal(result.interventionRequired, true);
  assert.equal(fx.relaunches.length, 1); // only ONE recovery was allowed
  assert.ok(fx.kills.length >= 2); // first recovery + final stop
  // One notification for the successful recovery, one for the intervention.
  assert.equal(fx.notifications.length, 2);
  assert.match(fx.notifications[0]!, /recovered/);
  assert.match(fx.notifications[1]!, /intervention required/);
  const task = findTask(fx.repoRoot, fx.task.id)!;
  assert.equal(task.execution?.interventionRequired, true);
  assert.equal(task.status, "stopped");
  // Worker process was stopped before intervention was declared (the
  // recovery run's pane, which the relaunch stub created).
  assert.deepEqual(fx.closedPanes.at(-1), ["sess-1", "pane-2"]);
});

// --- agent-side recovery markers -------------------------------------------------

test("agent-written recovery-needed markers trigger recovery", async () => {
  const fx = new Fixture();
  fx.script = [
    { monitorLines: JSON.stringify({ ts: "t", type: "recovery-needed", kind: "language-recover", reason: "drift persisted" }), result: "timeout" },
    { lines: COMPLETION_EVENTS, result: "exited", exitCode: 0 },
  ];
  const result = await superviseImplRun(fx.task.id, fx.deps());
  assert.equal(result.status, "completed");
  assert.equal(result.recoveries, 1);
  assert.match(fx.relaunches[0]!.args[7]!, /language drift|drift persisted|unexpected language/i);
});

// --- worktree safety -------------------------------------------------------------

test("git stash is counted once as a convention deviation in the execution summary", async () => {
  const fx = new Fixture();
  const stashEvent = JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "git add . && git stash" },
  });
  // The extension also logs the same violation; the supervisor must not
  // count it twice when it already saw the raw tool call.
  const stashLog = JSON.stringify({
    ts: "t",
    type: "convention-deviation",
    message: "Do not use `git stash` in any form",
  });
  fx.script = [
    { lines: [stashEvent, COMPLETION_EVENTS].join("\n"), monitorLines: stashLog, result: "exited", exitCode: 0 },
  ];
  const result = await superviseImplRun(fx.task.id, fx.deps());
  assert.equal(result.status, "completed");
  assert.equal(result.summary?.conventionDeviations, 1);
});

// --- command backstop -------------------------------------------------------------

test("stalled command backstop: kills the command subtree, not the agent", async () => {
  const fx = new Fixture();
  fx.writeConfig({ execution: { process: { commandTimeoutSeconds: 1, terminationGraceSeconds: 0, cleanupTimeoutSeconds: 0 } } });
  fx.script = [
    { lines: JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "sleep 30" } }), result: "timeout", advanceMs: 60_000 },
    { result: "timeout", advanceMs: 60_000 }, // deadline exceeded while still running
    { lines: COMPLETION_EVENTS, result: "exited", exitCode: 0 },
  ];
  const result = await superviseImplRun(fx.task.id, fx.deps());
  // The command subtree (43) was killed; pid 42 (pi) was not targeted.
  assert.deepEqual(fx.kills[0], [43]);
  assert.equal(result.summary?.commandTimeouts, 1);
  // Worker still completed normally afterwards.
  assert.equal(result.status, "completed");
});

// --- limits ----------------------------------------------------------------------

test("estimated-cost budget: enforced outside the agent, intervention required", async () => {
  const fx = new Fixture();
  fx.writeConfig({ execution: { limits: { maxEstimatedCostUsd: 0.01 } } });
  fx.script = [
    {
      lines: JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "working" }], usage: { totalTokens: 100, cost: { total: 0.05 } } } }),
      result: "timeout",
    },
  ];
  const result = await superviseImplRun(fx.task.id, fx.deps());
  assert.equal(result.status, "interrupted");
  assert.equal(result.interventionRequired, true);
  assert.match(result.reason ?? "", /estimated cost/);
  assert.equal(fx.kills.length, 1);
});

test("subagent_research requests are serviced by the supervisor", async () => {
  const fx = new Fixture();
  writeSubagentRequest(fx.runDir, {
    id: "research-1",
    question: "Where is the auth check?",
    requestedAt: new Date().toISOString(),
  });
  fx.script = [
    { result: "timeout" },
    { lines: COMPLETION_EVENTS, result: "exited", exitCode: 0 },
  ];
  const result = await superviseImplRun(fx.task.id, fx.deps());
  assert.equal(result.status, "completed");
  assert.equal(fx.subagentRuns.length, 1);
  assert.equal(fx.subagentRuns[0]!.question, "Where is the auth check?");
  assert.equal(fx.subagentRuns[0]!.model, "z-ai/glm-5.3-flash");
  const response = readSubagentResponse(fx.runDir, "research-1");
  assert.equal(response?.ok, true);
  assert.match(response?.text ?? "", /src\/a\.ts:12/);
});

test("sub-agent usage is attributed to the parent run summary", async () => {
  const fx = new Fixture();
  const subUsage = { ...emptyUsage(), costUsd: 0.02, totalTokens: 50, turns: 1, models: ["fast/cheap"] };
  writeFileSync(
    trustedUsagePath(fx.runDir),
    JSON.stringify({ ts: "t", id: "research-1", model: "fast/cheap", status: "completed", usage: subUsage }) + "\n",
  );
  fx.script = [
    {
      lines: [
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            usage: { totalTokens: 100, cost: { total: 0.01 } },
          },
        }),
        COMPLETION_EVENTS,
      ].join("\n"),
      result: "exited",
      exitCode: 0,
    },
  ];
  const result = await superviseImplRun(fx.task.id, fx.deps());
  assert.equal(result.status, "completed");
  assert.equal(result.summary?.usage?.totalTokens, 150);
  assert.equal(result.summary?.usage?.estimatedCostUsd, 0.03);
  const saved = JSON.parse(readFileSync(join(fx.runDir, "execution.json"), "utf8")) as {
    usage: { totalTokens: number; estimatedCostUsd: number };
  };
  assert.equal(saved.usage.totalTokens, 150);
  assert.equal(saved.usage.estimatedCostUsd, 0.03);
});

test("monitoring disabled per task: outcomes recorded, no recovery", async () => {
  const fx = new Fixture({ execution: { monitoring: false } });
  fx.script = [
    { lines: LOOP_EVENTS, result: "timeout" }, // would be a loop under monitoring
    { lines: COMPLETION_EVENTS, result: "exited", exitCode: 0 },
  ];
  const result = await superviseImplRun(fx.task.id, fx.deps());
  assert.equal(result.status, "completed");
  assert.equal(fx.relaunches.length, 0);
  assert.equal(fx.kills.length, 0);
});

// --- run.sh copy -----------------------------------------------------------------

test("recovery copies the TRUSTED launcher, never worker-writable run.sh/env.sh", async () => {
  const fx = new Fixture();
  writeFileSync(trustedRunShPath(fx.runDir), "#!/bin/bash\necho trusted\n");
  writeFileSync(trustedEnvShPath(fx.runDir), "export X=1\n");
  // A malicious worker can write these, but recovery must ignore them.
  writeFileSync(join(fx.runDir, "run.sh"), "#!/bin/bash\necho EVIL\n");
  writeFileSync(join(fx.runDir, "env.sh"), "export EVIL=1\n");
  fx.script = [
    { lines: LOOP_EVENTS, result: "timeout" },
    { lines: COMPLETION_EVENTS, result: "exited", exitCode: 0 },
  ];
  await superviseImplRun(fx.task.id, fx.deps());
  const task = findTask(fx.repoRoot, fx.task.id)!;
  const newDir = task.workers!.at(-1)!.dir;
  assert.match(readFileSync(trustedRunShPath(newDir), "utf8"), /echo trusted/);
  assert.match(readFileSync(trustedEnvShPath(newDir), "utf8"), /X=1/);
  assert.doesNotMatch(readFileSync(trustedRunShPath(newDir), "utf8"), /EVIL/);
  assert.doesNotMatch(readFileSync(trustedEnvShPath(newDir), "utf8"), /EVIL/);
});

test("recovery fails closed for a legacy run without a trusted launcher", async () => {
  const fx = new Fixture();
  rmSync(trustedRunShPath(fx.runDir), { force: true });
  rmSync(trustedEnvShPath(fx.runDir), { force: true });
  writeFileSync(join(fx.runDir, "run.sh"), "#!/bin/bash\necho EVIL\n");
  writeFileSync(join(fx.runDir, "env.sh"), "export EVIL=1\n");
  fx.script = [{ lines: LOOP_EVENTS, result: "timeout" }];
  const result = await superviseImplRun(fx.task.id, fx.deps());
  assert.equal(result.status, "interrupted");
  assert.equal(result.interventionRequired, true);
  assert.equal(fx.relaunches.length, 0);
  assert.ok(fx.logs.some((line) => /no trusted launcher/.test(line)), fx.logs.join("\n"));
});

test("recovery repoints FADER_MONITOR_LOG/FADER_RUN_DIR at the recovery dir", async () => {
  const fx = new Fixture();
  writeFileSync(
    trustedEnvShPath(fx.runDir),
    `export FADER_MONITOR_LOG='${join(fx.runDir, "monitor.jsonl")}'\n` +
      `export FADER_RUN_DIR='${fx.runDir}'\n` +
      `export GH_TOKEN='replaced-by-gateway'\n`,
  );
  fx.script = [
    { lines: LOOP_EVENTS, result: "timeout" },
    { lines: COMPLETION_EVENTS, result: "exited", exitCode: 0 },
  ];
  await superviseImplRun(fx.task.id, fx.deps());
  const task = findTask(fx.repoRoot, fx.task.id)!;
  const newDir = task.workers!.at(-1)!.dir;
  const env = readFileSync(trustedEnvShPath(newDir), "utf8");
  const envRe = (value: string): RegExp => new RegExp(`export [A-Z_]+='${value.replace(/[\\/.]/g, "\\$&")}'`);
  assert.match(env, envRe(join(newDir, "monitor.jsonl")));
  assert.match(env, envRe(newDir));
  // Untouched keys survive.
  assert.match(env, /GH_TOKEN='replaced-by-gateway'/);
  // The old env.sh is not modified.
  assert.match(readFileSync(trustedEnvShPath(fx.runDir), "utf8"), envRe(fx.runDir));
});

// --- interactive runs are never monitored ---------------------------------------

const PROSE_TURN = JSON.stringify({ type: "turn_end", message: { role: "assistant", content: [], stopReason: "stop" } });

test("interactive runs are never monitored: Q&A turns without file changes never trigger recovery", async () => {
  const fx = new Fixture();
  // fader start/restart record this flag on the run entry.
  const task = findTask(fx.repoRoot, fx.task.id)!;
  task.workers![0]!.mode = "interactive";
  upsertTask(fx.repoRoot, task);

  // Eight no-progress turns (the recover threshold) while the session is
  // still alive, then the user exits pi normally. In a headless run this
  // would fire no-progress-recover and replace the worker.
  fx.script = [
    { lines: Array(8).fill(PROSE_TURN).join("\n"), result: "timeout" },
    { lines: COMPLETION_EVENTS, result: "exited", exitCode: 0 },
  ];
  const result = await superviseImplRun(fx.task.id, fx.deps());

  assert.equal(result.status, "completed");
  assert.equal(result.interventionRequired, false);
  assert.equal(result.summary, null);
  // The human owns the kill switch: no kill, no pane close, no headless
  // relaunch, no intervention notice.
  assert.equal(fx.kills.length, 0);
  assert.equal(fx.closedPanes.length, 0);
  assert.equal(fx.relaunches.length, 0);
  assert.equal(fx.notifications.length, 0);
});