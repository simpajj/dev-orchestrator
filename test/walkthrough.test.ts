import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readWalkthroughCache,
  shortHeadKey,
  walkthroughCachePath,
  walkthroughHeadKey,
  writeWalkthroughCache,
} from "../src/lib/walkthrough/cache.ts";
import {
  emptyWalkthrough,
  fallbackWalkthrough,
  parseWalkthroughOutput,
  validatePatches,
  validateWalkthrough,
} from "../src/lib/walkthrough/validate.ts";
import {
  diffIndexForLine,
  renderWalkthrough,
  walkthroughPromptLines,
  wrapText,
} from "../src/lib/walkthrough/render.ts";
import {
  answerWalkthroughQuestion,
  collectTaskHeadKey,
  generateWalkthrough,
} from "../src/lib/walkthrough/run.ts";
import { hunksForLineRange, splitDiffPatches } from "../src/lib/walkthrough/diff.ts";
import type {
  CollectedRepoDiff,
  WalkthroughCacheEntry,
  WalkthroughData,
} from "../src/lib/walkthrough/types.ts";
import { cmdWalkthrough } from "../src/commands/walkthrough.ts";
import {
  parseWalkthroughJson,
  walkthroughProgressLines,
  walkthroughRunPresentation,
} from "../src/lib/dashboard/walkthrough.ts";
import { createTask } from "../src/lib/tasks.ts";

