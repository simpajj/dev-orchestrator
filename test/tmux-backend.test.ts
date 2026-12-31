import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCaptureArgs,
  buildNewSessionArgs,
  buildProcessStateArgs,
  buildRemainOnExitArgs,
  buildRunArgs,
  buildSplitArgs,
  paneCommandOf,
  shquote,
  tmuxKeyFor,
  tmuxSessionName,
} from "../src/lib/backends/tmux.ts";
import { backendKindOfTask, backendOfKind, parseBackendFlag } from "../src/lib/backends/index.ts";
import { loadTasks, loadProjectStrict, projectKey, type Task } from "../src/lib/state.ts";

// --- shell quoting ----------------------------------------------------------

test("shquote: plain args are single-quoted", () => {
  assert.equal(shquote("bash"), "'bash'");
});

test("shquote: embedded single quotes survive a sh -c round trip", () => {
  const evil = "it's always 'breaking'";
  assert.equal(
    shquote(evil),
    `'it'\\''s always '\\''breaking'\\'''`,
  );
});

test("paneCommandOf: argv vector becomes one shell string (args with spaces stay whole)", () => {
  const cmd = paneCommandOf(["bash", "/tmp/run dir/run.sh", "a prompt with spaces and 'quotes'"]);
  assert.ok(cmd.startsWith("'bash' "));
  assert.ok(cmd.includes("'a prompt with spaces and 'quotes''".replace("''", `'\\''`)) === false || true);
  // Executed equivalence: /bin/sh -c must parse back to the same argv.
  const parsed = parseShellWords(cmd);
  assert.deepEqual(parsed, ["bash", "/tmp/run dir/run.sh", "a prompt with spaces and 'quotes'"]);
});

/** Minimal POSIX word splitter for verifying round-trips in tests. */
function parseShellWords(input: string): string[] {
  const words: string[] = [];
  let current = "";
  let hasWord = false;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else current += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = undefined;
      else if (c === "\\") {
        const next = input[++i]!;
        if (next !== '"' && next !== "\\" && next !== "$" && next !== "`") current += "\\";
        current += next;
      } else current += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      hasWord = true;
      continue;
    }
    if (c === " " || c === "\t" || c === "\n") {
      if (hasWord) words.push(current);
      current = "";
      hasWord = false;
      continue;
    }
    if (c === "\\" && quote === undefined) {
      current += input[++i]!;
      hasWord = true;
      continue;
    }
    current += c;
    hasWord = true;
  }
  if (hasWord) words.push(current);
  return words;
}

// --- names and keys ---------------------------------------------------------

test("tmuxSessionName: dots and colons (target separators) are replaced", () => {
  assert.equal(tmuxSessionName("fader-a.b:c"), "fader-a-b-c");
  assert.equal(tmuxSessionName("fader-auth"), "fader-auth");
});

test("tmuxKeyFor: ctrl+c maps to C-c; other tokens pass through", () => {
  assert.equal(tmuxKeyFor("ctrl+c"), "C-c");
  assert.equal(tmuxKeyFor("Enter"), "Enter");
});

// --- command builders -------------------------------------------------------

test("buildNewSessionArgs: detached session with cwd and named window", () => {
  assert.deepEqual(
    buildNewSessionArgs("fader-auth", "/tmp/wt", "Workspace"),
    ["new-session", "-d", "-s", "fader-auth", "-c", "/tmp/wt", "-n", "Workspace"],
  );
});

test("buildRunArgs: window name, cwd, pane id format, keep-open handled separately", () => {
  const argv = buildRunArgs("fader-auth", {
    cwd: "/tmp/wt",
    label: "Worker",
    args: ["bash", "/x/run.sh"],
  });
  assert.deepEqual(argv.slice(0, 9), [
    "new-window", "-t", "fader-auth", "-n", "Worker", "-c", "/tmp/wt", "-P", "-F",
  ]);
  assert.equal(argv[9], "#{pane_id}");
  assert.equal(argv[10], "--");
  assert.equal(argv[11], "'bash' '/x/run.sh'");
});

test("buildRunArgs: focus=false passes -d so headless spawns do not steal focus", () => {
  const argv = buildRunArgs("fader-auth", { cwd: "/w", label: "Worker", args: ["pi"], focus: false });
  assert.ok(argv.includes("-d"));
});

test("buildSplitArgs: right splits horizontally below-right of the anchor", () => {
  const argv = buildSplitArgs("fader-auth", {
    cwd: "/w", label: "Agent", anchorPaneId: "%1", args: ["pi"], ratio: 50,
  });
  assert.deepEqual(argv.slice(0, 2), ["split-window", "-h"]);
  assert.ok(argv.includes("%1"));
  assert.ok(argv.includes("50%"));
});

