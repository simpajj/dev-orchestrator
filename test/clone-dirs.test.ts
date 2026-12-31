import { test } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  ENV_BLOCKED_REASON,
  cloneDirsIntoWorktree,
  dryRunCloneSummary,
  isEnvBlockedPath,
  planCloneDirs,
  resolveCloneDirPath,
  validateCloneDir,
} from "../src/lib/clone-dirs.ts";
import { loadConfig, resolveCloneDirs, saveConfig } from "../src/lib/config.ts";
import { resolveProfile } from "../src/lib/profile.ts";
import { createTask } from "../src/lib/tasks.ts";
import { cmdNew } from "../src/commands/new.ts";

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

// --- path validation ---------------------------------------------------------

test("validateCloneDir: accepts and normalizes relative paths", () => {
  assert.equal(validateCloneDir("node_modules"), "node_modules");
  assert.equal(validateCloneDir("  node_modules  "), "node_modules");
  assert.equal(validateCloneDir("./node_modules/"), "node_modules");
  assert.equal(validateCloneDir("packages/app/node_modules"), "packages/app/node_modules");
  assert.equal(validateCloneDir("packages//app/./dist"), "packages/app/dist");
  // "a/../b" stays inside the repo after normalization — allowed.
  assert.equal(validateCloneDir("a/../b"), "b");
});

test("validateCloneDir: rejects absolute paths and .. traversal", () => {
  assert.throws(() => validateCloneDir(""), /empty/);
  assert.throws(() => validateCloneDir("   "), /empty/);
  assert.throws(() => validateCloneDir("/etc"), /relative path, not absolute/);
  assert.throws(() => validateCloneDir("~/projects"), /relative path, not absolute/);
  assert.throws(() => validateCloneDir("C:\\Users"), /relative path, not absolute/);
  assert.throws(() => validateCloneDir("../outside"), /traverse outside/);
  assert.throws(() => validateCloneDir("node_modules/../../etc"), /traverse outside/);
  // Normalizes to the repo root itself — nothing meaningful to clone.
  assert.throws(() => validateCloneDir("node_modules/.."), /repo root itself/);
  assert.throws(() => validateCloneDir("."), /repo root itself/);
});

