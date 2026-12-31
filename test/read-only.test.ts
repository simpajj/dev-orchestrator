import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { realPath, seatbeltProfile } from "../src/lib/sandbox/seatbelt.ts";
import type { SandboxPolicy } from "../src/lib/sandbox/types.ts";
import {
  DEFAULT_REPORT_CONVENTIONS,
  reportConventionsDocument,
} from "../src/lib/conventions.ts";
import { REPORT_INSTRUCTION, finalizeReport } from "../src/lib/report.ts";
import { saveConfig, type Config } from "../src/lib/config.ts";
import { resolveProfile } from "../src/lib/profile.ts";
import { createTask } from "../src/lib/tasks.ts";
import { reportPath } from "../src/lib/state.ts";
import { cmdSpawn } from "../src/commands/spawn.ts";
import { cmdReport } from "../src/commands/report.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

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

async function captureLog(fn: () => Promise<void>): Promise<string> {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (msg) => logs.push(String(msg));
  try {
    await fn();
  } finally {
    console.log = origLog;
  }
  return logs.join("\n");
}

function eventsWithFinalMessage(finalMessage: string): string {
  return (
    [
      JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/tmp/x" }),
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Inspecting the code..." }] } }),
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: finalMessage }] } }),
      JSON.stringify({ type: "turn_end", message: { stopReason: "stop" } }),
      JSON.stringify({ type: "agent_settled", aborted: false }),
      "",
    ].join("\n")
  );
}

// --- Seatbelt: read-only worktrees are explicitly denied writes ---------------

