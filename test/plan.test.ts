import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { approveTask, approvedPrompt, extractPlan, finalizePlan, PLANNING_INSTRUCTION } from "../src/lib/plan.ts";
import { findTask, planPath, upsertTask, type Task } from "../src/lib/state.ts";
import { resolveProfile } from "../src/lib/profile.ts";
import { cmdApprove } from "../src/commands/approve.ts";
import { cmdSpawn } from "../src/commands/spawn.ts";
import type { Config } from "../src/lib/config.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Real-path tmp repo with one commit (macOS tmpdir() is under /var, a
 *  symlink to /private/var — git resolves it, and state keys must match). */
function initRepo(parent: string, name: string): string {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  const root = realpathSync(path);
  git(root, ["init", "-q", "-b", "main"]);
  writeFileSync(join(root, "f.js"), "x\n");
  git(root, ["add", "."]);
  git(root, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"]);
  return root;
}

function planTask(id: string, repoRoot: string, status: Task["status"], prompt?: string): Task {
  return {
    id,
    branch: `fader/${id}`,
    worktree: join(repoRoot, ".worktrees", id),
    base: "main",
    status,
    createdAt: "2026-01-01T00:00:00.000Z",
    plan: { file: planPath(repoRoot, id) },
    workers: prompt
      ? [
          {
            dir: join(stateRootDir(), "run"),
            startedAt: "2026-01-01T00:00:00.000Z",
            role: "implementation",
            prompt,
            planOf: planPath(repoRoot, id),
          },
        ]
      : [],
  };
}

function stateRootDir(): string {
  return process.env.FADER_STATE_ROOT!;
}

/**
 * A captured (trimmed) pi event stream: narration, a tool call, then the
 * final assistant response — the plan. extractPlan must return only the
 * last assistant message (joining all messages would corrupt a
 * multi-paragraph plan).
 */
const PLAN_TEXT =
  "## Files to touch\n\n- src/a.ts\n\n## Key invariants\n\n- ids are stable\n\n## Edge cases\n\n- empty input\n\n## Risk notes\n\n- touches auth";

function eventsWithPlan(finalMessage: string): string {
  return (
    [
      JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/tmp/x" }),
      JSON.stringify({ type: "agent_start" }),
      JSON.stringify({ type: "message_start", message: { role: "system", content: "" } }),
      JSON.stringify({ type: "message_end", message: { role: "system", content: "" } }),
      JSON.stringify({ type: "message_start", message: { role: "assistant", content: [] } }),
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Looking at the code first..." }] } }),
      JSON.stringify({ type: "tool_execution_start", toolCallId: "t1", command: "cat src/a.ts" }),
      JSON.stringify({ type: "tool_execution_end", toolCallId: "t1", isError: false }),
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: finalMessage }] } }),
      JSON.stringify({ type: "turn_end", message: { stopReason: "stop" } }),
      JSON.stringify({ type: "agent_settled", aborted: false }),
      "",
    ].join("\n")
  );
}

/** Capture console.log (info()) while running fn; restores afterwards. */
async function captureLog(fn: () => Promise<void>): Promise<string[]> {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (msg) => logs.push(String(msg));
  try {
    await fn();
  } finally {
    console.log = origLog;
  }
  return logs;
}

/** Stub process.exit + capture console.error so fail() throws instead of
 *  killing the test runner, keeping the failure message inspectable. */
function stubExit(): { restore(): void; errors(): string[] } {
  const orig = process.exit;
  const origErr = console.error;
  const errs: string[] = [];
  console.error = (msg) => errs.push(String(msg));
  (process as unknown as { exit: unknown }).exit = (c?: number) => {
    throw new Error(`process.exit(${c})`);
  };
  return {
    restore: () => {
      process.exit = orig;
      console.error = origErr;
    },
    errors: () => errs,
  };
}

async function expectFail(fn: () => Promise<void>, message: string | RegExp, errors: string[]): Promise<void> {
  await assert.rejects(fn, /process\.exit\(1\)/);
  const out = errors.join("\n");
  if (typeof message === "string") assert.ok(out.includes(message), out);
  else assert.match(out, message, out);
}

// --- extractPlan: the plan is the worker's last assistant message -----------