test("resolveCloneDirPath: resolved path must stay inside the repo root", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "clone-contain-"));
  try {
    assert.equal(resolveCloneDirPath(repoRoot, "node_modules"), "node_modules");
    assert.equal(resolveCloneDirPath(repoRoot, "a/b/c"), join("a", "b", "c"));
    assert.throws(() => resolveCloneDirPath(repoRoot, "../sibling"), /stay inside the repo root|traverse outside/);
    assert.throws(() => resolveCloneDirPath(repoRoot, "/tmp/evil"), /stay inside the repo root|relative path/);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

// --- env-blocking ------------------------------------------------------------

test("isEnvBlockedPath: .env* segments are blocked, others are not", () => {
  assert.equal(isEnvBlockedPath(".env"), true);
  assert.equal(isEnvBlockedPath(".env.local"), true);
  assert.equal(isEnvBlockedPath("packages/app/.env"), true);
  assert.equal(isEnvBlockedPath("dotenv"), false);
  assert.equal(isEnvBlockedPath("node_modules"), false);
  assert.equal(isEnvBlockedPath("env/vars"), false);
});

// --- planning ----------------------------------------------------------------

test("planCloneDirs: clone when source exists and destination does not", () => {
  const base = mkdtempSync(join(tmpdir(), "clone-plan-"));
  try {
    const repoRoot = join(base, "repo");
    const worktree = join(base, "repo.worktrees", "t1");
    mkdirSync(join(repoRoot, "node_modules"), { recursive: true });
    writeFileSync(join(repoRoot, "node_modules", "pkg"), "x");

    const plans = planCloneDirs(repoRoot, worktree, ["node_modules", ".env", "vendor", "/abs", "../esc"]);
    assert.deepEqual(plans.map((p) => [p.entry, p.action, p.code]), [
      ["node_modules", "clone", undefined],
      [".env", "skip", "env"],
      ["vendor", "skip", "missing-src"],
      ["/abs", "skip", "invalid"],
      ["../esc", "skip", "invalid"],
    ]);
    const clone = plans[0]!;
    assert.equal(clone.src, join(repoRoot, "node_modules"));
    assert.equal(clone.dst, join(worktree, "node_modules"));
    assert.equal(plans.find((p) => p.code === "env")?.reason, ENV_BLOCKED_REASON);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("planCloneDirs: skips when the destination already exists, dedupes entries", () => {
  const base = mkdtempSync(join(tmpdir(), "clone-plan2-"));
  try {
    const repoRoot = join(base, "repo");
    const worktree = join(base, "repo.worktrees", "t1");
    mkdirSync(join(repoRoot, "node_modules"), { recursive: true });
    mkdirSync(join(worktree, "node_modules"), { recursive: true });

    const plans = planCloneDirs(repoRoot, worktree, ["node_modules", "./node_modules"]);
    assert.deepEqual(plans.map((p) => [p.entry, p.action, p.code]), [["node_modules", "skip", "exists-dst"]]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// --- config / profile merging --------------------------------------------------

test("resolveCloneDirs: defaults to [], global list, profile override", () => {
  assert.deepEqual(resolveCloneDirs({ defaultModel: "m", defaultThinking: "max" }), []);

  const global = { defaultModel: "m", defaultThinking: "max", worktree: { cloneDirs: ["node_modules"] } };
  assert.deepEqual(resolveCloneDirs(global), ["node_modules"]);
  assert.deepEqual(resolveCloneDirs(global, undefined), ["node_modules"]);
  // No cloneDirs in the profile → global list applies.
  assert.deepEqual(resolveCloneDirs(global, { cloneDirs: undefined }), ["node_modules"]);
  // Profile override wins entirely.
  assert.deepEqual(resolveCloneDirs(global, { cloneDirs: ["vendor", ".cache"] }), ["vendor", ".cache"]);
  // An explicit empty profile list disables cloning for that profile.
  assert.deepEqual(resolveCloneDirs(global, { cloneDirs: [] }), []);
});

test("resolveCloneDirs: trims, drops junk, dedupes by normalized path", () => {
  const cfg = {
    defaultModel: "m",
    defaultThinking: "max",
    worktree: { cloneDirs: [" node_modules ", "./node_modules", "", "  ", 42 as unknown as string, "vendor"] },
  };
  assert.deepEqual(resolveCloneDirs(cfg), ["node_modules", "vendor"]);
});

test("resolveProfile: carries cloneDirs through for spawn-time override", () => {
  const config = {
    defaultModel: "m",
    defaultThinking: "max",
    worktree: { cloneDirs: ["node_modules"] },
    profiles: {
      "fast-ci": { prompt: "do it", cloneDirs: ["vendor"] },
      "no-clone": { prompt: "do it", cloneDirs: [] },
      plain: { prompt: "do it" },
    },
  } as Parameters<typeof resolveProfile>[0];
  assert.deepEqual(resolveProfile(config, "fast-ci").cloneDirs, ["vendor"]);
  assert.deepEqual(resolveProfile(config, "no-clone").cloneDirs, []);
  assert.equal(resolveProfile(config, "plain").cloneDirs, undefined);
  assert.deepEqual(resolveCloneDirs(config, resolveProfile(config, "fast-ci")), ["vendor"]);
  assert.deepEqual(resolveCloneDirs(config, resolveProfile(config, "no-clone")), []);
  assert.deepEqual(resolveCloneDirs(config, resolveProfile(config, "plain")), ["node_modules"]);
});

// --- real cloning --------------------------------------------------------------

test("cloneDirsIntoWorktree: APFS-clones existing dirs into the worktree", async () => {
  const base = mkdtempSync(join(tmpdir(), "clone-real-"));
  try {
    const repoRoot = join(base, "repo");
    const worktree = join(base, "repo.worktrees", "t1");
    mkdirSync(join(repoRoot, "node_modules", "leftpad"), { recursive: true });
    writeFileSync(join(repoRoot, "node_modules", "leftpad", "index.js"), "module.exports = 1;\n");
    mkdirSync(worktree, { recursive: true });

    const outcome = await cloneDirsIntoWorktree(repoRoot, worktree, ["node_modules", ".env.local", "vendor"]);
    assert.deepEqual(outcome.cloned, ["node_modules"]);
    assert.equal(existsSync(join(worktree, "node_modules", "leftpad", "index.js")), true);
    assert.equal(
      readFileSync(join(worktree, "node_modules", "leftpad", "index.js"), "utf8"),
      "module.exports = 1;\n",
    );
    // .env.local does not exist as a source; vendor not configured in repo.
    assert.deepEqual(
      outcome.skipped.map((s) => [s.entry, s.reason]),
      [
        [".env.local", ENV_BLOCKED_REASON],
        ["vendor", "not found in the main repo"],
      ],
    );
    assert.deepEqual(outcome.failed, []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("cloneDirsIntoWorktree: a failed cp warns and continues with the rest", async () => {
  const base = mkdtempSync(join(tmpdir(), "clone-fail-"));
  try {
    const repoRoot = join(base, "repo");
    const worktree = join(base, "repo.worktrees", "t1");
    mkdirSync(join(repoRoot, "locked"), { recursive: true });
    writeFileSync(join(repoRoot, "locked", "f"), "x");
    mkdirSync(join(repoRoot, "node_modules"), { recursive: true });
    writeFileSync(join(repoRoot, "node_modules", "pkg"), "x");
    mkdirSync(worktree, { recursive: true });

    chmodSync(join(repoRoot, "locked"), 0o000); // cp -c -R fails on this one
    try {
      const outcome = await cloneDirsIntoWorktree(repoRoot, worktree, ["locked", "node_modules"]);
      assert.deepEqual(outcome.cloned, ["node_modules"]);
      assert.equal(existsSync(join(worktree, "node_modules", "pkg")), true);
      assert.equal(outcome.failed.length, 1);
      assert.equal(outcome.failed[0]!.entry, "locked");
      assert.match(outcome.failed[0]!.reason, /Permission denied/i);
      assert.equal(existsSync(join(worktree, "locked")), false);
    } finally {
      chmodSync(join(repoRoot, "locked"), 0o755); // let rmSync clean up
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// --- dry-run output ---------------------------------------------------------

test("cmdNew --dry-run: reports which directories would be cloned", async () => {
  const parent = mkdtempSync(join(tmpdir(), "clone-dry-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "clone-dry-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  mkdirSync(join(core, "node_modules"), { recursive: true });
  writeFileSync(join(core, "node_modules", "pkg"), "x");
  saveConfig({
    defaultModel: "m",
    defaultThinking: "max",
    worktree: { cloneDirs: ["node_modules", ".env.local", "../escape", "/abs"] },
  });

  const prevCwd = process.cwd();
  process.chdir(core);
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (msg) => logs.push(String(msg));
  try {
    await cmdNew({ slug: "clone-dry-1", dryRun: true });
  } finally {
    console.log = origLog;
    process.chdir(prevCwd);
  }
  const out = logs.join("\n");
  assert.ok(out.includes("# would clone (APFS): node_modules"), out);
  assert.ok(
    out.includes(`# clone skipped: .env.local — ${ENV_BLOCKED_REASON}`),
    out,
  );
  assert.ok(/# clone skipped: \.\.\/escape — /.test(out), out);
  assert.ok(/# clone skipped: \/abs — /.test(out), out);
  // Dry run must not create anything.
  assert.equal(existsSync(join(parent, "core.worktrees", "clone-dry-1")), false);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

// --- worktree-creation integration -------------------------------------------

test("createTask: clones configured dirs into the NEW worktree", async () => {
  const parent = mkdtempSync(join(tmpdir(), "clone-task-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "clone-task-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  mkdirSync(join(core, "node_modules", "leftpad"), { recursive: true });
  writeFileSync(join(core, "node_modules", "leftpad", "index.js"), "module.exports = 1;\n");
  // Nested .env file: copyEnvFiles only propagates root-level .env* files,
  // so a nested one can only reach the worktree via cloning — which must
  // never happen (env-blocking rules).
  mkdirSync(join(core, "packages", "app"), { recursive: true });
  writeFileSync(join(core, "packages", "app", ".env"), "SECRET=1\n");

  const task = await createTask(core, "clone-task-1", undefined, ["node_modules", "packages/app/.env"]);
  // node_modules cloned; the nested .env never cloned (env-blocking rules).
  assert.equal(existsSync(join(task.worktree, "node_modules", "leftpad", "index.js")), true);
  assert.equal(existsSync(join(task.worktree, "packages", "app", ".env")), false);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("createTask: adopted (already existing) worktrees are not cloned into", async () => {
  const parent = mkdtempSync(join(tmpdir(), "clone-adopt-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "clone-adopt-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  mkdirSync(join(core, "node_modules"), { recursive: true });
  writeFileSync(join(core, "node_modules", "pkg"), "x");

  // Pre-register the worktree at the standard path on the standard branch —
  // createTask adopts it in place instead of creating a new worktree.
  const wt = join(parent, "core.worktrees", "adopted-clone");
  git(core, ["branch", "fader/adopted-clone", "main"]);
  git(core, ["worktree", "add", "-q", wt, "fader/adopted-clone"]);

  await createTask(core, "adopted-clone", undefined, ["node_modules"]);
  assert.equal(existsSync(join(wt, "node_modules")), false);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("config round-trips worktree.cloneDirs", () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-config-clone-"));
  process.env.FADER_STATE_ROOT = dir;
  try {
    saveConfig({
      defaultModel: "m",
      defaultThinking: "max",
      worktree: { cloneDirs: ["node_modules", "vendor"] },
    });
    assert.deepEqual(loadConfig().worktree?.cloneDirs, ["node_modules", "vendor"]);
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(dir, { recursive: true, force: true });
  }
});