function sampleWalkthrough(): WalkthroughData {
  return {
    summary: "Auth policy moves into the guard. Callers now share one decision point. Tests cover both roles.",
    steps: [
      {
        title: "Centralize the authorization decision",
        why: "Start here. The policy change defines the behaviour every caller depends on.",
        files: [
          {
            path: "src/auth/policy.ts",
            lineRange: "12-48",
            notes: "Adds the role check and removes the duplicated branch.",
          },
        ],
        riskCallout: "Trading roles now require an explicit grant. Check the migration path.",
      },
      {
        title: "Update the callers",
        why: "The API surface is unchanged. Only the internal call path moves.",
        files: [{ path: "src/api/login.ts", notes: "Calls the shared guard." }],
      },
    ],
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

// --- cache invalidation -----------------------------------------------------

test("walkthrough cache: a HEAD SHA change invalidates the cached entry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-walkthrough-cache-"));
  const previousState = process.env.FADER_STATE_ROOT;
  process.env.FADER_STATE_ROOT = join(dir, "state");
  try {
    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "one"]);

    const repoInput = { repoRoot: repo, worktree: repo, branch: "fader/t", base: "main" };
    const headA = await collectTaskHeadKey([repoInput]);
    assert.match(headA, /^[0-9a-f]{40}$/);

    const file = walkthroughCachePath(repo, "t1");
    assert.match(file, /\/projects\/.+\/walkthroughs\/t1\.json$/);
    const entry: WalkthroughCacheEntry = {
      version: 1,
      taskId: "t1",
      head: headA,
      generatedAt: "2026-01-01T00:00:00.000Z",
      ...sampleWalkthrough(),
      patches: [],
    };
    writeWalkthroughCache(file, entry);
    const hit = readWalkthroughCache(file, headA, "t1");
    assert.equal(hit.status, "hit");
    if (hit.status === "hit") assert.equal(hit.entry.patches?.length, 0);
    assert.equal(readWalkthroughCache(file, headA, "other").status, "invalid");

    writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "two"]);
    const headB = await collectTaskHeadKey([repoInput]);
    assert.notEqual(headA, headB);

    const stale = readWalkthroughCache(file, headB, "t1");
    assert.equal(stale.status, "stale");
    if (stale.status === "stale") assert.equal(stale.entry.head, headA);
  } finally {
    if (previousState === undefined) delete process.env.FADER_STATE_ROOT;
    else process.env.FADER_STATE_ROOT = previousState;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("walkthrough cache: multi-repo keys change when any repo moves; unborn is stable", () => {
  const a = walkthroughHeadKey([
    { repoRoot: "/p/core", sha: "a".repeat(40) },
    { repoRoot: "/p/web", sha: "b".repeat(40) },
  ]);
  const b = walkthroughHeadKey([
    { repoRoot: "/p/core", sha: "a".repeat(40) },
    { repoRoot: "/p/web", sha: "c".repeat(40) },
  ]);
  assert.notEqual(a, b);
  assert.ok(a.includes("/p/core=" + "a".repeat(40)));

  assert.equal(walkthroughHeadKey([{ repoRoot: "/p/core", sha: null }]), "unborn");
  assert.equal(shortHeadKey("a".repeat(40)), "a".repeat(12));
  assert.equal(
    shortHeadKey(`/p/core=${"a".repeat(40)}|/p/web=${"b".repeat(40)}`),
    `${"a".repeat(12)}+${"b".repeat(12)}`,
  );
  assert.doesNotMatch(shortHeadKey(`/p/core=${"a".repeat(40)}|/p/web=${"b".repeat(40)}`), /\//);
});

test("walkthrough cache: corrupt JSON is reported, never thrown", () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-walkthrough-corrupt-"));
  try {
    const file = join(dir, "t.json");
    writeFileSync(file, "{not json");
    assert.equal(readWalkthroughCache(file, "head").status, "invalid");
    assert.equal(readWalkthroughCache(join(dir, "missing.json"), "head").status, "missing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- schema validation and fallback ----------------------------------------

test("walkthrough schema: valid output accepts fences and optional fields", () => {
  const valid = sampleWalkthrough();
  const parsed = parseWalkthroughOutput("```json\n" + JSON.stringify(valid) + "\n```");
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.walkthrough.steps.length, 2);
    assert.equal(parsed.walkthrough.steps[0]!.files[0]!.lineRange, "12-48");
    assert.match(parsed.walkthrough.steps[0]!.riskCallout ?? "", /Trading roles/);
  }
});

test("walkthrough schema: malformed shapes are rejected with a reason", () => {
  const base = sampleWalkthrough();
  const cases: unknown[] = [
    null,
    [],
    { steps: base.steps },
    { summary: "", steps: base.steps },
    { summary: "ok", steps: "nope" },
    { summary: "ok", steps: [{ ...base.steps[0], files: [] }] },
    { summary: "ok", steps: [{ ...base.steps[0], files: [{ path: "x", notes: "" }] }] },
    {
      summary: "ok",
      steps: [{ ...base.steps[0], files: [{ path: "x", notes: "n", lineRange: 12 }] }],
    },
    JSON.parse('{"summary":"ok","steps":[{"title":"t","why":"w","files":[{"path":"p","notes":"n"}],"riskCallout":""}]}'),
  ];
  for (const value of cases) {
    const parsed = validateWalkthrough(value);
    assert.equal(parsed.ok, false, JSON.stringify(value));
    if (!parsed.ok) assert.ok(parsed.reason.length > 0);
  }
  assert.equal(parseWalkthroughOutput("no json here").ok, false);
});

test("walkthrough fallback: changed files are sorted, deduped and still structured", () => {
  const fallback = fallbackWalkthrough(["src/b.ts", "src/a.ts", "src/b.ts"]);
  assert.match(fallback.summary, /path order/);
  assert.equal(fallback.steps.length, 1);
  assert.deepEqual(
    fallback.steps[0]!.files.map((file) => file.path),
    ["src/a.ts", "src/b.ts"],
  );
  const withReason = fallbackWalkthrough(["x"], "model returned no steps");
  assert.match(withReason.summary, /model returned no steps/);
  assert.deepEqual(fallbackWalkthrough([]), emptyWalkthrough());
});

// --- terminal rendering -----------------------------------------------------

test("walkthrough rendering: summary, numbered steps, citations and risk fit the width", () => {
  const lines = renderWalkthrough(sampleWalkthrough(), { width: 60, styled: false });
  assert.equal(lines[0], "Summary");
  assert.ok(lines.some((line) => line.startsWith("1. Centralize")));
  assert.ok(lines.some((line) => line.includes("Why:")));
  assert.ok(lines.some((line) => line.includes("src/auth/policy.ts:12-48")));
  assert.ok(lines.some((line) => line.includes("Risk:")));
  assert.ok(lines.some((line) => line.startsWith("2. Update")));
  for (const line of lines) assert.ok(line.length <= 60, JSON.stringify(line));
});

test("walkthrough rendering: empty changes and cache prompts stay clean", () => {
  const empty = renderWalkthrough(emptyWalkthrough(), { width: 50, styled: false });
  assert.ok(empty.some((line) => line.includes("No changes against the task base yet.")));
  assert.ok(empty.some((line) => line.includes("No steps.")));

  assert.deepEqual(walkthroughPromptLines("missing", "fix-login"), [
    "No walkthrough yet for fix-login.",
    "Press w to generate one.",
  ]);
  assert.match(walkthroughPromptLines("stale", "fix-login").join("\n"), /HEAD moved/);
  assert.match(walkthroughPromptLines("invalid", "fix-login").join("\n"), /unreadable/);
  assert.deepEqual(wrapText("one two three", 7), ["one two", "three"]);
});

test("walkthrough generation: invalid model output falls back to file order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-walkthrough-generate-"));
  const previousState = process.env.FADER_STATE_ROOT;
  process.env.FADER_STATE_ROOT = dir;
  try {
    const repo: CollectedRepoDiff = {
      name: "core",
      repoRoot: "/repo",
      worktree: "/repo",
      branch: "fader/t",
      base: "main",
      mergeBase: "mb",
      head: "a".repeat(40),
      files: ["src/z.ts", "src/a.ts"],
      stat: "2 files changed",
      diff: "diff --git a/src/a.ts b/src/a.ts",
      untracked: [],
      truncated: false,
    };

    let seenRunDir = "";
    const invalid = await generateWalkthrough({
      taskId: "t1",
      repos: [repo],
      primaryRepoRoot: dir,
      model: "test-model",
      runner: async (request) => {
        seenRunDir = request.runDir;
        return { ok: true, text: "not json" };
      },
    });
    // The run dir (and its seeded auth.json) stays under the protected state
    // tree. Seatbelt denies ~/.fader to every other task; the profile allows
    // only ancestor metadata for Pi's realpath/lock lstat.
    assert.ok(seenRunDir.startsWith(dir), seenRunDir);
    assert.match(seenRunDir, /\/walkthroughs\/runs\//);
    assert.equal(invalid.source, "fallback");
    assert.match(invalid.warning ?? "", /validator/);
    assert.deepEqual(
      invalid.walkthrough.steps[0]!.files.map((file) => file.path),
      ["src/a.ts", "src/z.ts"],
    );

    const failed = await generateWalkthrough({
      taskId: "t1",
      repos: [repo],
      primaryRepoRoot: dir,
      model: "test-model",
      runner: async () => ({ ok: false, text: "", error: "model unavailable" }),
    });
    assert.equal(failed.source, "fallback");
    assert.match(failed.warning ?? "", /model unavailable/);

    const valid = await generateWalkthrough({
      taskId: "t1",
      repos: [repo],
      primaryRepoRoot: dir,
      model: "test-model",
      runner: async () => ({ ok: true, text: JSON.stringify(sampleWalkthrough()) }),
    });
    assert.equal(valid.source, "model");
    assert.equal(valid.walkthrough.steps.length, 2);
    rmSync(seenRunDir, { recursive: true, force: true });
  } finally {
    if (previousState === undefined) delete process.env.FADER_STATE_ROOT;
    else process.env.FADER_STATE_ROOT = previousState;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("walkthrough rendering: long paths are clipped so every line fits", () => {
  const walkthrough: WalkthroughData = {
    summary: "One long path.",
    steps: [
      {
        title: "Read it",
        why: "The path is deep.",
        files: [
          {
            path: "src/" + "nested/".repeat(12) + "very-long-file-name.ts",
            lineRange: "1-9",
            notes: "Changed.",
          },
        ],
      },
    ],
  };
  const lines = renderWalkthrough(walkthrough, { width: 40, styled: false });
  for (const line of lines) assert.ok(line.length <= 40, JSON.stringify(line));
  assert.ok(lines.some((line) => line.includes("…")), "deep paths are clipped");
});

test("walkthrough Q&A: the read-only runner receives the question and diff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-walkthrough-ask-"));
  const previousState = process.env.FADER_STATE_ROOT;
  process.env.FADER_STATE_ROOT = dir;
  try {
    const repo: CollectedRepoDiff = {
      name: "core",
      repoRoot: "/repo",
      worktree: "/repo",
      branch: "fader/t",
      base: "main",
      mergeBase: "mb",
      head: "a".repeat(40),
      files: ["src/a.ts"],
      stat: "",
      diff: "diff --git a/src/a.ts b/src/a.ts",
      untracked: [],
      truncated: false,
    };
    let seenPrompt = "";
    let seenSystem = "";
    let seenRunDir = "";
    const answer = await answerWalkthroughQuestion({
      taskId: "t1",
      question: "Where is the redirect target validated?",
      repos: [repo],
      primaryRepoRoot: dir,
      model: "test-model",
      runner: async (request) => {
        seenPrompt = request.prompt;
        seenSystem = request.systemPrompt;
        seenRunDir = request.runDir;
        return { ok: true, text: "Validated in src/a.ts:12 by validateTarget." };
      },
    });
    assert.ok(seenRunDir.startsWith(dir), seenRunDir);
    assert.equal(answer.ok, true);
    assert.match(answer.answer, /src\/a\.ts:12/);
    assert.match(seenPrompt, /Where is the redirect target validated\?/);
    assert.match(seenPrompt, /<diff>/);
    assert.match(seenSystem, /Never modify files/);

    const failed = await answerWalkthroughQuestion({
      taskId: "t1",
      question: "Why?",
      repos: [repo],
      primaryRepoRoot: dir,
      model: "test-model",
      runner: async () => ({ ok: false, text: "", error: "model unavailable" }),
    });
    assert.equal(failed.ok, false);
    assert.match(failed.error ?? "", /model unavailable/);
    rmSync(seenRunDir, { recursive: true, force: true });
  } finally {
    if (previousState === undefined) delete process.env.FADER_STATE_ROOT;
    else process.env.FADER_STATE_ROOT = previousState;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cmdWalkthrough --cached: renders the cache and prompts after HEAD moves", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-walkthrough-cmd-"));
  const previousState = process.env.FADER_STATE_ROOT;
  const previousCwd = process.cwd();
  process.env.FADER_STATE_ROOT = join(dir, "state");
  try {
    const repoPath = join(dir, "repo");
    mkdirSync(repoPath);
    const repo = realpathSync(repoPath);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "one"]);
    process.chdir(repo);

    const task = await createTask(repo, "t1");
    const worktree = task.repos?.[0]?.worktree ?? task.worktree;
    const repoInput = { repoRoot: repo, worktree, branch: task.branch, base: task.base };
    const head = await collectTaskHeadKey([repoInput]);
    writeWalkthroughCache(walkthroughCachePath(repo, task.id), {
      version: 1,
      taskId: task.id,
      head,
      generatedAt: "2026-01-01T00:00:00.000Z",
      ...sampleWalkthrough(),
    });

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (message) => logs.push(String(message));
    try {
      await cmdWalkthrough({ slug: task.id, cached: true, width: 60 });
    } finally {
      console.log = originalLog;
    }
    const rendered = logs.join("\n");
    assert.match(rendered, /Summary/);
    assert.match(rendered, /Centralize the authorization decision/);
    assert.match(rendered, /src\/auth\/policy\.ts:12-48/);

    writeFileSync(join(worktree, "a.ts"), "export const a = 2;\n");
    git(worktree, ["add", "."]);
    git(worktree, ["commit", "-q", "-m", "two"]);

    const staleLogs: string[] = [];
    console.log = (message) => staleLogs.push(String(message));
    try {
      await cmdWalkthrough({ slug: task.id, cached: true, width: 60 });
    } finally {
      console.log = originalLog;
    }
    const stale = staleLogs.join("\n");
    assert.match(stale, /cached walkthrough is stale/);
    assert.match(stale, /Press w to regenerate/);
  } finally {
    process.chdir(previousCwd);
    if (previousState === undefined) delete process.env.FADER_STATE_ROOT;
    else process.env.FADER_STATE_ROOT = previousState;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dashboard walkthrough: progress and generation outcomes stay visible", () => {
  const progress = walkthroughProgressLines("t1");
  assert.match(progress.join("\n"), /Generating walkthrough for t1/);
  assert.match(progress.join("\n"), /Read-only Pi pass/);
  assert.match(progress.join("\n"), /dashboard stays responsive/);

  const success = walkthroughRunPresentation(
    { stdout: JSON.stringify(sampleWalkthrough()), stderr: "", error: null },
    60,
  );
  assert.equal(success.error, null);
  assert.equal(success.hold, false);
  assert.ok(success.lines.some((line) => line.includes("Centralize the authorization decision")));

  const fallback = walkthroughRunPresentation(
    {
      stdout: JSON.stringify(fallbackWalkthrough(["src/a.ts"])),
      stderr: "fader walkthrough: fallback file order shown; nothing was cached\n",
      error: null,
    },
    60,
  );
  assert.equal(fallback.error, null);
  assert.equal(fallback.hold, true, "a fallback warning must survive the 2s refresh");
  assert.ok(fallback.lines.some((line) => line.includes("! fader walkthrough: fallback")));

  const invalid = walkthroughRunPresentation({ stdout: "not json", stderr: "", error: null }, 60);
  assert.equal(invalid.hold, true);
  assert.match(invalid.error ?? "", /invalid walkthrough JSON/);

  const failed = walkthroughRunPresentation(
    { stdout: "", stderr: "", error: "exit 1" },
    60,
  );
  assert.equal(failed.hold, true);
  assert.match(failed.error ?? "", /fader walkthrough: exit 1/);

  assert.equal(parseWalkthroughJson(JSON.stringify(sampleWalkthrough())).ok, true);
  assert.equal(parseWalkthroughJson("{}").ok, false);
});

