import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PauseClock,
  clearHumanInputFiles,
  readHumanInputAnswer,
  readHumanInputRequest,
  writeHumanInputAnswer,
  type HumanInputRequest,
} from "../src/lib/human-input.ts";
import { registerAskHumanTool } from "../src/lib/human-input-tool.ts";
import {
  deliverHumanInputAnswer,
  markTaskNeedsInput,
} from "../src/lib/needs-input.ts";
import {
  findTask,
  projectKey,
  upsertTask,
  type Task,
} from "../src/lib/state.ts";

interface Fixture {
  repoRoot: string;
  runDir: string;
  task: Task;
}

function fixture(slug = "fix-login"): Fixture {
  const root = mkdtempSync(join(tmpdir(), "fader-human-input-"));
  process.env["FADER_STATE_ROOT"] = root;
  const repoRoot = join(root, "repo");
  mkdirSync(repoRoot, { recursive: true });
  const runDir = join(root, "projects", projectKey(repoRoot), "workers", slug, "run-1");
  mkdirSync(runDir, { recursive: true });
  const task: Task = {
    id: slug,
    branch: `fader/${slug}`,
    worktree: join(root, `${slug}.worktree`),
    base: "main",
    status: "running",
    createdAt: "2026-01-01T00:00:00.000Z",
    sessionId: "session-1",
    agentPaneId: "pane-1",
    workers: [{ dir: runDir, startedAt: "2026-01-01T00:00:00.000Z", role: "implementation" }],
  };
  upsertTask(repoRoot, task);
  return { repoRoot, runDir, task };
}

function request(overrides: Partial<HumanInputRequest> = {}): HumanInputRequest {
  return {
    requestId: "req-1",
    taskId: "fix-login",
    question: "Keep the legacy response field or migrate every caller now?",
    context: "The API is public but only two in-repo callers exist.",
    options: ["Keep the legacy field", "Migrate all callers"],
    askedAt: "2026-01-01T00:05:00.000Z",
    ...overrides,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForRequest(runDir: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (readHumanInputRequest(runDir)) return;
    await sleep(10);
  }
  throw new Error("ask_human did not write its request");
}

test("needs_input transition persists the pending question and status atomically", () => {
  const { repoRoot, runDir } = fixture();
  const updated = markTaskNeedsInput(repoRoot, "fix-login", request(), runDir, "implementation");
  assert.ok(updated);
  assert.equal(updated!.status, "needs_input");

  const stored = findTask(repoRoot, "fix-login")!;
  assert.equal(stored.status, "needs_input");
  assert.equal(stored.needsInput?.requestId, "req-1");
  assert.equal(stored.needsInput?.question, request().question);
  assert.deepEqual(stored.needsInput?.options, request().options);
  assert.equal(stored.needsInput?.runDir, runDir);
  assert.equal(stored.needsInput?.role, "implementation");
});

test("PauseClock excludes a human wait from monitoring/stall time", () => {
  let now = 1_000;
  const clock = new PauseClock(() => now);
  now = 3_000;
  assert.equal(clock.elapsed(1_000), 2_000);

  assert.equal(clock.pause(), true);
  assert.equal(clock.paused, true);
  now = 13_000; // ten minutes pass while the worker is blocked
  assert.equal(clock.elapsed(1_000), 2_000, "paused time must not accrue");

  const pausedFor = clock.resume();
  assert.equal(pausedFor, 10_000);
  assert.equal(clock.paused, false);
  now = 16_000;
  assert.equal(clock.elapsed(1_000), 5_000);
  assert.equal(clock.pause(), true);
  assert.equal(clock.pause(), false, "double pause is a no-op");
  assert.equal(clock.resume(), 0, "resume without a pause is a no-op");
});

test("answer delivery writes the matching answer, clears needsInput and resumes", () => {
  const { repoRoot, runDir } = fixture();
  markTaskNeedsInput(repoRoot, "fix-login", request(), runDir);

  const delivered = deliverHumanInputAnswer(repoRoot, "fix-login", "Keep the legacy field");
  assert.ok(delivered);
  assert.equal(delivered!.runDir, runDir);

  const answer = readHumanInputAnswer(runDir, "req-1");
  assert.ok(answer);
  assert.equal(answer!.response, "Keep the legacy field");
  assert.equal(answer!.requestId, "req-1");

  const stored = findTask(repoRoot, "fix-login")!;
  assert.equal(stored.status, "running");
  assert.equal(stored.needsInput, undefined);
  assert.equal(stored.workers?.[0]?.dir, runDir, "worker run record is untouched");
});

test("ask_human blocks until an answer, then returns it as the tool result", async () => {
  const { runDir } = fixture("ask-human");
  const logs: Array<Record<string, unknown>> = [];
  let tool: {
    name: string;
    execute(
      id: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<{ content: Array<{ text: string }>; details: Record<string, unknown>; isError?: boolean }>;
  } | null = null;
  registerAskHumanTool(
    { registerTool: (registered) => { tool = registered as typeof tool; } },
    {
      runDir,
      taskId: "ask-human",
      log: (entry) => logs.push(entry),
      pollIntervalMs: 20,
      requestId: () => "req-blocking",
    },
  );
  assert.ok(tool);
  assert.equal(tool!.name, "ask_human");

  const pending = tool!.execute("call-1", {
    question: "Which branch should carry the migration?",
    context: "Two release branches are open.",
    options: ["main", "release/2.1"],
  });

  await waitForRequest(runDir);
  const written = readHumanInputRequest(runDir)!;
  assert.equal(written.requestId, "req-blocking");
  assert.equal(written.question, "Which branch should carry the migration?");
  assert.deepEqual(written.options, ["main", "release/2.1"]);
  assert.ok(logs.some((entry) => entry["type"] === "human-input-requested"));

  // The answer file is written by fader answer (or the equivalent delivery);
  // the blocked promise resolves only after it appears.
  writeHumanInputAnswer(runDir, {
    requestId: "req-blocking",
    response: "release/2.1",
    answeredAt: "2026-01-01T00:06:00.000Z",
  });
  const result = await pending;
  assert.equal(result.isError, undefined);
  assert.match(result.content[0]!.text, /The developer answered:/);
  assert.match(result.content[0]!.text, /release\/2\.1/);
  assert.equal(result.details["requestId"], "req-blocking");
  assert.equal(readHumanInputRequest(runDir), null, "IPC files are cleaned after delivery");
  assert.equal(readHumanInputAnswer(runDir, "req-blocking"), null);
  assert.ok(logs.some((entry) => entry["type"] === "human-input-answered"));
});

test("ask_human abort cleans the request and returns a cancellation error", async () => {
  const { runDir } = fixture("ask-abort");
  let tool: {
    execute(
      id: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  } | null = null;
  registerAskHumanTool(
    { registerTool: (registered) => { tool = registered as typeof tool; } },
    { runDir, taskId: "ask-abort", pollIntervalMs: 20 },
  );
  const controller = new AbortController();
  const pending = tool!.execute("call-2", { question: "Proceed?" }, controller.signal);
  await waitForRequest(runDir);
  controller.abort();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /cancelled/);
  assert.equal(readHumanInputRequest(runDir), null);
  clearHumanInputFiles(runDir); // idempotent
});
