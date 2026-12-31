import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parseFindings, planReviewFix, reviewFixPrompt, type ReviewFixInput } from "../src/lib/review/findings.ts";
import { resolveExecution } from "../src/lib/config.ts";
import { createTask } from "../src/lib/tasks.ts";
import { upsertTask } from "../src/lib/state.ts";

const FINDINGS_MD = `# Review: rfix-1

## Summary
The change adds a sync worker; overall sound, two real bugs found.

## Findings

### [blocking] Retry swallows the last error
- File: src/sync.ts:42
- Rationale: the catch block drops the original error, so failures are undebuggable.
- Suggested remediation: rethrow with the original error attached.

### [blocking] Off-by-one in batch slicing
- File: src/sync.ts:88
- Rationale: the last batch item is silently skipped when size divides evenly.
- Suggested remediation: use ceil instead of floor.

### [minor] Magic retry constant
- File: src/sync.ts:30
- Rationale: the retry count is an inline literal.
- Suggested remediation: hoist to a named constant.

### [info] Function is long
- File: src/sync.ts:20-120
- Rationale: readability only.
`;

function fixInput(overrides: Partial<ReviewFixInput> = {}): ReviewFixInput {
  return {
    task: { id: "rfix-1", status: "stopped", reviewFixAttempts: 0 },
    reviewRun: { dir: "/state/reviews/rfix-1/run-1", outcome: "completed" },
    findingsText: FINDINGS_MD,
    maxAttempts: 2,
    ...overrides,
  };
}

// --- finding extraction ------------------------------------------------------

test("parseFindings: extracts summary, severities, titles and full section text", () => {
  const doc = parseFindings(FINDINGS_MD);
  assert.equal(doc.summary, "The change adds a sync worker; overall sound, two real bugs found.");
  assert.deepEqual(doc.counts, { blocking: 2, minor: 1, info: 1 });
  assert.deepEqual(
    doc.findings.map((f) => [f.severity, f.title]),
    [
      ["blocking", "Retry swallows the last error"],
      ["blocking", "Off-by-one in batch slicing"],
      ["minor", "Magic retry constant"],
      ["info", "Function is long"],
    ],
  );
  // Each finding keeps its heading and body verbatim (fed back to the worker).
  const first = doc.findings[0]!;
  assert.ok(first.text.startsWith("### [blocking] Retry swallows the last error"), first.text);
  assert.ok(first.text.includes("- File: src/sync.ts:42"), first.text);
  assert.ok(first.text.includes("- Suggested remediation: rethrow"), first.text);
  assert.equal(first.suggestion, "rethrow with the original error attached.");
  // Sections do not bleed into each other.
  assert.ok(!doc.findings[0]!.text.includes("Off-by-one"), doc.findings[0]!.text);
});

test("parseFindings: suggested remediation joins wrapped continuation lines", () => {
  const doc = parseFindings(
    "## Findings\n\n### [minor] Wrapped\n- File: a.ts:1\n" +
      "- Suggested remediation: use the helper\n  and add a regression test.\n" +
      "- Rationale: the inline version drifts.\n",
  );
  assert.equal(doc.findings[0]!.suggestion, "use the helper and add a regression test.");
});

test("parseFindings: 'None.' and heading-less documents yield zero findings", () => {
  const none = parseFindings("# Review: x\n\n## Summary\nLooks good.\n\n## Findings\nNone.\n");
  assert.deepEqual(none.counts, { blocking: 0, minor: 0, info: 0 });
  assert.deepEqual(none.findings, []);

  const empty = parseFindings("garbage without any headings");
  assert.deepEqual(empty.counts, { blocking: 0, minor: 0, info: 0 });
  assert.equal(empty.summary, "");
});

// --- refusal cases -----------------------------------------------------------

test("planReviewFix: refuses when no review run exists", () => {
  const plan = planReviewFix(fixInput({ reviewRun: null, findingsText: null }));
  assert.equal(plan.ok, false);
  if (!plan.ok) assert.match(plan.reason, /has no review run.*fader review rfix-1 --force/s);
});

