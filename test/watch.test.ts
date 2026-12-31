import { test } from "node:test";
import { strict as assert } from "node:assert";
import { parseWaitResult, parseEventLine } from "../src/lib/backends/rex.ts";
import type { BackendEvent } from "../src/lib/backends/types.ts";
import {
  pollUntilExit,
  runWatch,
  type WatchDeps,
  type WaiterResult,
} from "../src/lib/watch.ts";
import type { Task } from "../src/lib/state.ts";
import type { WorkerOutcome } from "../src/lib/workers/classify.ts";

// --- rex wait result parsing ------------------------------------------------

test("parseWaitResult: child exit 3 → exited 3", () => {
  const r = parseWaitResult({ exitCode: 3, stderr: "Error: exit status 3", stdout: '{"exit_code":3}' });
  assert.deepEqual(r, { kind: "exited", exitCode: 3 });
});

test("parseWaitResult: timeout (exit 1 + 'timed out') → timeout, not exit 1", () => {
  const r = parseWaitResult({ exitCode: 1, stderr: "Error: wait timed out after 2s: context deadline exceeded" });
  assert.deepEqual(r, { kind: "timeout" });
});

test("parseWaitResult: success with payload → exited with payload's exit_code", () => {
  const r = parseWaitResult({ exitCode: 0, stdout: '{"exit_code":0}' });
  assert.deepEqual(r, { kind: "exited", exitCode: 0 });
});

test("parseWaitResult: rex missing (ENOENT) → failed", () => {
  const r = parseWaitResult({ exitCode: null, spawnError: "spawn rex ENOENT" });
  assert.equal(r.kind, "failed");
});

test("parseWaitResult: server disconnect (no exit code) → failed with reason", () => {
  const r = parseWaitResult({ exitCode: null, stderr: "connection closed" });
  assert.equal(r.kind, "failed");
});

// --- event line parsing -----------------------------------------------------

test("parseEventLine: session_created with label", () => {
  const ev = parseEventLine(
    '{"type":"session_created","payload":{"session":{"session_id":"session:1","label":"fader-x"}}}',
  );
  assert.equal(ev?.type, "session_created");
  assert.equal(ev?.payload?.session?.label, "fader-x");
});

test("parseEventLine: rex diagnostic lines (Error: interrupted) → null", () => {
  assert.equal(parseEventLine("Error: interrupted"), null);
  assert.equal(parseEventLine(""), null);
  assert.equal(parseEventLine("{broken json"), null);
});

test("parseEventLine: CR stripping and unknown outer types tolerated", () => {
  const ev = parseEventLine('{"type":"future_type","payload":{}}\r');
  assert.equal(ev?.type, "future_type");
});

// --- watch engine -----------------------------------------------------------

interface Fixture {
  logs: string[];
  persisted: Array<{ taskId: string; outcome: WorkerOutcome | null }>;
  events: PushEvents;
  deps: WatchDeps;
}

/** Manually-fed async iterable for the event stream. */
class PushEvents implements AsyncIterable<BackendEvent> {
  private queue: BackendEvent[] = [];
  private wake: (() => void) | undefined;
  private closed = false;

  push(ev: BackendEvent): void {
    this.queue.push(ev);
    this.wake?.();
    this.wake = undefined;
  }

  close(): void {
    this.closed = true;
    this.wake?.();
    this.wake = undefined;
  }

  [Symbol.asyncIterator](): AsyncIterator<BackendEvent> {
    return {
      next: (): Promise<IteratorResult<BackendEvent>> => {
        if (this.queue.length > 0) return Promise.resolve({ value: this.queue.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.wake = () => {
            if (this.queue.length > 0) resolve({ value: this.queue.shift()!, done: false });
            else if (this.closed) resolve({ value: undefined, done: true });
          };
        });
      },
    };
  }
}