test("walkthrough diff: patches are split per file and filtered by cited lines", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,3 +12,5 @@ const a = 1;",
    " context one",
    "-old line",
    "+new line",
    "+another new line",
    " context two",
    "diff --git a/src/deleted.ts b/src/deleted.ts",
    "--- a/src/deleted.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-gone one",
    "-gone two",
  ].join("\n");
  const patches = splitDiffPatches(diff);
  assert.deepEqual(patches.map((patch) => patch.path), ["src/a.ts", "src/deleted.ts"]);

  const selected = hunksForLineRange(patches[0]!.patch, "12-16");
  assert.match(selected.join("\n"), /\+new line/);
  assert.match(selected.join("\n"), /-old line/);
  assert.doesNotMatch(selected.join("\n"), /gone/);

  assert.deepEqual(hunksForLineRange(patches[0]!.patch, "100-120"), [
    "(no changed lines in the cited range)",
  ]);
  assert.match(hunksForLineRange(patches[1]!.patch, "1").join("\n"), /gone one/);
  assert.equal(validatePatches(patches)?.length, 2);
  assert.equal(validatePatches([{ path: "", patch: "x" }]), null);
});

test("walkthrough rendering: cited file diffs appear with optional colors", () => {
  const patch = {
    path: "src/auth/policy.ts",
    patch: [
      "diff --git a/src/auth/policy.ts b/src/auth/policy.ts",
      "--- a/src/auth/policy.ts",
      "+++ b/src/auth/policy.ts",
      "@@ -10,3 +12,5 @@",
      " const existing = true;",
      "-const old = 1;",
      "+const policy = 2;",
      "+const guard = 3;",
    ].join("\n"),
  };
  const plain = renderWalkthrough(sampleWalkthrough(), {
    width: 60,
    styled: false,
    patches: [patch],
  });
  assert.ok(plain.some((line) => line.includes("[1] ▾ diff")));
  assert.ok(plain.some((line) => line.includes("+const policy = 2;")));
  assert.ok(plain.some((line) => line.includes("-const old = 1;")));
  for (const line of plain) assert.ok(line.length <= 60, JSON.stringify(line));

  const colored = renderWalkthrough(sampleWalkthrough(), {
    width: 60,
    styled: true,
    patches: [patch],
  });
  assert.ok(colored.some((line) => line.includes("\x1b[32m+const policy")), "additions are green");
  assert.ok(colored.some((line) => line.includes("\x1b[31m-const old")), "deletions are red");
  assert.ok(colored.some((line) => line.includes("\x1b[36m@@")), "hunks are cyan");

  const collapsed = renderWalkthrough(sampleWalkthrough(), {
    width: 60,
    styled: false,
    patches: [patch],
    diffMode: "summary",
  });
  assert.ok(collapsed.some((line) => line.includes("[1] ▸ diff:")));
  assert.ok(!collapsed.some((line) => line.includes("+const policy")));

  const presentedCollapsed = walkthroughRunPresentation(
    {
      stdout: JSON.stringify({ ...sampleWalkthrough(), patches: [patch] }),
      stderr: "",
      error: null,
    },
    60,
    "summary",
  );
  assert.ok(presentedCollapsed.lines.some((line) => line.includes("[1] ▸ diff:")));
  assert.ok(!presentedCollapsed.lines.some((line) => line.includes("+const policy")));
});

