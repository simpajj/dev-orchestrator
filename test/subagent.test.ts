import { test } from "node:test";
import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { resolveExecution } from "../src/lib/config.ts";
import {
  SubagentCallBudget,
  buildSubagentArgs,
  buildSubagentEnv,
  buildSubagentSeatbeltProfile,
  processSubagentResearchRequest,
  requestSubagentResearch,
  runResearchSubagent,
  runSubagentProcess,
  shouldRegisterSubagentResearch,
} from "../src/lib/subagent.ts";
import { registerSubagentResearchTool } from "../src/lib/subagent-tool.ts";
import { emptyUsage, readRunUsage } from "../src/lib/workers/usage.ts";
import { taskUsage } from "../src/lib/workers/store.ts";
import { realPath } from "../src/lib/sandbox/seatbelt.ts";
import { trustedUsagePath } from "../src/lib/trusted.ts";
import type { Task } from "../src/lib/state.ts";

class FakeChild extends EventEmitter {
  pid = 987_654;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killCalls: NodeJS.Signals[] = [];
  kill(signal?: NodeJS.Signals | number): boolean {
    const sig = String(signal) as NodeJS.Signals;
    this.killCalls.push(sig);
    if (sig === "SIGKILL") {
      setImmediate(() => this.emit("close", null, "SIGKILL"));
    }
    return true;
  }
}

function fakePi() {
  const registered: Array<{ name: string; tool: any }> = [];
  return {
    registered,
    pi: {
      registerTool: (tool: any) => registered.push({ name: tool.name, tool }),
    },
  };
}

test("execution.subagent: defaults and overrides resolve", () => {
  const defaults = resolveExecution(undefined).subagent;
  assert.equal(defaults.model, null);
  assert.equal(defaults.maxDurationSeconds, 120);
  assert.equal(defaults.maxCallsPerRun, 5);

  const custom = resolveExecution({
    subagent: { model: "fast/cheap", maxDurationSeconds: 30, maxCallsPerRun: 2 },
  }).subagent;
  assert.deepEqual(custom, { model: "fast/cheap", maxDurationSeconds: 30, maxCallsPerRun: 2 });

  // Invalid values fall back rather than disabling the guard.
  const invalid = resolveExecution({
    subagent: { maxDurationSeconds: 0, maxCallsPerRun: -1 },
  }).subagent;
  assert.equal(invalid.maxDurationSeconds, 120);
  assert.equal(invalid.maxCallsPerRun, 5);
});

test("recursion prevention: child extensions are off and depth is marked", () => {
  const args = buildSubagentArgs({ model: "fast/model", prompt: "Where is X?" });
  assert.ok(args.includes("--no-extensions"));
  assert.ok(args.includes("--no-session"));
  const toolsAt = args.indexOf("--tools");
  assert.equal(args[toolsAt + 1], "read,grep,find,ls,bash");
  assert.ok(!args.includes("subagent_research"));
  assert.ok(!args.includes("-e"));

  const env = buildSubagentEnv(
    {
      PI_CODING_AGENT_DIR: "/parent/pi-agent",
      FADER_MONITOR_EXTENSION: "/ext/worker-monitor.ts",
      FADER_MONITOR_LOG: "/run/monitor.jsonl",
      FADER_SUBAGENT_CONFIG: "{}",
      FADER_SUBAGENT_DEPTH: "0",
    },
    "/child/pi-agent",
    0,
  );
  assert.equal(env.FADER_SUBAGENT_DEPTH, "1");
  assert.equal(env.PI_CODING_AGENT_DIR, "/child/pi-agent");
  assert.equal(env.FADER_MONITOR_EXTENSION, undefined);
  assert.equal(env.FADER_SUBAGENT_CONFIG, undefined);
  assert.equal(shouldRegisterSubagentResearch(0), true);
  assert.equal(shouldRegisterSubagentResearch(1), false);
});