test("extractPlan: returns the last assistant message verbatim, ignoring narration and tool events", () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-extract-"));
  try {
    const eventsPath = join(dir, "events.jsonl");
    writeFileSync(eventsPath, eventsWithPlan(PLAN_TEXT));
    assert.equal(extractPlan(eventsPath), PLAN_TEXT);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractPlan: null when the stream is missing or has no assistant text", () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-extract-"));
  try {
    assert.equal(extractPlan(join(dir, "missing.jsonl")), null);
    const empty = join(dir, "empty.jsonl");
    // Every assistant message empty → nothing to save.
    writeFileSync(
      empty,
      [
        JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/tmp/x" }),
        JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "" }] } }),
        "",
      ].join("\n"),
    );
    assert.equal(extractPlan(empty), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- finalizePlan: plan persistence + awaiting_approval transition ----------

test("finalizePlan: persists the plan under <state-root>/projects/<key>/plans/<task-id>.md and flips running → awaiting_approval", () => {
  const parent = mkdtempSync(join(tmpdir(), "plan-finalize-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "plan-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  try {
    const repoRoot = initRepo(parent, "core");
    const task = planTask("plan-fin", repoRoot, "running");
    upsertTask(repoRoot, task);
    const runDir = join(stateRoot, "run-dir");
    mkdirSync(runDir, { recursive: true });
    const eventsPath = join(runDir, "events.jsonl");
    writeFileSync(eventsPath, eventsWithPlan(PLAN_TEXT));

    const result = finalizePlan(repoRoot, task.id, task.plan!.file, eventsPath);
    assert.ok(result.ok, JSON.stringify(result));

    // The plan file lives at the documented location with the plan content.
    const expected = planPath(repoRoot, task.id);
    assert.equal(task.plan!.file, expected);
    assert.ok(expected.startsWith(join(stateRoot, "projects")), expected);
    assert.match(expected, /plans[\\/]plan-fin\.md$/, expected);
    assert.ok(existsSync(expected));
    assert.equal(readFileSync(expected, "utf8"), PLAN_TEXT + "\n");

    // The task transitioned out of running into awaiting_approval.
    assert.equal(findTask(repoRoot, task.id)!.status, "awaiting_approval");
  } finally {
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("finalizePlan: CAS — no transition when the task is no longer running (idempotent re-entry)", () => {
  const parent = mkdtempSync(join(tmpdir(), "plan-finalize-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "plan-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  try {
    const repoRoot = initRepo(parent, "core");
    const task = planTask("plan-cas", repoRoot, "awaiting_approval");
    upsertTask(repoRoot, task);
    const runDir = join(stateRoot, "run-dir");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "events.jsonl"), eventsWithPlan(PLAN_TEXT));

    const result = finalizePlan(repoRoot, task.id, task.plan!.file, join(runDir, "events.jsonl"));
    assert.ok(!result.ok, "re-entry after the transition must lose the CAS");
    if (!result.ok) assert.match(result.reason, /concurrently/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("finalizePlan: refuses to write an empty plan (no assistant text)", () => {
  const parent = mkdtempSync(join(tmpdir(), "plan-finalize-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "plan-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  try {
    const repoRoot = initRepo(parent, "core");
    const task = planTask("plan-empty", repoRoot, "running");
    upsertTask(repoRoot, task);
    const runDir = join(stateRoot, "run-dir");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "events.jsonl"), eventsWithPlan(""));

    const result = finalizePlan(repoRoot, task.id, task.plan!.file, join(runDir, "events.jsonl"));
    assert.ok(!result.ok);
    assert.ok(!existsSync(task.plan!.file), "no plan file may be written without plan text");
    assert.equal(findTask(repoRoot, task.id)!.status, "running");
  } finally {
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

// --- approveTask: the CAS out of awaiting_approval ---------------------------

test("approveTask: stamps approvedAt; a concurrent approve loses the CAS once stamped", () => {
  const parent = mkdtempSync(join(tmpdir(), "plan-approve-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "plan-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  try {
    const repoRoot = initRepo(parent, "core");
    const task = planTask("plan-ok", repoRoot, "awaiting_approval");
    upsertTask(repoRoot, task);

    const approved = approveTask(repoRoot, task.id);
    assert.ok(approved);
    assert.ok(approved!.plan!.approvedAt, "approvedAt stamped");
    // The status transition completes when the implementation launch runs;
    // until then the record still reads awaiting_approval (launch pending).
    assert.equal(findTask(repoRoot, task.id)!.status, "awaiting_approval");

    // A concurrent approve loses the strict CAS: the stamp is already set.
    assert.equal(approveTask(repoRoot, task.id), null);
  } finally {
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("approveTask: once the implementation launch started (status moved on), approval is closed for good", () => {
  const parent = mkdtempSync(join(tmpdir(), "plan-approve-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "plan-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  try {
    const repoRoot = initRepo(parent, "core");
    const task = planTask("plan-live", repoRoot, "awaiting_approval");
    upsertTask(repoRoot, task);
    assert.ok(approveTask(repoRoot, task.id));

    // cmdSpawn flips the status after the stamp.
    const launched = findTask(repoRoot, task.id)!;
    launched.status = "running";
    upsertTask(repoRoot, launched);
    assert.equal(approveTask(repoRoot, task.id), null);
    // Even with the recovery restamp: a live task is never re-approved.
    assert.equal(approveTask(repoRoot, task.id, { restamp: true }), null);
  } finally {
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("approveTask: restamp recovers a stamp whose launch failed (status still awaiting_approval)", () => {
  const parent = mkdtempSync(join(tmpdir(), "plan-approve-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "plan-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  try {
    const repoRoot = initRepo(parent, "core");
    const task = planTask("plan-stale", repoRoot, "awaiting_approval");
    upsertTask(repoRoot, task);
    const first = approveTask(repoRoot, task.id);
    assert.ok(first && first.plan!.approvedAt);

    // The launch failed before creating any resource — re-approval with
    // restamp is the documented recovery; without it the strict CAS holds.
    assert.equal(approveTask(repoRoot, task.id), null);
    const recovered = approveTask(repoRoot, task.id, { restamp: true });
    assert.ok(recovered);
    assert.ok(recovered!.plan!.approvedAt);
  } finally {
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

// --- prompt composition on fader approve --------------------------------------

test("approvedPrompt: pins the plan after the original prompt with an unambiguous heading", () => {
  const raw = "Split auth.ts into modules.";
  const pinned = approvedPrompt(raw, PLAN_TEXT);
  // Order matters: the task prompt first, then the plan.
  assert.ok(pinned.startsWith(raw), "the original prompt comes first");
  assert.ok(pinned.includes("## Approved plan (follow this exactly)"));
  assert.ok(pinned.indexOf("## Approved plan") < pinned.indexOf("## Files to touch"));
  assert.ok(pinned.includes(PLAN_TEXT), "the plan's full text is included");
  // Trailing whitespace is normalized (plans read from files end with \n).
  assert.equal(pinned.trimEnd(), `${raw}\n\n---\n\n## Approved plan (follow this exactly)\n\n${PLAN_TEXT}`);
});

// --- fader approve gates --------------------------------------------------------

test("fader approve: refuses tasks without a plan, not awaiting approval, or without a plan file", async () => {
  const parent = mkdtempSync(join(tmpdir(), "plan-approve-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "plan-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const prevCwd = process.cwd();
  process.chdir(parent);
  const exit = stubExit();
  try {
    const repoRoot = initRepo(parent, "core");

    // No plan block at all.
    const bare: Task = { ...planTask("no-plan", repoRoot, "awaiting_approval"), plan: undefined };
    upsertTask(repoRoot, bare);
    await expectFail(() => cmdApprove({ slug: "no-plan" }), "has no plan", exit.errors());

    // Running (planning worker still executing).
    upsertTask(repoRoot, planTask("still-running", repoRoot, "running", "Fix the loop"));
    await expectFail(() => cmdApprove({ slug: "still-running" }), /not awaiting approval/, exit.errors());

    // Awaiting approval but the plan file is missing.
    upsertTask(repoRoot, planTask("no-file", repoRoot, "awaiting_approval", "Fix the loop"));
    await expectFail(() => cmdApprove({ slug: "no-file" }), /plan file missing/, exit.errors());
    assert.equal(findTask(repoRoot, "no-file")!.status, "awaiting_approval", "a refused approve must not transition");
  } finally {
    exit.restore();
    process.chdir(prevCwd);
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("fader approve: transitions out of awaiting_approval (stamped) before the launch fails", async () => {
  const parent = mkdtempSync(join(tmpdir(), "plan-approve-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "plan-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const prevCwd = process.cwd();
  const exit = stubExit();
  try {
    const repoRoot = initRepo(parent, "core");
    const task = planTask("plan-go", repoRoot, "awaiting_approval", "Split auth.ts into modules.");
    upsertTask(repoRoot, task);
    mkdirSync(join(task.plan!.file, ".."), { recursive: true });
    writeFileSync(task.plan!.file, PLAN_TEXT + "\n");

    process.chdir(repoRoot);
    // The launch cannot get far without a real backend: cmdSpawn fails
    // (stubbed process.exit) — but the approval transition has already
    // happened, atomically, before any launch resource is created.
    await expectFail(() => cmdApprove({ slug: "plan-go" }), /worktree missing|pi` not found|not a git repository|process\.exit/, exit.errors());

    const fresh = findTask(repoRoot, "plan-go")!;
    assert.ok(fresh.plan!.approvedAt, "approvedAt stamped by the transition");
  } finally {
    exit.restore();
    process.chdir(prevCwd);
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

// --- plan mode through the spawn dry run (composed prompt, nothing created) --

test("spawn --plan dry run: reports plan mode, composes the planning prompt (no closing), creates nothing", async () => {
  const parent = mkdtempSync(join(tmpdir(), "plan-spawn-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "plan-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  writeFileSync(join(stateRoot, "config.json"), JSON.stringify({ defaultModel: "cfg-model" } satisfies Config));
  const prevCwd = process.cwd();
  process.chdir(core);
  try {
    const logs = await captureLog(() =>
      cmdSpawn({ slug: "plan-dry", prompt: "Split auth.ts into modules.", plan: true, dryRun: true }),
    );
    const out = logs.join("\n");
    assert.match(out, /plan:\s+on \(plan-only run: read-only worktree/, out);
    assert.match(out, /closing:\s+none \(superseded by the plan-only instruction\)/, out);
    // The composed prompt carries the planning instruction, not the commit
    // instruction — a plan-only run must not be asked to commit.
    assert.ok(out.includes("PLAN-ONLY RUN"), out);
    assert.ok(out.includes("## Files to touch"), out);
    assert.ok(!out.includes("git add -A && git commit"), out);
    assert.ok(out.includes("Split auth.ts into modules."), out);
    // Nothing was created.
    assert.equal(existsSync(join(stateRoot, "projects")), false, "no task state written");
  } finally {
    process.chdir(prevCwd);
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("spawn --plan --raw: the planning instruction survives --raw (without it there is no plan)", async () => {
  const parent = mkdtempSync(join(tmpdir(), "plan-spawn-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "plan-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const prevCwd = process.cwd();
  process.chdir(core);
  try {
    const logs = await captureLog(() =>
      cmdSpawn({ slug: "plan-raw", prompt: "Plan the refactor.", plan: true, raw: true, dryRun: true }),
    );
    const out = logs.join("\n");
    assert.ok(out.includes("PLAN-ONLY RUN"), out);
    assert.ok(!out.includes("Commit message rules"), "--raw still skips conventions");
  } finally {
    process.chdir(prevCwd);
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

// --- profile plan option ------------------------------------------------------

test("profiles: plan: true resolves into the profile", () => {
  const config: Config = {
    defaultModel: "m",
    defaultThinking: "high",
    profiles: {
      risky: { prompt: "Do the risky thing", plan: true },
      safe: { prompt: "Do the safe thing" },
    },
  };
  assert.equal(resolveProfile(config, "risky").plan, true);
  assert.equal(resolveProfile(config, "safe").plan, false);
});

// PLANNING_INSTRUCTION shape guard: the four required sections are named.
test("planning instruction: names files to touch, key invariants, edge cases and risk notes", () => {
  for (const section of ["## Files to touch", "## Key invariants", "## Edge cases", "## Risk notes"]) {
    assert.ok(PLANNING_INSTRUCTION.includes(section), section);
  }
});
