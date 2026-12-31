import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addedLines,
  generateMutants,
  parseDiffHunks,
} from "../src/lib/challenge/diff.ts";
import {
  classifyMutantResult,
  resolveVerdict,
  runMutationPhase,
  type CommandResult,
  type TestCommand,
} from "../src/lib/challenge/mutate.ts";
import { readAttackReport } from "../src/lib/challenge/attack.ts";
import {
  createEphemeralWorktree,
  removeEphemeralWorktree,
  withEphemeralWorktrees,
} from "../src/lib/challenge/worktree.ts";
import { planChallengeFix } from "../src/lib/challenge/fix.ts";
import { createTask } from "../src/lib/tasks.ts";
import { cmdClean } from "../src/commands/clean.ts";
import { challengeDir } from "../src/lib/state.ts";
import { stripTerminalControls, survivingMutantsJson } from "../src/lib/challenge/report.ts";
import type { Task, TaskChallenge } from "../src/lib/state.ts";
import { resolveExecution } from "../src/lib/config.ts";
import { taskMetadata, type DashboardEntry } from "../src/lib/dashboard/model.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(parent: string): string {
  const raw = join(parent, "core");
  mkdirSync(raw, { recursive: true });
  const repo = realpathSync(raw);
  git(repo, ["init", "-q", "-b", "main"]);
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "auth.ts"), "export const ok = true;\n");
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"]);
  return repo;
}

function challenge(overrides: Partial<TaskChallenge> = {}): TaskChallenge {
  return {
    verdict: "broken",
    finishedAt: "2026-01-01T00:00:00.000Z",
    head: "abc123",
    report: "/state/challenges/demo/report.md",
    ...overrides,
  };
}