test("seatbeltProfile: readOnlyPaths emit explicit write denies after all write allows", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fader-ro-sb-")));
  try {
    const runDir = join(root, "run");
    const wt = join(root, "worktree");
    mkdirSync(runDir);
    mkdirSync(wt);
    const policy: SandboxPolicy = {
      writablePaths: [runDir],
      readOnlyPaths: [wt],
      sessionStorePath: join(runDir, "sessions"),
      gatewayPort: 7777,
    };
    const profile = seatbeltProfile(policy);
    const deny = `(deny file-write* (subpath ${JSON.stringify(realPath(wt))}))`;
    const allowRun = `(allow file-write* (subpath ${JSON.stringify(realPath(runDir))}))`;
    assert.ok(profile.includes(deny), profile);
    assert.ok(profile.includes(allowRun), profile);
    // Deny comes after every write allow (last-match-wins), so an overlapping
    // broad allow (tmpdir/cache) cannot let the read-only worker write.
    assert.ok(profile.indexOf(deny) > profile.lastIndexOf("(allow file-write*"), profile);
    // The worktree is not itself granted write access.
    assert.ok(!profile.includes(`(allow file-write* (subpath ${JSON.stringify(realPath(wt))}))`), profile);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("seatbeltProfile: re-opened paths get metadata-only ancestor allows", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fader-ro-ancestor-")));
  try {
    const denied = join(root, ".fader");
    const runDir = join(denied, "projects", "p", "run");
    mkdirSync(runDir, { recursive: true });
    const policy: SandboxPolicy = {
      writablePaths: [runDir],
      readOnlyPaths: [],
      sessionStorePath: join(runDir, "sessions"),
      gatewayPort: 7777,
      deniedReadPaths: [denied],
      readPathSubpaths: [runDir],
    };
    const profile = seatbeltProfile(policy);
    assert.ok(
      profile.includes(`(allow file-read-metadata (literal ${JSON.stringify(realPath(denied))}))`),
      profile,
    );
    assert.ok(
      profile.includes(
        `(allow file-read-metadata (literal ${JSON.stringify(realPath(join(denied, "projects")))}))`,
      ),
      profile,
    );
    // Data/listing reads stay denied: no broad literal allow and no subpath
    // reopening of the denied root.
    assert.ok(
      !profile.includes(`(allow file-read* (literal ${JSON.stringify(realPath(denied))}))`),
      profile,
    );
    assert.ok(
      !profile.includes(`(allow file-read* (subpath ${JSON.stringify(realPath(denied))}))`),
      profile,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- report conventions and prompt composition -------------------------------

test("DEFAULT_REPORT_CONVENTIONS: low-density verdict-first report rules", () => {
  for (const phrase of [
    /1-3 sentence summary or verdict/i,
    /exact `file:line` path and the relevant symbol/i,
    /3 or more findings/i,
    /Location \| Finding \| Notes/,
    /under 25 words/i,
    /No nested parentheticals and no semicolons/i,
    /## Scope and gaps/,
    /Task format wins/i,
    /JSON, ticket drafts/,
  ]) {
    assert.match(DEFAULT_REPORT_CONVENTIONS, phrase);
  }
});

test("reportConventionsDocument: prompts.report replaces the default section", () => {
  assert.equal(
    reportConventionsDocument({ report: "CUSTOM REPORT RULES" }),
    "# Investigation report conventions\n\nCUSTOM REPORT RULES\n",
  );
  assert.ok(reportConventionsDocument({}).includes(DEFAULT_REPORT_CONVENTIONS));
});

test("spawn dry-run: readOnly profile uses report conventions, forces closing none", async () => {
  const parent = mkdtempSync(join(tmpdir(), "fader-ro-spawn-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "fader-ro-spawn-state-"));
  const prevState = process.env.FADER_STATE_ROOT;
  const prevCwd = process.cwd();
  process.env.FADER_STATE_ROOT = stateRoot;
  try {
    const repo = initRepo(parent, "core");
    const config: Config = {
      defaultModel: "m",
      defaultThinking: "max",
      prompts: { report: "CUSTOM REPORT RULES" },
      profiles: {
        audit: { prompt: "Audit the auth flow.", readOnly: true, closing: "pr" },
        plain: { prompt: "Do the plain task.", closing: "none" },
      },
    };
    saveConfig(config);
    assert.equal(resolveProfile(config, "audit").readOnly, true);
    process.chdir(repo);

    const auditOut = await captureLog(() =>
      cmdSpawn({ slug: "audit-one", profile: "audit", dryRun: true }),
    );
    assert.match(auditOut, /closing:\s+none \(superseded by the read-only report instruction\)/, auditOut);
    assert.match(auditOut, /read-only:\s+on/, auditOut);
    assert.ok(auditOut.includes("CUSTOM REPORT RULES"), auditOut);
    assert.ok(auditOut.includes(REPORT_INSTRUCTION), auditOut);
    assert.ok(auditOut.includes(join(reportPath(repo, "audit-one"))), auditOut);
    // Commit/PR conventions and closing instructions are gone.
    assert.ok(!auditOut.includes("Commit message rules"), auditOut);
    assert.ok(!auditOut.includes("Pull-request description rules"), auditOut);
    assert.ok(!auditOut.includes("gh pr create"), auditOut);
    assert.ok(!auditOut.includes("When you have finished the task, commit your work"), auditOut);

    const flagOut = await captureLog(() =>
      cmdSpawn({ slug: "audit-flag", prompt: "Audit the flag path.", readOnly: true, dryRun: true }),
    );
    assert.match(flagOut, /closing:\s+none \(superseded by the read-only report instruction\)/, flagOut);
    assert.ok(flagOut.includes("Investigation report conventions"), flagOut);
    assert.ok(flagOut.includes("CUSTOM REPORT RULES"), flagOut);

    const rawOut = await captureLog(() =>
      cmdSpawn({ slug: "audit-raw", profile: "audit", raw: true, dryRun: true }),
    );
    // --raw suppresses the report conventions, but the report contract remains.
    assert.ok(!rawOut.includes("CUSTOM REPORT RULES"), rawOut);
    assert.ok(!rawOut.includes("Investigation report conventions"), rawOut);
    assert.ok(rawOut.includes(REPORT_INSTRUCTION), rawOut);

    const plainOut = await captureLog(() =>
      cmdSpawn({ slug: "plain-one", profile: "plain", dryRun: true }),
    );
    assert.match(plainOut, /closing:\s+none \(no closing instruction\)/, plainOut);
    assert.ok(!plainOut.includes("When you have finished the task, commit your work"), plainOut);
    assert.ok(!plainOut.includes("gh pr create"), plainOut);
    assert.ok(!plainOut.includes(REPORT_INSTRUCTION), plainOut);
  } finally {
    process.chdir(prevCwd);
    if (prevState === undefined) delete process.env.FADER_STATE_ROOT;
    else process.env.FADER_STATE_ROOT = prevState;
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

// --- report persistence and retrieval ---------------------------------------

test("finalizeReport + fader report: saves the final assistant text and prints it", async () => {
  const parent = mkdtempSync(join(tmpdir(), "fader-report-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "fader-report-state-"));
  const prevState = process.env.FADER_STATE_ROOT;
  process.env.FADER_STATE_ROOT = stateRoot;
  try {
    const repo = initRepo(parent, "core");
    saveConfig({ defaultModel: "m", defaultThinking: "max" });
    const task = await createTask(repo, "audit-report");

    const runDir = join(parent, "run");
    mkdirSync(runDir, { recursive: true });
    const eventsPath = join(runDir, "events.jsonl");
    const report = "## Verdict\n\nNo authorization bypass found.\n\n## Scope and gaps\n\n- Admin paths were not examined.";
    writeFileSync(eventsPath, eventsWithFinalMessage(report));

    const expected = reportPath(repo, task.id);
    const saved = finalizeReport(expected, eventsPath);
    assert.equal(saved.ok, true);
    if (saved.ok) assert.equal(saved.reportFile, expected);
    assert.equal(readFileSync(expected, "utf8"), report + "\n");

    const out = await captureLog(() => cmdReport({ slug: task.id }));
    assert.equal(out.trimEnd(), report);

    // No final assistant text → refuse to write an empty report.
    const emptyRun = join(parent, "empty-run");
    mkdirSync(emptyRun, { recursive: true });
    const emptyEvents = join(emptyRun, "events.jsonl");
    writeFileSync(emptyEvents, '{"type":"session","id":"s1"}\n');
    const missing = finalizeReport(reportPath(repo, "empty"), emptyEvents);
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.reason, /no report found/);
    assert.equal(existsSync(reportPath(repo, "empty")), false);
  } finally {
    if (prevState === undefined) delete process.env.FADER_STATE_ROOT;
    else process.env.FADER_STATE_ROOT = prevState;
    rmSync(parent, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});