function fixture(tasks: Task[], outcomes: Record<string, WorkerOutcome | null> = {}): Fixture {
  const logs: string[] = [];
  const persisted: Array<{ taskId: string; outcome: WorkerOutcome | null }> = [];
  const events = new PushEvents();
  let taskState = new Map(tasks.map((t) => [t.id, { ...t }]));

  const waiterResolvers = new Map<string, (r: WaiterResult) => void>();

  const deps: WatchDeps = {
    // Real 1ms timers: a pure-microtask sleep would starve the event loop
    // in the reconnect spin path and hang the test runner.
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    runningTasks: () => [...taskState.values()].filter(
      (t) => (t.status === "running" || t.status === "starting") && t.sessionId && t.agentPaneId,
    ),
    loadTask: (id) => taskState.get(id),
    taskBySession: (sessionId) =>
      [...taskState.values()].find((t) => t.sessionId === sessionId),
    recordCompletion: (taskId) => {
      const t = taskState.get(taskId);
      if (!t || (t.status !== "running" && t.status !== "starting")) {
        return { applied: false, outcome: null }; // duplicate/stale
      }
      t.status = "stopped";
      const outcome = outcomes[taskId] ?? null;
      persisted.push({ taskId, outcome });
      return { applied: true, outcome };
    },
    events: () => events,
    spawnWaiter: (task) =>
      new Promise<WaiterResult>((resolve) => {
        waiterResolvers.set(task.id, resolve);
      }),
    log: (line) => logs.push(line),
  };

  return {
    logs,
    persisted,
    events,
    deps,
    resolveWaiter: (taskId: string, result: WaiterResult) => {
      waiterResolvers.get(taskId)?.(result);
      waiterResolvers.delete(taskId);
    },
    setTask: (t: Task) => taskState.set(t.id, { ...t }),
    getTask: (id: string) => taskState.get(id),
  };
}

interface FixtureExtras {
  resolveWaiter(taskId: string, result: WaiterResult): void;
  setTask(t: Task): void;
  getTask(id: string): Task | undefined;
}

function runningTask(id: string): Task {
  return {
    id,
    branch: `fader/${id}`,
    worktree: `/tmp/wt-${id}`,
    base: "main",
    status: "running",
    createdAt: new Date().toISOString(),
    sessionId: `session:${id}`,
    agentPaneId: `block:${id}`,
  };
}

async function runEngineTick(fix: Fixture & FixtureExtras, events: BackendEvent[]): Promise<void> {
  // run one engine loop pass: feed events, let microtasks settle
  for (const ev of events) fix.events.push(ev);
  await new Promise((r) => setTimeout(r, 10));
}

test("watch: normal worker completion → transition + outcome printed once", async () => {
  const fix = fixture([runningTask("a")], {
    a: { status: "completed", exitCode: 0, toolErrorCount: 0, malformedLines: 0, unknownEvents: 0 },
  });
  const done = runWatch(fix.deps, { shouldStop: () => fix.logs.some((l) => l.includes("task a")) });
  await runEngineTick(fix, []);
  fix.resolveWaiter("a", { exitCode: 0 });
  await new Promise((r) => setTimeout(r, 20));
  fix.events.close();
  await done;
  assert.equal(fix.persisted.length, 1);
  assert.ok(fix.logs.some((l) => l.includes("task a") && l.includes("completed")));
});

test("watch: worker failure → failed outcome from event log (Rex exit ignored as authority)", async () => {
  const fix = fixture([runningTask("b")], {
    b: { status: "failed", reason: "400: boom", exitCode: 0, toolErrorCount: 0, malformedLines: 0, unknownEvents: 0 },
  });
  const done = runWatch(fix.deps, { shouldStop: () => fix.logs.some((l) => l.includes("task b")) });
  await runEngineTick(fix, []);
  // rex wait reported exit 0 — the classifier still says failed (events authority).
  fix.resolveWaiter("b", { exitCode: 0 });
  await new Promise((r) => setTimeout(r, 20));
  fix.events.close();
  await done;
  assert.equal(fix.persisted[0]!.outcome?.status, "failed");
  assert.ok(fix.logs.some((l) => l.includes("failed") && l.includes("400: boom")));
});

