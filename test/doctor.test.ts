import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcile, type ReconcileSnapshot, type ReconcileResult } from "../src/lib/reconcile.ts";
import { projectKey, type Task } from "../src/lib/state.ts";
import { RUN_SH } from "../src/lib/workers/store.ts";

// State root per test; reconcile reads all projects under it.
const roots: string[] = [];
function newStateRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "fader-doctor-test-"));
  process.env.FADER_STATE_ROOT = root;
  roots.push(root);
  return root;
}

const SERVER_UP = { serverAvailable: true };
const SERVER_DOWN = { serverAvailable: false };

function snapshot(opts: {
  serverAvailable: boolean;
  sessions?: Array<{ sessionId: string; label: string }>;
  alive?: string[]; // session ids that exist
  running?: string[]; // "sessionId/paneId" pairs with a live agent
}): ReconcileSnapshot {
  const alive = new Set(opts.alive ?? []);
  const running = new Set(opts.running ?? []);
  return {
    available: () => opts.serverAvailable,
    sessionAlive: async (_kind, id) => alive.has(id),
    agentRunning: async (_kind, sessionId, paneId) => {
      const key = `${sessionId}/${paneId}`;
      if (!alive.has(sessionId)) return null;
      if (!running.has(key)) return null; // inspection "failed" unless explicitly listed
      return running.has(key);
    },
    sessions: async () => (opts.sessions ?? []).map((s) => ({ ...s, backend: "rex" as const })),
  };
}

function seedProject(root: string, repoName: string, repoRoot: string, tasks: Task[]): string {
  const dir = join(root, "projects", projectKey(repoRoot));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "tasks.json"),
    JSON.stringify({ version: 3, repoRoot, tasks }, null, 2),
  );
  // Materialize the fake worktrees so worktree checks don't add noise.
  for (const t of tasks) {
    for (const r of t.repos ?? [{ repoRoot, worktree: t.worktree, branch: t.branch }]) {
      mkdirSync(r.worktree, { recursive: true });
    }
  }
  return dir;
}

function baseTask(id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    branch: `fader/${id}`,
    worktree: `/tmp/doctor-wt-${id}`,
    base: "main",
    status: "running",
    createdAt: new Date().toISOString(),
    ...extra,
  };
}

function problemsOf(r: ReconcileResult, scope?: string) {
  return r.problems.filter((p) => !scope || p.scope === scope);
}

// 1. orphan Rex session: identified, explained, never killed
test("orphan rex session: reported with kill command, not killed", async () => {
  const root = newStateRoot();
  const repo = join(root, "repo");
  seedProject(root, "repo", repo, [baseTask("mine", { rexSessionId: "session:aaa" })]);
  const snap = snapshot({
    ...SERVER_UP,
    sessions: [
      { sessionId: "session:aaa", label: "fader-mine" },
      { sessionId: "session:orphan", label: "fader-smoke" },
    ],
    alive: ["session:aaa", "session:orphan"],
    running: ["session:aaa/block:1"],
  });
  const r = await reconcile({ fix: true, snapshot: snap });
  const orphans = r.problems.filter((p) => p.message.includes("orphan session"));
  assert.equal(orphans.length, 1);
  assert.match(orphans[0]!.message, /fader-smoke/);
  assert.match(orphans[0]!.message, /rex kill session:orphan/);
  assert.equal(orphans[0]!.fix, undefined, "orphans are report-only: no fix action");
  assert.notEqual(orphans[0]!.fixed, true, "orphans are never auto-fixed");
  // "non-fader" sessions are invisible to the tool
  assert.equal(r.problems.filter((p) => p.message.includes("untracked")).length, 0);
});

// 2. missing rex session + no worker evidence: running -> stopped (neutral)
test("missing rex session: running becomes stopped, explained as neutral", async () => {
  const root = newStateRoot();
  const repo = join(root, "repo");
  seedProject(root, "repo", repo, [baseTask("t", { rexSessionId: "session:gone" })]);
  const snap = snapshot({ ...SERVER_UP, sessions: [], alive: [] });
  const reportOnly = await reconcile({ fix: false, snapshot: snap });
  assert.ok(reportOnly.problems.some((p) => p.message.includes("is gone")));
  const r = await reconcile({ fix: true, snapshot: snap });
  const sessionProblem = r.problems.find((p) => p.message.includes("is gone"));
  assert.ok(sessionProblem?.fixed);
  const tasks = JSON.parse(readFileSync(join(root, "projects", projectKey(repo), "tasks.json"), "utf8")) as { tasks: Task[] };
  assert.equal(tasks.tasks[0]!.status, "stopped");
});