test("planReviewFix: refuses while the review is still running or launching", () => {
  for (const reviewStatus of ["running", "starting"]) {
    const plan = planReviewFix(fixInput({ task: { id: "rfix-1", workflow: { reviewStatus } } }));
    assert.equal(plan.ok, false);
    if (!plan.ok) assert.match(plan.reason, /review is (still running|launching)/, reviewStatus);
  }
});

test("planReviewFix: refuses while an implementation worker is active", () => {
  const plan = planReviewFix(fixInput({ task: { id: "rfix-1", status: "running" } }));
  assert.equal(plan.ok, false);
  if (!plan.ok) assert.match(plan.reason, /appears active — check fader status rfix-1 --deep/);
});

test("planReviewFix: refuses when the review wrote no findings file", () => {
  const plan = planReviewFix(fixInput({ findingsText: null }));
  assert.equal(plan.ok, false);
  if (!plan.ok) {
    assert.match(plan.reason, /wrote no findings file/);
    assert.match(plan.reason, /\/state\/reviews\/rfix-1\/run-1\/findings\.md missing/);
  }
});

test("planReviewFix: refuses when there are no blocking findings", () => {
  const minorOnly = planReviewFix(
    fixInput({
      findingsText: "## Summary\nFine.\n\n## Findings\n\n### [minor] Nit\n- File: a.ts:1\n",
    }),
  );
  assert.equal(minorOnly.ok, false);
  if (!minorOnly.ok) assert.match(minorOnly.reason, /no blocking findings \(1 minor, 0 info\) — nothing to fix/);

  const none = planReviewFix(
    fixInput({ findingsText: "## Summary\nFine.\n\n## Findings\nNone.\n" }),
  );
  assert.equal(none.ok, false);
  if (!none.ok) assert.match(none.reason, /no blocking findings/);
});

// --- attempt cap -------------------------------------------------------------

test("planReviewFix: enforces the review-fix attempt cap", () => {
  const capped = planReviewFix(fixInput({ task: { id: "rfix-1", reviewFixAttempts: 2 } }));
  assert.equal(capped.ok, false);
  if (!capped.ok) {
    assert.match(capped.reason, /review-fix attempt cap reached for "rfix-1" \(2 of max 2\)/);
    assert.match(capped.reason, /execution\.recovery\.maxReviewFixAttempts/);
  }

  // One attempt left → allowed.
  const oneLeft = planReviewFix(fixInput({ task: { id: "rfix-1", reviewFixAttempts: 1 } }));
  assert.equal(oneLeft.ok, true);

  // Attempts absent on legacy records read as 0.
  const fresh = planReviewFix(fixInput({ task: { id: "rfix-1" } }));
  assert.equal(fresh.ok, true);

  // A raised config cap raises the ceiling.
  const raised = planReviewFix(fixInput({ task: { id: "rfix-1", reviewFixAttempts: 3 }, maxAttempts: 5 }));
  assert.equal(raised.ok, true);
});

test("resolveExecution: maxReviewFixAttempts defaults to 2 and is overridable", () => {
  assert.equal(resolveExecution(undefined).recovery.maxReviewFixAttempts, 2);
  assert.equal(
    resolveExecution({ recovery: { maxReviewFixAttempts: 5 } }).recovery.maxReviewFixAttempts,
    5,
  );
});

// --- prompt composition ------------------------------------------------------