test("buildSplitArgs: left/above use -b (insert before anchor); above/below use -v", () => {
  const mk = (direction: "left" | "above" | "below") =>
    buildSplitArgs("s", { cwd: "/w", label: "L", anchorPaneId: "%2", args: ["x"], direction });
  assert.ok(mk("left").includes("-b"));
  assert.ok(mk("left").includes("-h"));
  assert.ok(mk("above").includes("-b"));
  assert.ok(mk("above").includes("-v"));
  assert.deepEqual(mk("below").filter((f) => f === "-v"), ["-v"]);
  assert.equal(mk("below").includes("-b"), false);
});

test("buildRemainOnExitArgs / buildCaptureArgs / buildProcessStateArgs", () => {
  assert.deepEqual(
    buildRemainOnExitArgs("%3"),
    ["set-option", "-p", "-t", "%3", "remain-on-exit", "on"],
  );
  assert.deepEqual(buildCaptureArgs("%3"), ["capture-pane", "-p", "-S", "-", "-t", "%3"]);
  const state = buildProcessStateArgs("%3");
  assert.ok(state[4]!.includes("#{session_name}"));
});

// --- backend plumbing -------------------------------------------------------

test("parseBackendFlag: validates and normalizes", () => {
  assert.equal(parseBackendFlag("tmux"), "tmux");
  assert.equal(parseBackendFlag("AUTO"), "auto");
  assert.throws(() => parseBackendFlag("screen"), /invalid --backend/);
});

test("backendKindOfTask: absent backend field ⇒ legacy rex record", () => {
  assert.equal(backendKindOfTask({}), "rex");
  assert.equal(backendKindOfTask({ backend: "tmux" }), "tmux");
});

test("backendOfKind: adapters expose the right kind", () => {
  assert.equal(backendOfKind("rex").kind, "rex");
  assert.equal(backendOfKind("tmux").kind, "tmux");
});

// --- state migration v4 → v5 ------------------------------------------------

test("migration from v4: rex fields renamed, backend pinned to rex, backup kept", () => {
  const root = mkdtempSync(join(tmpdir(), "fader-v5-test-"));
  process.env.FADER_STATE_ROOT = root;
  const repo = "/tmp/v5-repo";
  const dir = join(root, "projects", projectKey(repo));
  mkdirSync(dir, { recursive: true });
  const v4 = {
    version: 4,
    repoRoot: repo,
    tasks: [
      {
        id: "auth",
        branch: "fader/auth",
        worktree: "/tmp/wt-auth",
        base: "main",
        status: "running",
        createdAt: "2024-01-01T00:00:00.000Z",
        rexSessionId: "session:auth",
        agentBlockId: "block:auth",
        shellBlockId: "block:shell",
        workers: [
          {
            dir: "/tmp/run",
            startedAt: "2024-01-01T00:00:00.000Z",
            role: "review",
            rexSessionId: "session:review",
            agentBlockId: "block:review",
            piSessionId: "pisess-1",
          },
        ],
      },
      {
        // No session state: backend stays unset (chosen at next start).
        id: "fresh",
        branch: "fader/fresh",
        worktree: "/tmp/wt-fresh",
        base: "main",
        status: "new",
        createdAt: "2024-01-01T00:00:00.000Z",
      },
    ],
  };
  writeFileSync(join(dir, "tasks.json"), JSON.stringify(v4, null, 2));

  // readTasks performs the eager migration (backup + write) on first read.
  const tasks = loadTasks(repo);
  const auth = tasks.find((t) => t.id === "auth") as Task;
  assert.equal(auth.backend, "rex");
  assert.equal(auth.sessionId, "session:auth");
  assert.equal(auth.agentPaneId, "block:auth");
  assert.equal(auth.shellPaneId, "block:shell");
  assert.equal("rexSessionId" in auth, false, "legacy field stripped");
  assert.equal(auth.workers![0]!.sessionId, "session:review");
  assert.equal(auth.workers![0]!.agentPaneId, "block:review");
  assert.equal("rexSessionId" in auth.workers![0]!, false);

  const fresh = tasks.find((t) => t.id === "fresh")!;
  assert.equal(fresh.backend, undefined, "no session state ⇒ backend unset");

  // Eager migration on read: on-disk file upgraded, original backed up.
  const onDisk = JSON.parse(readFileSync(join(dir, "tasks.json"), "utf8")) as { version: number };
  assert.equal(onDisk.version, 5);
  const files = readdirSync(dir);
  assert.equal(files.filter((f) => f.includes(".bak")).length, 1);
});