// 3. rex server unavailable: distinct from missing, no repairs
test("rex server unavailable: session checks skipped, reported distinctly", async () => {
  const root = newStateRoot();
  const repo = join(root, "repo");
  seedProject(root, "repo", repo, [baseTask("t", { rexSessionId: "session:x" })]);
  const r = await reconcile({ fix: true, snapshot: snapshot(SERVER_DOWN) });
  const server = problemsOf(r, "server");
  assert.equal(server.length, 1);
  assert.match(server[0]!.message, /NOT evidence/);
  assert.equal(r.problems.filter((p) => p.message.includes("is gone")).length, 0);
  assert.equal(r.fixedCount, 0, "no repairs when the server is down");
  const tasks = JSON.parse(readFileSync(join(root, "projects", projectKey(repo), "tasks.json"), "utf8")) as { tasks: Task[] };
  assert.equal(tasks.tasks[0]!.status, "running", "task untouched");
});

// 4. worker completed but task still running
test("worker completed but task running: outcome derived from events", async () => {
  const root = newStateRoot();
  const repo = join(root, "repo");
  const task = baseTask("t", { rexSessionId: "session:s", agentBlockId: "block:b" });
  const dir = seedProject(root, "repo", repo, [task]);
  const workerDir = join(root, "workers", "t", "run-1");
  mkdirSync(workerDir, { recursive: true });
  writeFileSync(join(workerDir, "events.jsonl"), [
    '{"type":"session","version":3,"id":"pisess-1","cwd":"/x"}',
    '{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"stop"}}',
    '{"type":"agent_settled","aborted":false}',
    "",
  ].join("\n"));
  writeFileSync(join(workerDir, "exit-code"), "0");
  task.workers = [{ dir: workerDir, startedAt: new Date().toISOString() }];
  seedProject(root, "repo", repo, [task]);

  const snap2: ReconcileSnapshot = {
    available: () => true,
    sessionAlive: async (_kind, id) => id === "session:s",
    agentRunning: async () => false,
    sessions: async () => [],
  };
  const r = await reconcile({ fix: true, snapshot: snap2 });
  const fixed = r.problems.find((p) => p.fixed);
  assert.ok(fixed);
  assert.match(fixed.message, /completed/);
  const saved = JSON.parse(readFileSync(join(dir, "tasks.json"), "utf8")) as { tasks: Task[] };
  assert.equal(saved.tasks[0]!.status, "stopped");
  assert.equal(saved.tasks[0]!.workers?.[0]?.outcome, "completed");
  assert.equal(saved.tasks[0]!.workers?.[0]?.piSessionId, "pisess-1");
});

// 5. worker failed but task still running
test("worker failed but task running: agent exited, outcome failed recorded", async () => {
  const root = newStateRoot();
  const repo = join(root, "repo");
  const task = baseTask("t", { rexSessionId: "session:s", agentBlockId: "block:b" });
  const dir = seedProject(root, "repo", repo, [task]);
  const workerDir = join(root, "workers", "t", "run-1");
  mkdirSync(workerDir, { recursive: true });
  writeFileSync(join(workerDir, "events.jsonl"), [
    '{"type":"session","version":3,"id":"pisess-2","cwd":"/x"}',
    '{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"400: boom"}}',
    '{"type":"agent_settled","aborted":false}',
    "",
  ].join("\n"));
  writeFileSync(join(workerDir, "exit-code"), "0");
  task.workers = [{ dir: workerDir, startedAt: new Date().toISOString() }];
  seedProject(root, "repo", repo, [task]);

  const snap = snapshot({ ...SERVER_UP, alive: ["session:s"], running: [] });
  // agentRunning returns null unless listed; list it as not running:
  const snap2: ReconcileSnapshot = {
    available: () => true,
    sessionAlive: async (_kind, id) => id === "session:s",
    agentRunning: async () => false,
    sessions: async () => [],
  };
  void snap;
  const r = await reconcile({ fix: true, snapshot: snap2 });
  const fixed = r.problems.find((p) => p.fixed);
  assert.ok(fixed);
  assert.match(fixed.message, /failed/);
  const saved = JSON.parse(readFileSync(join(dir, "tasks.json"), "utf8")) as { tasks: Task[] };
  assert.equal(saved.tasks[0]!.status, "stopped");
  assert.equal(saved.tasks[0]!.workers?.[0]?.outcome, "failed");
  assert.equal(saved.tasks[0]!.workers?.[0]?.piSessionId, "pisess-2");
});