test("reviewFixPrompt: blocking verbatim, minor labeled non-blocking, commit instruction", () => {
  const doc = parseFindings(FINDINGS_MD);
  const prompt = reviewFixPrompt("rfix-1", "/state/reviews/rfix-1/run-1", doc);
  // Blocking findings included verbatim.
  assert.ok(prompt.includes("### [blocking] Retry swallows the last error"), prompt);
  assert.ok(prompt.includes("- Rationale: the catch block drops the original error"), prompt);
  assert.ok(prompt.includes("### [blocking] Off-by-one in batch slicing"), prompt);
  // Minor findings ride along, clearly marked non-blocking.
  assert.ok(prompt.includes("## Minor findings (non-blocking)"), prompt);
  assert.ok(prompt.includes("### [minor] Magic retry constant"), prompt);
  assert.match(prompt, /Fix these only if trivial/, prompt);
  // Info findings are not carried into the fix prompt.
  assert.ok(!prompt.includes("Function is long"), prompt);
  // The worker is told to address findings and commit, and where the record is.
  assert.match(prompt, /address every one/i);
  assert.match(prompt, /commit your work/);
  assert.ok(prompt.includes("/state/reviews/rfix-1/run-1/findings.md"), prompt);
  // A review with no minor findings omits that section.
  const blockingOnly = reviewFixPrompt(
    "rfix-1",
    "/state/reviews/rfix-1/run-1",
    parseFindings("## Findings\n\n### [blocking] Only blocker\n- File: a.ts:1\n"),
  );
  assert.ok(!blockingOnly.includes("Minor findings"), blockingOnly);
});

test("planReviewFix: --ignore drops only the named findings from the prompt", () => {
  const plan = planReviewFix(fixInput({ ignore: "2" }));
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.ok(plan.prompt.includes("Retry swallows the last error"));
  assert.ok(!plan.prompt.includes("Off-by-one in batch slicing"));
  // Minor findings still ride along; the worker is told the rest is out of scope.
  assert.ok(plan.prompt.includes("Magic retry constant"));
  assert.match(plan.prompt, /Address only the findings listed below/);
});

test("planReviewFix: --ignore can drop a minor finding without dropping blockers", () => {
  const plan = planReviewFix(fixInput({ ignore: "3" }));
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.ok(plan.prompt.includes("Retry swallows the last error"));
  assert.ok(plan.prompt.includes("Off-by-one in batch slicing"));
  assert.ok(!plan.prompt.includes("Magic retry constant"));
  assert.ok(!plan.prompt.includes("Minor findings (non-blocking)"));
});

test("planReviewFix: --only narrows the prompt to the selected findings", () => {
  const plan = planReviewFix(fixInput({ only: "2" }));
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.ok(!plan.prompt.includes("Retry swallows the last error"));
  assert.ok(plan.prompt.includes("Off-by-one in batch slicing"));
  assert.ok(!plan.prompt.includes("Magic retry constant"));
});

test("planReviewFix: selection validation is explicit", () => {
  const both = planReviewFix(fixInput({ only: "1", ignore: "2" }));
  assert.equal(both.ok, false);
  if (!both.ok) assert.match(both.reason, /use --only or --ignore, not both/);

  const range = planReviewFix(fixInput({ ignore: "9" }));
  assert.equal(range.ok, false);
  if (!range.ok) assert.match(range.reason, /finding 9 does not exist — the latest review has 4 findings/);

  const malformed = planReviewFix(fixInput({ ignore: "1,x" }));
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.match(malformed.reason, /--ignore expects one or more 1-based finding numbers/);

  const zero = planReviewFix(fixInput({ only: "0" }));
  assert.equal(zero.ok, false);
  if (!zero.ok) assert.match(zero.reason, /--only expects one or more 1-based finding numbers/);
});

test("planReviewFix: a selection that removes every blocker is refused", () => {
  const plan = planReviewFix(fixInput({ ignore: "1,2" }));
  assert.equal(plan.ok, false);
  if (!plan.ok) assert.match(plan.reason, /selected findings contain no blocking findings/);
});

// --- CLI wiring (refusal paths — no worker is ever launched) -------------------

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

/** Fabricate a reviewed task: workflow done + one completed review run with
 *  a findings file under ~/.fader/reviews/<task-id>/. */