test("read-only seatbelt profile denies worktree writes but allows child scratch", () => {
  const root = mkdtempSync(join(tmpdir(), "subagent-profile-"));
  try {
    const cwd = join(root, "worktree");
    const subagentDir = join(root, "run", "subagents", "one");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(subagentDir, { recursive: true });
    const profile = buildSubagentSeatbeltProfile({ cwd, subagentDir, gatewayPort: 4567 });
    assert.ok(profile.includes(`(allow file-write* (subpath ${JSON.stringify(realPath(subagentDir))}))`));
    assert.ok(profile.includes(`(deny file-write* (subpath ${JSON.stringify(realPath(cwd))}))`));
    assert.ok(!profile.includes(`(allow file-write* (subpath ${JSON.stringify(realPath(cwd))}))`));
    assert.ok(profile.includes('(allow network-outbound (to tcp "localhost:4567"))'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("call cap: the tool stops before invoking the runner past maxCallsPerRun", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "subagent-cap-"));
  try {
    const { pi, registered } = fakePi();
    let calls = 0;
    registerSubagentResearchTool(pi, {
      runDir,
      cwd: runDir,
      config: { model: "fast/model", maxDurationSeconds: 120, maxCallsPerRun: 2, gatewayPort: 4567 },
      runner: async () => {
        calls++;
        return {
          ok: true,
          text: `answer ${calls}`,
          timedOut: false,
          aborted: false,
          exitCode: 0,
          durationMs: 1,
          usage: emptyUsage(),
          dir: runDir,
          eventsPath: join(runDir, "events.jsonl"),
        };
      },
    });
    const tool = registered.find((t) => t.name === "subagent_research")!.tool;
    const first = await tool.execute("1", { question: "first" });
    const second = await tool.execute("2", { question: "second" });
    const third = await tool.execute("3", { question: "third" });
    assert.equal(first.isError, undefined);
    assert.equal(second.isError, undefined);
    assert.equal(calls, 2);
    assert.equal(third.isError, true);
    assert.match(third.content[0].text, /limit reached \(2 per run\)/);

    // The cap is part of the pure budget helper too.
    const budget = new SubagentCallBudget(1);
    assert.equal(budget.tryAcquire(), true);
    assert.equal(budget.tryAcquire(), false);
    assert.equal(budget.count, 1);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("request/response IPC: the supervisor-side runner answers a blocked tool call", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "subagent-ipc-"));
  try {
    const pending = requestSubagentResearch({
      runDir,
      question: "How is auth verified?",
      maxDurationSeconds: 5,
      waitMarginMs: 1_000,
      pollIntervalMs: 10,
      id: "r1",
    });
    const handled = await processSubagentResearchRequest({
      runDir,
      cwd: runDir,
      model: "fast/cheap",
      maxDurationSeconds: 5,
      gatewayPort: 4567,
      runner: async (opts) => {
        assert.equal(opts.question, "How is auth verified?");
        assert.equal(opts.model, "fast/cheap");
        return {
          ok: true,
          text: "src/auth.ts:42 — verifyToken()",
          timedOut: false,
          aborted: false,
          exitCode: 0,
          durationMs: 3,
          usage: { ...emptyUsage(), costUsd: 0.004, totalTokens: 40 },
          dir: join(runDir, "subagents", "r1"),
          eventsPath: join(runDir, "subagents", "r1", "events.jsonl"),
        };
      },
    });
    assert.equal(handled, true);
    const result = await pending;
    assert.equal(result.ok, true);
    assert.match(result.text, /src\/auth\.ts:42/);
    assert.equal(result.usage.costUsd, 0.004);
    // The supervisor is idle on the next poll.
    assert.equal(
      await processSubagentResearchRequest({
        runDir,
        cwd: runDir,
        model: "fast/cheap",
        maxDurationSeconds: 5,
        gatewayPort: 4567,
      }),
      false,
    );
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("timeout: hard deadline escalates SIGTERM to SIGKILL and reports 124", async () => {
  const root = mkdtempSync(join(tmpdir(), "subagent-timeout-"));
  try {
    const child = new FakeChild();
    const result = await runSubagentProcess({
      command: "pi",
      args: [],
      cwd: root,
      env: {},
      timeoutMs: 10,
      graceMs: 10,
      hardKillWaitMs: 10,
      spawnFn: (() => child as unknown as ChildProcess) as any,
      killTree: (_pid, signal, proc) => proc.kill(signal),
    });
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, 124);
    assert.deepEqual(child.killCalls, ["SIGTERM", "SIGKILL"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parent cost aggregation: child usage lands in the parent run and task totals", async () => {
  const root = mkdtempSync(join(tmpdir(), "subagent-usage-"));
  try {
    const cwd = join(root, "worktree");
    const runDir = join(root, "run");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    // Existing parent usage: $0.02 / 10 tokens.
    writeFileSync(
      join(runDir, "events.jsonl"),
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "parent" }],
          provider: "openrouter",
          model: "parent/model",
          usage: { input: 10, totalTokens: 10, cost: { total: 0.02 } },
        },
      }) + "\n",
    );

    const child = new FakeChild();
    const spawnFn = (() => {
      setImmediate(() => {
        child.stdout.emit(
          "data",
          Buffer.from(
            [
              JSON.stringify({
                type: "message_end",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "src/auth.ts:42 — verifyToken()" }],
                  provider: "openrouter",
                  model: "fast/cheap",
                  usage: { input: 100, output: 20, totalTokens: 120, cost: { total: 0.01 } },
                },
              }),
              JSON.stringify({ type: "turn_end", message: { role: "assistant" } }),
            ].join("\n") + "\n",
          ),
        );
        child.emit("close", 0, null);
      });
      return child as unknown as ChildProcess;
    }) as any;

    const result = await runResearchSubagent({
      question: "How is auth verified?",
      cwd,
      runDir,
      model: "fast/cheap",
      maxDurationSeconds: 5,
      gatewayPort: 4567,
      parentEnv: { OPENROUTER_API_KEY: "test-key" },
      spawnFn,
      id: "one",
    });
    assert.equal(result.ok, true, result.error);
    assert.match(result.text, /src\/auth\.ts:42/);
    assert.equal(result.usage.costUsd, 0.01);
    assert.ok(existsSync(trustedUsagePath(runDir)));
    const record = JSON.parse(readFileSync(trustedUsagePath(runDir), "utf8").trim());
    assert.equal(record.id, "one");
    assert.equal(record.usage.costUsd, 0.01);

    const combined = readRunUsage(runDir);
    assert.equal(combined?.costUsd, 0.03);
    assert.equal(combined?.totalTokens, 130);

    const task = {
      id: "task",
      branch: "fader/task",
      worktree: cwd,
      base: "main",
      status: "running",
      createdAt: new Date().toISOString(),
      workers: [{ dir: runDir, startedAt: new Date().toISOString(), role: "implementation" }],
    } as Task;
    assert.equal(taskUsage(task)?.costUsd, 0.03);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