// 6. missing worker log
test("missing worker log: reported, no outcome evidence, no fix", async () => {
  const root = newStateRoot();
  const repo = join(root, "repo");
  const task = baseTask("t", {
    rexSessionId: "session:s",
    agentBlockId: "block:b",
    workers: [{ dir: join(root, "workers", "t", "vanished"), startedAt: new Date().toISOString() }],
  });
  seedProject(root, "repo", repo, [task]);
  const snap2: ReconcileSnapshot = {
    available: () => true,
    sessionAlive: async () => true,
    agentRunning: async () => false,
    sessions: async () => [],
  };
  const r = await reconcile({ fix: true, snapshot: snap2 });
  assert.ok(r.problems.some((p) => p.message.includes("worker log missing")));
  assert.equal(r.problems.filter((p) => p.message.includes("worker log missing") && p.fixed).length, 0);
});

// 7. incomplete worker log (no terminal event)
test("incomplete worker log: unknown outcome, explained, no optimistic completion", async () => {
  const root = newStateRoot();
  const repo = join(root, "repo");
  const workerDir = join(root, "workers", "t", "run-1");
  mkdirSync(workerDir, { recursive: true });
  writeFileSync(join(workerDir, "events.jsonl"), [
    '{"type":"session","version":3,"id":"pisess-3","cwd":"/x"}',
    '{"type":"tool_execution_start","toolCallId":"c1","toolName":"bash","args":{}}',
    "",
  ].join("\n"));
  writeFileSync(join(workerDir, "exit-code"), "0");
  const task = baseTask("t", {
    rexSessionId: "session:s",
    agentBlockId: "block:b",
    workers: [{ dir: workerDir, startedAt: new Date().toISOString() }],
  });
  const dir = seedProject(root, "repo", repo, [task]);
  const snap2: ReconcileSnapshot = {
    available: () => true,
    sessionAlive: async () => true,
    agentRunning: async () => false,
    sessions: async () => [],
  };
  const r = await reconcile({ fix: true, snapshot: snap2 });
  const fixed = r.problems.find((p) => p.fixed);
  assert.ok(fixed);
  assert.match(fixed.message, /unknown/);
  const saved = JSON.parse(readFileSync(join(dir, "tasks.json"), "utf8")) as { tasks: Task[] };
  assert.equal(saved.tasks[0]!.workers?.[0]?.outcome, undefined, "unknown outcome is NOT recorded as terminal");
});

// 8. conflicting state/event evidence: reported, not repaired
test("conflicting evidence: process inspection failure is not treated as stopped", async () => {
  const root = newStateRoot();
  const repo = join(root, "repo");
  const task = baseTask("t", { rexSessionId: "session:s", agentBlockId: "block:b" });
  seedProject(root, "repo", repo, [task]);
  const snap = snapshot({ ...SERVER_UP, alive: ["session:s"], running: [] });
  const r = await reconcile({ fix: true, snapshot: snap });
  assert.ok(r.problems.some((p) => p.message.includes("inspection failed") && p.message.includes("unknown")));
  assert.equal(r.fixedCount, 0, "inspection failure must not trigger repairs");
});