test("watch: interruption → interrupted", async () => {
  const fix = fixture([runningTask("c")], {
    c: { status: "interrupted", exitCode: 130, toolErrorCount: 0, malformedLines: 0, unknownEvents: 0 },
  });
  const done = runWatch(fix.deps, { shouldStop: () => fix.logs.some((l) => l.includes("task c")) });
  await runEngineTick(fix, []);
  fix.resolveWaiter("c", { exitCode: 130 });
  await new Promise((r) => setTimeout(r, 20));
  fix.events.close();
  await done;
  assert.ok(fix.logs.some((l) => l.includes("interrupted")));
});

test("watch: multiple concurrent workers, out-of-order completion", async () => {
  const fix = fixture(
    [runningTask("w1"), runningTask("w2"), runningTask("w3")],
    {
      w1: { status: "completed", exitCode: 0, toolErrorCount: 0, malformedLines: 0, unknownEvents: 0 },
      w2: { status: "failed", exitCode: 0, toolErrorCount: 0, malformedLines: 0, unknownEvents: 0 },
      w3: { status: "completed", exitCode: 0, toolErrorCount: 0, malformedLines: 0, unknownEvents: 0 },
    },
  );
  const done = runWatch(fix.deps, {
    shouldStop: () => fix.persisted.length >= 3,
  });
  await runEngineTick(fix, []);
  fix.resolveWaiter("w2", { exitCode: 0 }); // out of order
  await new Promise((r) => setTimeout(r, 15));
  fix.resolveWaiter("w3", { exitCode: 0 });
  fix.resolveWaiter("w1", { exitCode: 0 });
  await new Promise((r) => setTimeout(r, 15));
  fix.events.close();
  await done;
  assert.equal(fix.persisted.length, 3);
  assert.deepEqual(fix.persisted.map((p) => p.taskId).sort(), ["w1", "w2", "w3"]);
});

test("watch: duplicate waiter results are idempotent (no double persist/print)", async () => {
  const task = runningTask("d");
  const fix = fixture([task], {
    d: { status: "completed", exitCode: 0, toolErrorCount: 0, malformedLines: 0, unknownEvents: 0 },
  });
  let stop = false;
  const done = runWatch(fix.deps, { shouldStop: () => stop });
  await runEngineTick(fix, []);
  fix.resolveWaiter("d", { exitCode: 0 });
  await new Promise((r) => setTimeout(r, 20));
  // Simulate a stale duplicate: task is already stopped in the engine's view.
  const t = fix.getTask("d")!;
  t.status = "stopped";
  fix.setTask(t);
  // A second waiter result for the same task (e.g. respawned waiter attached
  // to the already-exited block) must be a no-op.
  await runEngineTick(fix, []); // reseed — task no longer running → no new waiter
  assert.equal(fix.persisted.filter((p) => p.taskId === "d").length, 1);
  stop = true;
  fix.events.close();
  await done;
});

test("watch: listener disconnect → single reconnect notice, backoff sequence", async () => {
  const fix = fixture([], {});
  const sleeps: number[] = [];
  // Must still yield to the macrotask queue — a pure-microtask sleep in the
  // reconnect loop starves the event loop and hangs the runner.
  fix.deps.sleep = async (ms) => {
    sleeps.push(ms);
    await new Promise((r) => setTimeout(r, Math.min(ms, 5)));
  };
  let stop = false;
  const done = runWatch(fix.deps, { shouldStop: () => stop });
  try {
    // First stream ends (disconnect #1).
    fix.events.close();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(fix.logs.some((l) => l.includes("reconnecting")));
    assert.equal(fix.logs.filter((l) => l.includes("reconnecting")).length, 1, "one notice per drop");
    // The engine keeps looping against the closed stream; the backoff
    // sequence grows 1000, 2000, … (instant stream end, real 5ms sleeps).
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(sleeps.slice(0, 2), [1000, 2000], "backoff escalates");
    assert.ok(sleeps.every((ms, i) => i === 0 || ms >= sleeps[i - 1]!), "non-decreasing");
  } finally {
    stop = true;
    fix.events.close();
    await done;
  }
});

