import { test } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { cmdSpawn } from "../src/commands/spawn.ts";
import { createTask } from "../src/lib/tasks.ts";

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

function writeConfig(stateRoot: string, config: unknown): void {
  writeFileSync(join(stateRoot, "config.json"), JSON.stringify(config));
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

function assertNothingCreated(parent: string, stateRoot: string): void {
  assert.equal(existsSync(join(parent, "core.worktrees")), false, "no worktrees created");
  assert.equal(existsSync(join(stateRoot, "projects")), false, "no task state written");
}

test("spawn --dry-run: profile settings are resolved and reported; nothing is created", async () => {
  const parent = mkdtempSync(join(tmpdir(), "spawn-dry-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "spawn-dry-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  writeConfig(stateRoot, {
    defaultModel: "cfg-model",
    defaultThinking: "high",
    profiles: {
      "bug-fix": {
        repos: [core],
        prompt: "Fix the login loop",
        closing: "pr",
        review: true,
        model: "profile-model",
        thinking: "low",
      },
    },
  });

  const prevCwd = process.cwd();
  process.chdir(core);
  try {
    const logs = await captureLog(() => cmdSpawn({ slug: "dryrun-a", profile: "bug-fix", dryRun: true }));
    const out = logs.join("\n");
    assert.ok(out.includes("fader spawn (dry run) — nothing will be created and no session started"), out);
    assert.match(out, /task:\s+dryrun-a — NEW \(worktree \+ branch would be created\)/, out);
    assert.match(out, /profile:\s+bug-fix/, out);
    assert.match(out, /prompt:\s+profile prompt \(inline\)/, out);
    // Profile model/thinking win over config defaults.
    assert.match(out, /model:\s+profile-model \(thinking low\)/, out);
    // Profile closing + review are reported.
    assert.match(out, /closing:\s+pr \(commit, push, open DRAFT pull requests\)/, out);
    assert.match(out, /review:\s+on/, out);
    // Profile repos are listed with their planned worktrees.
    assert.ok(out.includes(`core (${core})`), out);
    assert.ok(out.includes(join(parent, "core.worktrees", "dryrun-a")), out);
    assert.match(out, /branch:\s+fader\/dryrun-a from main/, out);
    // The composed prompt contains the resolved task prompt, the conventions
    // document and the pr closing instruction (closing: "pr").
    assert.ok(out.includes("Fix the login loop"), out);
    assert.ok(out.includes("Commit message rules"), out);
    assert.ok(out.includes("create a DRAFT pull request"), out);
    // Nothing was created: no worktree, no branch, no task state, no session.
    assertNothingCreated(parent, stateRoot);
    assert.equal(git(core, ["branch", "--list", "fader/dryrun-a"]).trim(), "");
  } finally {
    process.chdir(prevCwd);
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("spawn --dry-run: explicit flags override the profile; --raw drops conventions and closing", async () => {
  const parent = mkdtempSync(join(tmpdir(), "spawn-dry2-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "spawn-dry2-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const web = initRepo(parent, "web-app");
  writeConfig(stateRoot, {
    defaultModel: "cfg-model",
    defaultThinking: "high",
    profiles: {
      // No review here — the --review flag must turn it on.
      plain: { repos: [core], prompt: "Fix the login loop", model: "profile-model", thinking: "low" },
    },
  });

  const prevCwd = process.cwd();
  process.chdir(core);
  try {
    const logs = await captureLog(() =>
      cmdSpawn({
        slug: "dryrun-b",
        profile: "plain",
        dryRun: true,
        // Explicit flags win over profile values:
        model: "flag-model",
        thinking: "off",
        repos: `${core}:${web}`,
        review: true,
        sandbox: "off",
        monitor: "off",
        fallbackModel: "fb-model",
        raw: true,
      }),
    );
    const out = logs.join("\n");
    assert.match(out, /model:\s+flag-model \(thinking off\)/, out);
    assert.match(out, /review:\s+on/, out); // flag turns it on (profile had none)
    assert.match(out, /sandbox:\s+off \(--sandbox=off\)/, out);
    assert.match(out, /monitoring:\s+off/, out);
    assert.match(out, /fallback:\s+fb-model/, out);
    // --repos overrides the profile's repos: both repos planned, primary first.
    assert.ok(out.includes(`core (${core})`), out);
    assert.ok(out.includes(`web-app (${web})`), out);
    // Multi-repo: the workspace map stays (raw only drops conventions/closing).
    assert.ok(out.includes("You own the following worktrees"), out);
    assert.doesNotMatch(out, /Commit message rules/, out);
    assert.doesNotMatch(out, /When you have finished the task/, out);
    assertNothingCreated(parent, stateRoot);
  } finally {
    process.chdir(prevCwd);
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("spawn --dry-run --issue: resolves the issue, derives the slug, substitutes placeholders", async () => {
  const parent = mkdtempSync(join(tmpdir(), "spawn-dry3-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "spawn-dry3-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");

  // Fake `linear` CLI on PATH: the exact JSON shape parseIssueJson expects.
  const shim = join(parent, "shim");
  mkdirSync(shim, { recursive: true });
  const script = join(shim, "linear");
  writeFileSync(
    script,
    '#!/bin/sh\ncat <<\'JSON\'\n{"identifier":"ACME-123","title":"Fix the login loop","branchName":"alice/acme-123-fix-the-login-loop"}\nJSON\n',
  );
  chmodSync(script, 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = `${shim}:${prevPath}`;

  const prevCwd = process.cwd();
  process.chdir(core);
  try {
    const logs = await captureLog(() =>
      cmdSpawn({
        issue: "ACME-123",
        prompt: "Fix {{title}} for {{issue}} ({{linearBranch}} / {{slug}})",
        dryRun: true,
      }),
    );
    const out = logs.join("\n");
    // The slug comes from Linear's branch name (last segment), and the issue
    // is reported as resolved.
    assert.match(out, /task:\s+acme-123-fix-the-login-loop — NEW/, out);
    assert.match(out, /issue:\s+ACME-123 — Fix the login loop/, out);
    // Every placeholder was substituted in the composed prompt.
    assert.ok(
      out.includes(
        "Fix Fix the login loop for ACME-123 (alice/acme-123-fix-the-login-loop / acme-123-fix-the-login-loop)",
      ),
      out,
    );
    assertNothingCreated(parent, stateRoot);
  } finally {
    process.env.PATH = prevPath;
    process.chdir(prevCwd);
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("spawn --dry-run: unknown placeholders fail the dry run like a real spawn (CLI)", () => {
  const parent = mkdtempSync(join(tmpdir(), "spawn-dry4-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "spawn-dry4-state-"));
  const core = initRepo(parent, "core");
  const shim = join(parent, "shim");
  mkdirSync(shim, { recursive: true });
  const script = join(shim, "linear");
  writeFileSync(script, '#!/bin/sh\necho \'{"identifier":"ACME-9","title":"T","branchName":"acme-9-t"}\'\n');
  chmodSync(script, 0o755);

  const cli = join(import.meta.dirname, "..", "src", "cli.ts");
  let status: number | undefined;
  let stderr = "";
  try {
    execFileSync("node", [cli, "spawn", "--issue", "ACME-9", "--prompt", "Use {{issues}}", "--dry-run"], {
      cwd: core,
      encoding: "utf8",
      env: { ...process.env, FADER_STATE_ROOT: stateRoot, PATH: `${shim}:${process.env.PATH}` },
    });
    status = 0;
  } catch (err) {
    const e = err as { status?: number; stderr?: string };
    status = e.status;
    stderr = e.stderr ?? "";
  }
  assert.equal(status, 1, stderr);
  assert.match(stderr, /unknown prompt placeholder\(s\): \{\{issues\}\}/, stderr);
  assert.equal(existsSync(join(parent, "core.worktrees")), false);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("spawn --dry-run: the CLI flag resolves and prints without creating anything", () => {
  const parent = mkdtempSync(join(tmpdir(), "spawn-dry5-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "spawn-dry5-state-"));
  const core = initRepo(parent, "core");
  writeConfig(stateRoot, { defaultModel: "m", defaultThinking: "max" });

  const cli = join(import.meta.dirname, "..", "src", "cli.ts");
  const stdout = execFileSync("node", [cli, "spawn", "dryrun-cli", "--prompt", "hello", "--dry-run"], {
    cwd: core,
    encoding: "utf8",
    env: { ...process.env, FADER_STATE_ROOT: stateRoot },
  });
  assert.ok(stdout.includes("fader spawn (dry run) — nothing will be created and no session started"), stdout);
  assert.ok(stdout.includes("hello"), stdout);
  assert.equal(existsSync(join(parent, "core.worktrees")), false);
  assert.equal(existsSync(join(stateRoot, "projects")), false);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("spawn --dry-run: an existing task is reported as reused, with its real worktree", async () => {
  const parent = mkdtempSync(join(tmpdir(), "spawn-dry6-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "spawn-dry6-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  const task = await createTask(core, "dryrun-exists");

  const prevCwd = process.cwd();
  process.chdir(core);
  try {
    const logs = await captureLog(() => cmdSpawn({ slug: "dryrun-exists", prompt: "next assignment", dryRun: true }));
    const out = logs.join("\n");
    assert.match(out, /task:\s+dryrun-exists — EXISTS \(would reuse the task and worktree\)/, out);
    assert.ok(out.includes(task.worktree), out);
    assert.match(out, /branch:\s+fader\/dryrun-exists from main/, out);
    // The task record is untouched (still the creation-time state) and no
    // new worktree or run artifacts appeared.
    assert.equal(existsSync(task.worktree), true);
  } finally {
    process.chdir(prevCwd);
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("spawn --dry-run: parameterized profile reports resolved params and merged allowed hosts", async () => {
  const parent = mkdtempSync(join(tmpdir(), "spawn-dry7-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "spawn-dry7-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  writeConfig(stateRoot, {
    defaultModel: "cfg-model",
    defaultThinking: "high",
    sandbox: { allowedHosts: ["global.example.test"] },
    profiles: {
      pentest: {
        repos: [core],
        prompt: "Probe {{target}} on port {{port}} with {{scope}}.",
        params: {
          target: { required: true, description: "Target hostname or URL" },
          port: { default: "8080", description: "Target API port" },
          scope: { default: "authorization", description: "Focus area" },
        },
        sandbox: {
          allowedHosts: [
            "https://{{target}}:{{port}}/api",
            "api.internal.test:{{port}}",
          ],
        },
        closing: "none",
      },
    },
  });

  const prevCwd = process.cwd();
  process.chdir(core);
  try {
    const logs = await captureLog(() =>
      cmdSpawn({
        slug: "dryrun-params",
        profile: "pentest",
        params: ["target=target.example.test"],
        dryRun: true,
      }),
    );
    const out = logs.join("\n");
    // Required supplied value + both defaults, in declaration order.
    assert.match(out, /params:\s+target=target\.example\.test, port=8080, scope=authorization/, out);
    // The prompt got the resolved params, not the raw placeholders.
    assert.ok(
      out.includes("Probe target.example.test on port 8080 with authorization."),
      out,
    );
    assert.doesNotMatch(out, /\{\{target\}\}|\{\{port\}\}|\{\{scope\}\}/, out);
    // Global + profile entries are displayed as one merged allowlist; the
    // URL entry is reduced to host:port.
    assert.match(out, /allowedHosts:\s+global\.example\.test, target\.example\.test:8080, api\.internal\.test:8080/, out);
    assert.ok(out.includes("profile adds: target.example.test:8080, api.internal.test:8080"), out);
    assertNothingCreated(parent, stateRoot);
  } finally {
    process.chdir(prevCwd);
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("spawn --dry-run: missing required param and unknown param fail before creating anything (CLI)", () => {
  const parent = mkdtempSync(join(tmpdir(), "spawn-dry8-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "spawn-dry8-state-"));
  const core = initRepo(parent, "core");
  writeConfig(stateRoot, {
    defaultModel: "m",
    defaultThinking: "max",
    profiles: {
      pentest: {
        prompt: "Probe {{target}}",
        params: { target: { required: true, description: "Target hostname" } },
      },
    },
  });
  const cli = join(import.meta.dirname, "..", "src", "cli.ts");
  const runSpawn = (args: string[]): { status: number; stderr: string } => {
    try {
      execFileSync("node", [cli, "spawn", "dryrun-bad", "--profile", "pentest", "--dry-run", ...args], {
        cwd: core,
        encoding: "utf8",
        env: { ...process.env, FADER_STATE_ROOT: stateRoot },
      });
      return { status: 0, stderr: "" };
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      return { status: e.status ?? -1, stderr: e.stderr ?? "" };
    }
  };
  const missing = runSpawn([]);
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /missing required --param "target".*Target hostname/s);
  const unknown = runSpawn(["--param", "target=x.test", "--param", "typo=y"]);
  assert.equal(unknown.status, 1, unknown.stderr);
  assert.match(unknown.stderr, /unknown --param "typo"/);
  assert.equal(existsSync(join(parent, "core.worktrees")), false);
  assert.equal(existsSync(join(stateRoot, "projects")), false);
  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});