async function fabricateReviewedTask(core: string, slug: string, findings: string, attempts = 0): Promise<string> {
  const stateRoot = process.env.FADER_STATE_ROOT!;
  const reviewDir = join(stateRoot, "reviews", slug, "2026-12-04T10-00-00");
  mkdirSync(reviewDir, { recursive: true });
  writeFileSync(join(reviewDir, "findings.md"), findings);
  const task = await createTask(core, slug);
  task.workflow = { review: true, stage: "done", reviewStatus: "done" };
  task.reviewFixAttempts = attempts;
  task.workers = [
    ...(task.workers ?? []),
    { dir: reviewDir, startedAt: "2026-12-04T10:00:00.000Z", role: "review" as const, outcome: "completed" as const },
  ];
  upsertTask(core, task);
  return reviewDir;
}

function runCli(args: string[], cwd: string, stateRoot: string): { status: number; stderr: string } {
  const cli = join(import.meta.dirname, "..", "src", "cli.ts");
  try {
    execFileSync("node", [cli, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, FADER_STATE_ROOT: stateRoot },
    });
    return { status: 0, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stderr?: string };
    return { status: e.status ?? -1, stderr: e.stderr ?? "" };
  }
}

test("fader retry --from-review (CLI): refuses when the review found no blocking findings", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rfix-cli1-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "rfix-cli1-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  await fabricateReviewedTask(
    core,
    "rfix-noblock",
    "## Summary\nFine.\n\n## Findings\n\n### [minor] Nit\n- File: a.ts:1\n",
  );

  const res = runCli(["retry", "rfix-noblock", "--from-review"], core, stateRoot);
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /no blocking findings \(1 minor, 0 info\) — nothing to fix/, res.stderr);
  // Refusal must not have launched anything or counted an attempt.
  assert.equal(existsSync(join(parent, "core.worktrees")), true); // worktree from createTask only
  assert.ok(!res.stderr.includes("Retrying rfix-noblock from review findings"), res.stderr);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("fader retry --from-review (CLI): validates --only/--ignore selection", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rfix-cli-select-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "rfix-cli-select-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  await fabricateReviewedTask(core, "rfix-select", FINDINGS_MD);

  const range = runCli(["retry", "rfix-select", "--from-review", "--ignore", "9"], core, stateRoot);
  assert.equal(range.status, 1, range.stderr);
  assert.match(range.stderr, /finding 9 does not exist — the latest review has 4 findings/, range.stderr);

  const both = runCli(
    ["retry", "rfix-select", "--from-review", "--only", "1", "--ignore", "2"],
    core,
    stateRoot,
  );
  assert.equal(both.status, 1, both.stderr);
  assert.match(both.stderr, /use --only or --ignore, not both/, both.stderr);

  const noSeed = runCli(["retry", "rfix-select", "--ignore", "2"], core, stateRoot);
  assert.equal(noSeed.status, 1, noSeed.stderr);
  assert.match(noSeed.stderr, /--only\/--ignore require --from-review/, noSeed.stderr);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("fader retry --from-review (CLI): refuses when the attempt cap is reached", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rfix-cli2-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "rfix-cli2-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  await fabricateReviewedTask(core, "rfix-capped", FINDINGS_MD, 2); // 2 of default max 2

  const res = runCli(["retry", "rfix-capped", "--from-review"], core, stateRoot);
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /review-fix attempt cap reached for "rfix-capped" \(2 of max 2\)/, res.stderr);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});

test("fader retry --from-review (CLI): refuses when no review exists at all", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rfix-cli3-"));
  const stateRoot = mkdtempSync(join(tmpdir(), "rfix-cli3-state-"));
  process.env.FADER_STATE_ROOT = stateRoot;
  const core = initRepo(parent, "core");
  await createTask(core, "rfix-noreview");

  const res = runCli(["retry", "rfix-noreview", "--from-review"], core, stateRoot);
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /has no review run/, res.stderr);

  rmSync(parent, { recursive: true, force: true });
  rmSync(stateRoot, { recursive: true, force: true });
});