test("watch: waiter death (server restart) → respawned on reseed", async () => {
  const task = runningTask("e");
  const fix = fixture([task], {});
  let spawnCount = 0;
  let failFirst = true;
  fix.deps.spawnWaiter = (t) => {
    spawnCount++;
    if (failFirst) {
      failFirst = false;
      return Promise.resolve({ exitCode: null, failed: true }); // died with the server
    }
    return new Promise<WaiterResult>((resolve) => {
      waiterMap.set(t.id, resolve);
    });
  };
  const waiterMap = new Map<string, (r: WaiterResult) => void>();
  let stop = false;
  const done = runWatch(fix.deps, { shouldStop: () => stop });
  await runEngineTick(fix, []);
  // An event arrives (e.g. session_view_changed) → reseed → waiter respawned.
  fix.events.push({ type: "session_event", payload: { session_id: "session:e", event: { type: "session_view_changed" } } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(spawnCount, 2, "failed waiter respawned on next seed");
  stop = true;
  fix.events.close();
  await done;
});

test("watch: missed events — waiter attaches to already-exited worker (late attach)", async () => {
  // rex wait on an already-exited block returns the last exit immediately;
  // model that: waiter resolves instantly.
  const task = runningTask("f");
  task.status = "running";
  const fix = fixture([task], {
    f: { status: "completed", exitCode: 0, toolErrorCount: 0, malformedLines: 0, unknownEvents: 0 },
  });
  fix.deps.spawnWaiter = () => Promise.resolve({ exitCode: 0 }); // immediate
  const done = runWatch(fix.deps, { shouldStop: () => fix.logs.some((l) => l.includes("task f")) });
  await new Promise((r) => setTimeout(r, 20));
  fix.events.close();
  await done;
  assert.equal(fix.persisted.length, 1);
  assert.equal(fix.persisted[0]!.outcome?.status, "completed");
});

test("watch: session_created for fader-* sessions is announced; noise events filtered", async () => {
  const fix = fixture([], {});
  let stop = false;
  const done = runWatch(fix.deps, { shouldStop: () => stop });
  await runEngineTick(fix, [
    { type: "session_created", payload: { session: { session_id: "session:new", label: "fader-newtask" } } },
    { type: "session_event", payload: { session_id: "s", event: { type: "block_owner_changed" } } },
    { type: "session_event", payload: { session_id: "s", event: { type: "client_connected" } } },
    { type: "session_created", payload: { session: { session_id: "session:man", label: "manual-session" } } },
  ]);
  assert.ok(fix.logs.some((l) => l.includes("session created: fader-newtask")));
  assert.equal(fix.logs.filter((l) => l.includes("session created")).length, 1, "non-fader labels filtered");
  assert.equal(fix.logs.filter((l) => l.includes("block_owner") || l.includes("client_")).length, 0, "noise not printed");
  stop = true;
  fix.events.close();
  await done;
});

// --- poll fallback ----------------------------------------------------------

test("pollUntilExit: detects exit, timeout, and gone states", async () => {
  const task = runningTask("p");
  let calls = 0;
  const exited = await pollUntilExit(task, 10, {
    processState: async () => {
      calls++;
      return calls >= 2 ? { reachable: true, running: false, lastExit: 0 } : { reachable: true, running: true };
    },
    sleep: () => Promise.resolve(),
    now: () => Date.now(),
  });
  assert.deepEqual(exited, { kind: "exited", exitCode: 0 });

  const timedOut = await pollUntilExit(task, 0.001, {
    processState: async () => ({ reachable: true, running: true }),
    sleep: () => Promise.resolve(),
    now: () => Date.now(),
  });
  assert.equal(timedOut.kind, "timeout");

  const gone = await pollUntilExit(task, 10, {
    processState: async () => ({ reachable: false, running: false }),
    sleep: () => Promise.resolve(),
    now: () => Date.now(),
  });
  assert.equal(gone.kind, "gone");
});