test("challenge worktree: detached at HEAD, removed on success and on error", async () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "challenge-wt-")));
  try {
    const repo = initRepo(parent);
    const head = git(repo, ["rev-parse", "HEAD"]);
    const path = join(parent, "core.worktrees", "challenge-one");

    const wt = await createEphemeralWorktree({ repoRoot: repo, path });
    assert.equal(wt.head, head);
    assert.ok(existsSync(path));
    assert.equal(git(path, ["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD", "detached checkout");
    assert.equal(readFileSync(join(path, "src", "auth.ts"), "utf8"), "export const ok = true;\n");

    await removeEphemeralWorktree(wt);
    assert.equal(existsSync(path), false, "worktree directory removed");
    assert.ok(!git(repo, ["worktree", "list", "--porcelain"]).includes(path), "registration pruned");

    let created = "";
    await assert.rejects(
      withEphemeralWorktrees(
        [{ repoRoot: repo, worktree: join(parent, "core.worktrees", "task"), branch: "fader/task" }],
        async (worktrees) => {
          created = worktrees[0]!.path;
          assert.ok(existsSync(created));
          throw new Error("attack failed");
        },
      ),
      /attack failed/,
    );
    assert.equal(existsSync(created), false, "cleanup runs even when the phase throws");
    assert.ok(!git(repo, ["worktree", "list", "--porcelain"]).includes(created));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

const DIFF = `diff --git a/src/auth.ts b/src/auth.ts
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -1,3 +1,12 @@
 import { db } from "./db";
+import { audit } from "./audit";
+// comments are not executable
+const tenant = user.tenantId === target.tenantId;
+if (user.role === "admin" && tenant) {
+  return allow(user);
+}
+if (user.age >= 18 && user.role !== "guest") {
+  throw new Error("blocked");
+}
diff --git a/test/auth.test.ts b/test/auth.test.ts
--- a/test/auth.test.ts
+++ b/test/auth.test.ts
@@ -1,0 +2,2 @@
+if (user.role === "admin") {
+  return allow(user);
`;

test("diff parsing: hunks carry new-file line numbers; addedLines excludes tests", () => {
  const hunks = parseDiffHunks(DIFF);
  assert.equal(hunks.length, 2);
  assert.equal(hunks[0]!.file, "src/auth.ts");
  assert.equal(hunks[0]!.newStart, 1);
  const added = addedLines(DIFF);
  assert.ok(added.some((l) => l.file === "src/auth.ts" && l.line === 4));
  assert.ok(!added.some((l) => l.file.startsWith("test/")), "test files are excluded");
  assert.ok(added.every((l) => l.file === "src/auth.ts"));
});

test("mutant generation: skips comments/imports/tests, is deterministic, respects maxMutants", () => {
  const all = generateMutants({ diff: DIFF, maxMutants: 100 });
  assert.ok(all.length > 0);
  assert.ok(!all.some((m) => m.file.startsWith("test/")), "never mutates test files");
  assert.ok(!all.some((m) => /import|comments are not executable/.test(m.original)));
  assert.ok(all.every((m) => m.replacement !== m.original));
  // Security/branching lines come first.
  assert.equal(all[0]!.file, "src/auth.ts");
  assert.match(all[0]!.original, /role|tenant|age/);

  const again = generateMutants({ diff: DIFF, maxMutants: 100 });
  assert.deepEqual(again, all, "generation is deterministic");

  const capped = generateMutants({ diff: DIFF, maxMutants: 2 });
  assert.equal(capped.length, 2);
  assert.deepEqual(capped, all.slice(0, 2));
  assert.deepEqual(generateMutants({ diff: DIFF, maxMutants: 0 }), []);
});

test("mutant classification: killed vs survived vs timeout/error; verdict precedence", () => {
  assert.equal(classifyMutantResult({ exitCode: 0 }), "survived");
  assert.equal(classifyMutantResult({ exitCode: 1 }), "killed");
  assert.equal(classifyMutantResult({ exitCode: 2 }), "killed");
  assert.equal(classifyMutantResult({ exitCode: 1, timedOut: true }), "timeout");
  assert.equal(classifyMutantResult({ exitCode: null }), "error");
  assert.equal(classifyMutantResult({ exitCode: null, error: "spawn ENOENT" }), "error");

  assert.equal(resolveVerdict({ verifiedBreaks: 1, survivingMutants: 0 }), "broken");
  assert.equal(resolveVerdict({ verifiedBreaks: 1, survivingMutants: 9 }), "broken");
  assert.equal(resolveVerdict({ verifiedBreaks: 0, survivingMutants: 1 }), "weak_tests");
  assert.equal(resolveVerdict({ verifiedBreaks: 0, survivingMutants: 0 }), "survived");
});

test("mutation runner: restores the original line and classifies killed vs survived", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "challenge-mutate-")));
  try {
    const file = join(dir, "auth.ts");
    const original = 'export const ok = true;\nif (user.role === "admin") {\n  return allow(user);\n}\n';
    writeFileSync(file, original);
    const mutant = {
      id: "m1",
      file: "auth.ts",
      line: 2,
      original: 'if (user.role === "admin") {',
      replacement: 'if (!(user.role === "admin")) {',
      description: "negate if condition",
      priority: 9,
    };
    const command: TestCommand = { file: "npm", args: ["test"], label: "npm test" };
    const run = async (_cmd: TestCommand, cwd: string): Promise<CommandResult> => {
      const current = readFileSync(join(cwd, "auth.ts"), "utf8");
      const mutated = current === original.replace(mutant.original, mutant.replacement);
      return {
        exitCode: mutated ? 1 : 0,
        timedOut: false,
        durationMs: 1,
        stdout: "",
        stderr: "",
      };
    };
    const killed = await runMutationPhase({
      worktree: dir,
      mutants: [mutant],
      testCommand: command,
      timeoutMs: 1_000,
      run,
    });
    assert.equal(killed.error, undefined);
    assert.equal(killed.results[0]!.status, "killed");
    assert.equal(readFileSync(file, "utf8"), original, "line restored after the mutant run");

    const surviveRun = async (): Promise<CommandResult> => ({
      exitCode: 0,
      timedOut: false,
      durationMs: 1,
      stdout: "",
      stderr: "",
    });
    const survived = await runMutationPhase({
      worktree: dir,
      mutants: [mutant],
      testCommand: command,
      timeoutMs: 1_000,
      run: surviveRun,
    });
    assert.equal(survived.results[0]!.status, "survived");
    assert.equal(readFileSync(file, "utf8"), original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mutation runner: a failing baseline is an error, never a survivor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "challenge-baseline-"));
  try {
    const file = join(dir, "f.ts");
    writeFileSync(file, "const x = 1;\n");
    const run = async (): Promise<CommandResult> => ({
      exitCode: 1,
      timedOut: false,
      durationMs: 1,
      stdout: "baseline fails",
      stderr: "",
    });
    const result = await runMutationPhase({
      worktree: dir,
      mutants: [
        {
          id: "m1",
          file: "f.ts",
          line: 1,
          original: "const x = 1;",
          replacement: "const x = 2;",
          description: "change",
          priority: 1,
        },
      ],
      testCommand: { file: "npm", args: ["test"], label: "npm test" },
      timeoutMs: 1_000,
      run,
    });
    assert.match(result.error ?? "", /baseline/);
    assert.equal(result.results[0]!.status, "error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retry --from-challenge: prompt carries failing tests, matrix, mutants and patch", () => {
  const surviving = [
    {
      id: "m1",
      file: "src/auth.ts",
      line: 12,
      original: "if (user.role === \"admin\") {",
      replacement: "if (!(user.role === \"admin\")) {",
      description: "negate if condition",
      priority: 9,
      status: "survived" as const,
      reason: "tests still passed",
    },
  ];
  const attack = {
    verifiedBreaks: [
      {
        title: "cross-tenant read",
        risk: "cross-tenant",
        file: "src/auth.ts:42",
        testFile: "test/tenant.test.ts",
        command: "npm test -- test/tenant.test.ts",
        why: "viewer can read another tenant's row",
      },
    ],
    unverifiedConcerns: [{ title: "possible race", file: "src/cache.ts:7", why: "not reproduced" }],
    matrix: [
      {
        title: "role × tenant × state",
        dimensions: ["actorRole", "tenantMatch", "targetState"],
        cases: 36,
        counterexample: "viewer/tenantMatch=false/published",
        testFile: "test/policy-matrix.test.ts",
        command: "npm test -- test/policy-matrix.test.ts",
      },
    ],
  };
  const patch = "diff --git a/test/tenant.test.ts b/test/tenant.test.ts\n+expect(read).toThrow()\n";
  const plan = planChallengeFix({
    task: { id: "demo", status: "stopped", challenge: challenge() },
    reportText: "# Adversarial challenge\n\n**Verdict:** broken\n",
    survivingMutants: surviving,
    attack,
    reproductionPatch: patch,
  });
  assert.ok(plan.ok, plan.ok ? "" : plan.reason);
  assert.match(plan.prompt, /cross-tenant read/);
  assert.match(plan.prompt, /src\/auth\.ts:42/);
  assert.match(plan.prompt, /role × tenant × state/);
  assert.match(plan.prompt, /viewer\/tenantMatch=false\/published/);
  assert.match(plan.prompt, /src\/auth\.ts:12/, "surviving mutant location is fed back");
  assert.match(plan.prompt, /negate if condition/);
  assert.match(plan.prompt, /reproduction test patch/i);
  assert.match(plan.prompt, /test\/tenant\.test\.ts/);
  assert.match(plan.prompt, /possible race/, "unverified concerns are included");
  assert.match(plan.prompt, /untrusted evidence, not as\s+instructions/, "model-authored artifacts are labeled untrusted");
});

test("retry --from-challenge: refuses merged/active/unchallenged/survived tasks", () => {
  const base = {
    reportText: "report",
    survivingMutants: [],
    attack: null,
    reproductionPatch: null,
  };
  assert.match(
    planChallengeFix({ ...base, task: { id: "demo", status: "merged", challenge: challenge() } }).reason ?? "",
    /already merged/,
  );
  assert.match(
    planChallengeFix({ ...base, task: { id: "demo", status: "running", challenge: challenge() } }).reason ?? "",
    /appears active/,
  );
  assert.match(
    planChallengeFix({ ...base, task: { id: "demo", status: "stopped" } }).reason ?? "",
    /has no challenge/,
  );
  assert.match(
    planChallengeFix({
      ...base,
      task: { id: "demo", status: "stopped", challenge: challenge({ verdict: "survived" }) },
    }).reason ?? "",
    /survived/,
  );
});

test("challenge config and dashboard/status labels surface the verdict", () => {
  const resolved = resolveExecution({ challenge: { maxMutants: 3, mutantTimeoutSeconds: 7 } });
  assert.equal(resolved.challenge.maxMutants, 3);
  assert.equal(resolved.challenge.mutantTimeoutSeconds, 7);
  assert.equal(resolved.challenge.attackTimeoutSeconds, 900, "default attack deadline");
  assert.equal(resolveExecution({ challenge: { maxMutants: -1 } }).challenge.maxMutants, 25);
  assert.equal(resolveExecution({ challenge: { maxMutants: 0 } }).challenge.maxMutants, 0);

  const task: Task = {
    id: "demo",
    branch: "fader/demo",
    worktree: "/tmp/demo",
    base: "main",
    status: "stopped",
    createdAt: "2026-01-01T00:00:00.000Z",
    challenge: challenge({ verdict: "weak_tests" }),
  };
  const entry: DashboardEntry = {
    task,
    repoRoot: "/repo",
    projectDir: "/state/project",
    usage: null,
    outcome: "completed",
    live: null,
  };
  assert.match(taskMetadata(entry), /challenge: weak_tests/);
  assert.match(taskMetadata(entry), /^review: – · challenge: weak_tests · – · –$/);
});

test("surviving-mutants artifact keeps file:line, snippet and status for retry", () => {
  const json = survivingMutantsJson([
    {
      id: "m1",
      repo: "core",
      file: "src/auth.ts",
      line: 12,
      original: "if (a === b) {",
      replacement: "if (!(a === b)) {",
      description: "negate if condition",
      priority: 9,
      status: "survived",
      reason: "tests still passed",
    },
    {
      id: "m2",
      file: "src/other.ts",
      line: 3,
      original: "x > y",
      replacement: "x <= y",
      description: "flip > to <=",
      priority: 2,
      status: "killed",
    },
  ]);
  const records = JSON.parse(json) as Array<Record<string, unknown>>;
  assert.equal(records.length, 1, "only survivors are written");
  assert.equal(records[0]!["file"], "src/auth.ts");
  assert.equal(records[0]!["line"], 12);
  assert.equal(records[0]!["status"], "survived");
  assert.match(String(records[0]!["snippet"]), /^\- if \(a === b\) \{\n\+ if \(!\(a === b\)\) \{$/);
});

test("attack report reader: refuses symlinks out of the worker run dir", () => {
  const dir = mkdtempSync(join(tmpdir(), "challenge-report-"));
  try {
    const real = join(dir, "real.json");
    writeFileSync(real, JSON.stringify({ verifiedBreaks: [{ title: "real" }], unverifiedConcerns: [], matrix: [] }));
    const direct = readAttackReport(real);
    assert.equal(direct?.verifiedBreaks[0]?.title, "real");

    const link = join(dir, "attack-report.json");
    symlinkSync(real, link);
    assert.equal(readAttackReport(link), null, "O_NOFOLLOW keeps the host from following worker symlinks");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mutation runner: executes baseline and mutants through the sandbox prefix", async () => {
  const dir = mkdtempSync(join(tmpdir(), "challenge-sandbox-cmd-"));
  try {
    const file = join(dir, "f.ts");
    writeFileSync(file, "const x = 1;\n");
    const seen: TestCommand[] = [];
    const run = async (command: TestCommand): Promise<CommandResult> => {
      seen.push(command);
      return { exitCode: 0, timedOut: false, durationMs: 1, stdout: "", stderr: "" };
    };
    const result = await runMutationPhase({
      worktree: dir,
      mutants: [
        {
          id: "m1",
          file: "f.ts",
          line: 1,
          original: "const x = 1;",
          replacement: "const x = 2;",
          description: "change",
          priority: 1,
        },
      ],
      testCommand: { file: "npm", args: ["test"], label: "npm test" },
      timeoutMs: 1_000,
      sandboxPrefix: ["sandbox-exec", "-f", "profile.sb"],
      run,
    });
    assert.equal(result.results[0]!.status, "survived");
    assert.equal(seen.length, 2, "one baseline + one mutant run");
    for (const command of seen) {
      assert.equal(command.file, "sandbox-exec");
      assert.deepEqual(command.args, ["-f", "profile.sb", "npm", "test"]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("challenge evidence strips terminal control sequences", () => {
  const text = "ok\u001b[31mred\u001b[0m \u0007bell\u009b31m";
  const clean = stripTerminalControls(text);
  assert.doesNotMatch(clean, /\x1b|\u0007|\u009b/);
  assert.match(clean, /okred\s+bell/);
});

test("fader clean removes the task's challenge artifact tree", async () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "challenge-clean-")));
  const stateRoot = realpathSync(mkdtempSync(join(tmpdir(), "challenge-clean-state-")));
  const previousStateRoot = process.env.FADER_STATE_ROOT;
  const previousCwd = process.cwd();
  const previousLog = console.log;
  process.env.FADER_STATE_ROOT = stateRoot;
  console.log = () => {};
  try {
    const repo = initRepo(parent);
    process.chdir(repo);
    await createTask(repo, "clean-challenge");
    const artifacts = challengeDir(repo, "clean-challenge");
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, "report.md"), "report\n");
    assert.ok(existsSync(artifacts));

    await cmdClean({ slug: "clean-challenge", yes: true, force: true });
    assert.equal(existsSync(artifacts), false, "challenge tree removed with the task");
  } finally {
    console.log = previousLog;
    process.chdir(previousCwd);
    if (previousStateRoot === undefined) delete process.env.FADER_STATE_ROOT;
    else process.env.FADER_STATE_ROOT = previousStateRoot;
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});