// 9. crash points: starting without session -> new
test("crash during launch (starting, no session id): reset to new", async () => {
  const root = newStateRoot();
  const repo = join(root, "repo");
  const dir = seedProject(root, "repo", repo, [baseTask("t", { status: "starting" })]);
  const snap = snapshot({ ...SERVER_UP, sessions: [{ sessionId: "session:orphan", label: "fader-t" }], alive: ["session:orphan"] });
  const r = await reconcile({ fix: true, snapshot: snap });
  const fixed = r.problems.find((p) => p.fixed);
  assert.ok(fixed);
  assert.match(fixed.message, /crashed during launch|starting/);
  const saved = JSON.parse(readFileSync(join(dir, "tasks.json"), "utf8")) as { tasks: Task[] };
  assert.equal(saved.tasks[0]!.status, "new");
  // The matching orphan session (created just before the crash) is reported, not killed.
  assert.ok(r.problems.some((p) => p.message.includes("orphan session") && p.message.includes("fader-t")));
});

// 10. safe vs unsafe repairs: merged tasks untouched
test("merged tasks are never mutated by --fix", async () => {
  const root = newStateRoot();
  const repo = join(root, "repo");
  const dir = seedProject(root, "repo", repo, [
    baseTask("t", { status: "merged", rexSessionId: "session:gone" }),
  ]);
  const snap = snapshot({ ...SERVER_UP, sessions: [], alive: [] });
  const r = await reconcile({ fix: true, snapshot: snap });
  assert.equal(r.fixedCount, 0);
  const saved = JSON.parse(readFileSync(join(dir, "tasks.json"), "utf8")) as { tasks: Task[] };
  assert.equal(saved.tasks[0]!.status, "merged");
});

// 11. corrupt state file is reported by doctor, not silently skipped
test("corrupt state file surfaces in doctor output", async () => {
  const root = newStateRoot();
  const dir = join(root, "projects", "broken-abc");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tasks.json"), "{not json");
  const r = await reconcile({ fix: false, snapshot: snapshot(SERVER_UP) });
  assert.ok(r.problems.some((p) => p.scope === "state" && p.message.includes("corrupt")));
  assert.equal(r.fixedCount, 0);
});

// 12. run.sh exists and is well-formed (creation-consistency smoke)
test("generated run.sh preserves pi exit code through tee", () => {
  assert.match(RUN_SH, /PIPESTATUS\[0\]/);
  assert.match(RUN_SH, /tee "\$2"/);
  assert.match(RUN_SH, /-- "\$6"/);
  void existsSync;
});

// 13. orphaned test-runner processes: reported by default, killed only opt-in
const ORPHAN_JEST = { pid: 4242, ppid: 1, command: "node ./node_modules/.bin/jest --runInBand" };
const ORPHAN_WORKER = { pid: 4243, ppid: 4242, command: "node /repo/node_modules/jest-worker/build/processChild.js" };
const OWNED_JEST = {
  pid: 4244,
  ppid: 10,
  command: "node /repo/node_modules/.bin/jest --runInBand",
};
const PI_PROC = { pid: 10, ppid: 1, command: "node /opt/homebrew/bin/pi -e ext.ts --mode json" };

function runnerSeap(killed: number[] = []) {
  return {
    list: async () => [ORPHAN_JEST, ORPHAN_WORKER, OWNED_JEST, PI_PROC],
    kill: async (pids: number[]) => {
      killed.push(...pids);
      return { killed: pids.length, survived: [] };
    },
  };
}

test("doctor: orphaned runners reported (owned runner never flagged), kill is opt-in", async () => {
  newStateRoot();
  const killed: number[] = [];
  const r = await reconcile({ fix: false, snapshot: snapshot(SERVER_UP), runners: runnerSeap(killed) });
  const runnerProblems = r.problems.filter((p) => p.scope === "process");
  assert.equal(runnerProblems.length, 2); // jest + its worker child; 4244 owned by pi
  assert.ok(runnerProblems.every((p) => p.message.includes("no agent ancestor")));
  assert.deepEqual(killed, []); // report-only: nothing was killed
  assert.ok(runnerProblems.every((p) => !p.fixed));
});

test("doctor: --kill-runners terminates orphans and records the fix", async () => {
  newStateRoot();
  const killed: number[] = [];
  const r = await reconcile({
    fix: false,
    killRunners: true,
    snapshot: snapshot(SERVER_UP),
    runners: runnerSeap(killed),
  });
  assert.deepEqual(killed.sort(), [4242, 4243]);
  const fixed = r.problems.filter((p) => p.scope === "process" && p.fixed);
  assert.equal(fixed.length, 2);
  assert.equal(r.fixedCount, 2);
});