test("walkthrough JSON: UI presentation carries diff patches", () => {
  const patch = {
    path: "src/auth/policy.ts",
    patch: ["@@ -12,2 +12,3 @@", " context", "+new line"].join("\n"),
  };
  const parsed = parseWalkthroughJson(
    JSON.stringify({ ...sampleWalkthrough(), patches: [patch] }),
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.patches.length, 1);

  const presented = walkthroughRunPresentation(
    { stdout: JSON.stringify({ ...sampleWalkthrough(), patches: [patch] }), stderr: "", error: null },
    60,
  );
  assert.equal(presented.hold, false);
  assert.ok(presented.lines.some((line) => line.includes("[1] ▾ diff")));
  assert.ok(presented.lines.some((line) => line.includes("+new line")));
});

test("walkthrough rendering: individual diffs toggle over the global mode", () => {
  const patches = [
    {
      path: "src/auth/policy.ts",
      patch: ["@@ -12,2 +12,3 @@", " context", "+policy line"].join("\n"),
    },
    {
      path: "src/api/login.ts",
      patch: ["@@ -1,2 +1,3 @@", " context", "+login line"].join("\n"),
    },
  ];
  const collapsed = renderWalkthrough(sampleWalkthrough(), {
    width: 60,
    styled: false,
    patches,
    diffMode: "summary",
    expandedDiffs: [1],
  });
  assert.ok(collapsed.some((line) => line.includes("[1] ▾ diff")));
  assert.ok(collapsed.some((line) => line.includes("+policy line")));
  assert.ok(collapsed.some((line) => line.includes("[2] ▸ diff:")));
  assert.ok(!collapsed.some((line) => line.includes("+login line")));

  const expanded = renderWalkthrough(sampleWalkthrough(), {
    width: 60,
    styled: false,
    patches,
    diffMode: "full",
    collapsedDiffs: [2],
  });
  assert.ok(expanded.some((line) => line.includes("[1] ▾ diff")));
  assert.ok(expanded.some((line) => line.includes("+policy line")));
  assert.ok(expanded.some((line) => line.includes("[2] ▸ diff:")));
  assert.ok(!expanded.some((line) => line.includes("+login line")));

  assert.equal(diffIndexForLine("   [12] ▸ diff: 4 lines"), 12);
  assert.equal(diffIndexForLine("\x1b[2m     [3] ▾ diff\x1b[22m"), 3);
  assert.equal(diffIndexForLine("   regular line"), null);
});
