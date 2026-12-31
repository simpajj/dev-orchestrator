import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  DEFAULT_MAX_CHECK_LOG_CHARS,
  extractActionsRunIds,
  failedCheckRuns,
  parseCheckRunsJson,
  parsePrListJson,
  parseReviewThreadsJson,
  planSyncPr,
  syncPrPrompt,
  truncateLog,
  unresolvedReviewThreads,
  type ReviewThread,
} from "../src/lib/github.ts";

// --- fixtures ---------------------------------------------------------------

const PR_LIST_JSON = JSON.stringify([
  {
    number: 42,
    url: "https://github.com/acme/core/pull/42",
    title: "Fix the login retry path",
    headRefName: "fader/fix-login",
    headRefOid: "abc123",
    baseRefName: "main",
    isDraft: false,
  },
]);

const REVIEW_THREADS_JSON = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          nodes: [
            {
              isResolved: false,
              path: "src/auth/retry.ts",
              line: 42,
              originalLine: 40,
              comments: {
                nodes: [
                  {
                    author: { login: "alice" },
                    body: "This retry can loop forever when the server keeps returning 503.",
                    createdAt: "2026-12-01T10:00:00Z",
                  },
                  {
                    author: { login: "bob" },
                    body: "Agreed — add a bounded attempt count.",
                    createdAt: "2026-12-01T10:05:00Z",
                  },
                ],
              },
            },
            {
              isResolved: true,
              path: "src/auth/login.ts",
              line: 12,
              comments: {
                nodes: [{ author: { login: "carol" }, body: "Already fixed." }],
              },
            },
            {
              isResolved: false,
              path: "src/http/client.ts",
              line: null,
              originalLine: 88,
              comments: {
                nodes: [
                  { author: null, body: "Please cover the timeout branch too." },
                  { author: { login: "dave" }, body: "" },
                ],
              },
            },
          ],
        },
      },
    },
  },
});

const CHECK_RUNS_JSON = JSON.stringify({
  total_count: 4,
  check_runs: [
    {
      id: 101,
      name: "unit tests",
      status: "completed",
      conclusion: "failure",
      details_url: "https://github.com/acme/core/actions/runs/111/job/222",
      app: { slug: "github-actions" },
      output: { title: "3 tests failed", summary: "retry.test.ts: expected 3 attempts" },
    },
    {
      id: 102,
      name: "lint",
      status: "completed",
      conclusion: "success",
      details_url: "https://github.com/acme/core/actions/runs/111/job/223",
      app: { slug: "github-actions" },
    },
    {
      id: 103,
      name: "build",
      status: "completed",
      conclusion: "timed_out",
      details_url: "https://github.com/acme/core/actions/runs/333",
      app: { slug: "github-actions" },
    },
    {
      id: 104,
      name: "external-ci",
      status: "completed",
      conclusion: "failure",
      details_url: "https://circleci.example.com/build/9",
      app: { slug: "circleci" },
    },
  ],
});

// A `gh pr checks --json name,state,bucket,link` style fixture.
const GH_PR_CHECKS_JSON = JSON.stringify([
  {
    name: "integration",
    state: "FAILURE",
    bucket: "fail",
    link: "https://github.com/acme/core/actions/runs/444/job/555",
  },
  {
    name: "docs",
    state: "SUCCESS",
    bucket: "pass",
    link: "https://github.com/acme/core/actions/runs/444/job/556",
  },
]);

// --- PR list ---------------------------------------------------------------

test("parsePrListJson: extracts the open PR and its head branch/commit", () => {
  const prs = parsePrListJson(PR_LIST_JSON);
  assert.equal(prs.length, 1);
  assert.deepEqual(prs[0], {
    number: 42,
    url: "https://github.com/acme/core/pull/42",
    title: "Fix the login retry path",
    headRefName: "fader/fix-login",
    headRefOid: "abc123",
    baseRefName: "main",
  });
  assert.throws(() => parsePrListJson("not json"), /invalid JSON/);
  assert.throws(() => parsePrListJson('{"unexpected":true}'), /unexpected JSON shape/);
});

// --- review comments -------------------------------------------------------

test("parseReviewThreadsJson: keeps path/line/author/body and filters resolved threads", () => {
  const all = parseReviewThreadsJson(REVIEW_THREADS_JSON);
  assert.equal(all.length, 3);

  const unresolved = unresolvedReviewThreads(all);
  assert.equal(unresolved.length, 2);
  const first = unresolved[0]!;
  assert.equal(first.path, "src/auth/retry.ts");
  assert.equal(first.line, 42);
  assert.equal(first.isResolved, false);
  assert.deepEqual(
    first.comments.map((c) => [c.author, c.body]),
    [
      ["alice", "This retry can loop forever when the server keeps returning 503."],
      ["bob", "Agreed — add a bounded attempt count."],
    ],
  );

  // GraphQL `line` is null on outdated threads; originalLine is the fallback.
  const outdated = unresolved[1]!;
  assert.equal(outdated.path, "src/http/client.ts");
  assert.equal(outdated.line, 88);
  // Deleted authors become "ghost"; an empty reply body is preserved.
  assert.deepEqual(
    outdated.comments.map((c) => [c.author, c.body]),
    [
      ["ghost", "Please cover the timeout branch too."],
      ["dave", ""],
    ],
  );
});

test("parseReviewThreadsJson: REST review-comment objects become unresolved threads", () => {
  const rest = JSON.stringify([
    {
      id: 9001,
      path: "src/rest.ts",
      line: 17,
      body: "This branch needs a null check.",
      user: { login: "erin" },
    },
  ]);
  const threads = parseReviewThreadsJson(rest);
  assert.equal(threads.length, 1);
  assert.equal(threads[0]!.path, "src/rest.ts");
  assert.equal(threads[0]!.line, 17);
  assert.equal(threads[0]!.isResolved, false);
  assert.deepEqual(threads[0]!.comments, [
    { author: "erin", body: "This branch needs a null check." },
  ]);
});

// --- check runs ------------------------------------------------------------

test("parseCheckRunsJson: REST check runs — failed Actions only, run/job ids extracted", () => {
  const checks = parseCheckRunsJson(CHECK_RUNS_JSON);
  assert.equal(checks.length, 4);

  const failed = failedCheckRuns(checks);
  assert.deepEqual(
    failed.map((c) => [c.name, c.conclusion, c.runId, c.jobId]),
    [
      ["unit tests", "failure", 111, 222],
      ["build", "timed_out", 333, undefined],
    ],
  );
  // The non-Actions failure is not a GitHub Actions check.
  assert.ok(!failed.some((c) => c.name === "external-ci"));
  // Successful checks stay out of the follow-up.
  assert.ok(!failed.some((c) => c.name === "lint"));
  // Output text survives as a fallback when no log can be fetched.
  assert.match(failed[0]!.outputText ?? "", /3 tests failed/);
});

test("parseCheckRunsJson: gh pr checks shape (state/bucket/link) normalizes", () => {
  const checks = parseCheckRunsJson(GH_PR_CHECKS_JSON);
  assert.equal(checks.length, 2);
  assert.equal(checks[0]!.conclusion, "failure");
  assert.equal(checks[0]!.runId, 444);
  assert.equal(checks[0]!.jobId, 555);
  assert.equal(checks[1]!.conclusion, "success");
  assert.deepEqual(
    failedCheckRuns(checks).map((c) => c.name),
    ["integration"],
  );
});

test("extractActionsRunIds: run-only and run/job URLs", () => {
  assert.deepEqual(extractActionsRunIds("https://github.com/a/b/actions/runs/12"), { runId: 12 });
  assert.deepEqual(extractActionsRunIds("https://github.com/a/b/actions/runs/12/job/34"), { runId: 12, jobId: 34 });
  assert.deepEqual(extractActionsRunIds("https://circleci.example.com/build/9"), {});
  assert.deepEqual(extractActionsRunIds(undefined), {});
});

// --- log truncation --------------------------------------------------------

test("truncateLog: short logs untouched; long logs capped while keeping head and tail", () => {
  assert.equal(truncateLog("short failure", 100), "short failure");
  assert.equal(truncateLog("windows\r\nlines", 100), "windows\nlines");

  const long = "HEAD-" + "a".repeat(9_000) + "-TAIL";
  const capped = truncateLog(long, 1_000);
  assert.ok(capped.length <= 1_000, `length ${capped.length} exceeds cap`);
  assert.ok(capped.startsWith("HEAD-"), capped.slice(0, 40));
  assert.ok(capped.endsWith("-TAIL"), capped.slice(-40));
  assert.match(capped, /CI log truncated to 1000 characters/);
  // The default cap is per-check, not per-prompt.
  assert.equal(DEFAULT_MAX_CHECK_LOG_CHARS, 12_000);
  assert.ok(truncateLog("x".repeat(20_000)).length <= DEFAULT_MAX_CHECK_LOG_CHARS);
});

// --- empty feedback refusal -------------------------------------------------

const PR = parsePrListJson(PR_LIST_JSON)[0]!;
const THREADS = unresolvedReviewThreads(parseReviewThreadsJson(REVIEW_THREADS_JSON));
const CHECKS = failedCheckRuns(parseCheckRunsJson(CHECK_RUNS_JSON));

test("planSyncPr: refuses when there are no unresolved comments and no failed checks", () => {
  const plan = planSyncPr({ task: { id: "fix-login", status: "stopped" }, pr: PR, threads: [], checks: [] });
  assert.equal(plan.ok, false);
  if (!plan.ok) assert.match(plan.reason, /no unresolved review comments and no failed GitHub Actions checks/);
});

test("planSyncPr: --ci-only refuses when only comments exist, --comments-only when only checks exist", () => {
  const ciOnly = planSyncPr({
    task: { id: "fix-login", status: "stopped" },
    pr: PR,
    threads: THREADS,
    checks: [],
    ciOnly: true,
  });
  assert.equal(ciOnly.ok, false);
  if (!ciOnly.ok) assert.match(ciOnly.reason, /no failed GitHub Actions checks/);

  const commentsOnly = planSyncPr({
    task: { id: "fix-login", status: "stopped" },
    pr: PR,
    threads: [],
    checks: CHECKS,
    commentsOnly: true,
  });
  assert.equal(commentsOnly.ok, false);
  if (!commentsOnly.ok) assert.match(commentsOnly.reason, /no unresolved review comments/);
});

test("planSyncPr: refuses no PR, active workers and merged tasks", () => {
  const noPr = planSyncPr({ task: { id: "x" }, pr: null, threads: THREADS, checks: CHECKS });
  assert.equal(noPr.ok, false);
  if (!noPr.ok) assert.match(noPr.reason, /no open PR/);

  for (const status of ["running", "starting"]) {
    const active = planSyncPr({ task: { id: "x", status }, pr: PR, threads: THREADS, checks: CHECKS });
    assert.equal(active.ok, false);
    if (!active.ok) assert.match(active.reason, /appears active/);
  }

  const merged = planSyncPr({ task: { id: "x", status: "merged" }, pr: PR, threads: THREADS, checks: CHECKS });
  assert.equal(merged.ok, false);
  if (!merged.ok) assert.match(merged.reason, /already merged/);
});

// --- prompt composition ----------------------------------------------------

test("planSyncPr: composes a structured follow-up with unresolved threads and failed check logs", () => {
  const checks = CHECKS.map((c, i) => ({
    ...c,
    log: i === 0 ? "FAIL src/auth/retry.ts\n  retry loop exceeded" : "build timed out after 10m",
  }));
  const plan = planSyncPr({
    task: { id: "fix-login", status: "stopped" },
    pr: PR,
    threads: THREADS,
    checks,
  });
  assert.equal(plan.ok, true);
  if (!plan.ok) return;

  const prompt = plan.prompt;
  assert.match(prompt, /PR #42: Fix the login retry path/);
  assert.ok(prompt.includes("https://github.com/acme/core/pull/42"));
  assert.match(prompt, /## Unresolved review threads \(2\)/);
  assert.ok(prompt.includes("src/auth/retry.ts:42"), prompt);
  assert.ok(prompt.includes("@alice: This retry can loop forever"), prompt);
  assert.ok(prompt.includes("@bob: Agreed — add a bounded attempt count."), prompt);
  assert.ok(prompt.includes("src/http/client.ts:88"), prompt);
  // Resolved thread is not carried into the prompt.
  assert.ok(!prompt.includes("src/auth/login.ts"), prompt);
  assert.match(prompt, /## Failed GitHub Actions checks \(2\)/);
  assert.ok(prompt.includes("unit tests — failure"), prompt);
  assert.ok(prompt.includes("FAIL src/auth/retry.ts"), prompt);
  assert.ok(prompt.includes("build timed out after 10m"), prompt);
  assert.match(prompt, /commit your changes, and push to the existing PR branch/);
  assert.match(prompt, /Do not open another pull request and do not merge/);

  // Filters keep only the requested section.
  const ciOnly = planSyncPr({ task: { id: "fix-login" }, pr: PR, threads: THREADS, checks, ciOnly: true });
  assert.equal(ciOnly.ok, true);
  if (ciOnly.ok) {
    assert.match(ciOnly.prompt, /Failed GitHub Actions checks/);
    assert.ok(!ciOnly.prompt.includes("Unresolved review threads"), ciOnly.prompt);
  }
  const commentsOnly = planSyncPr({
    task: { id: "fix-login" },
    pr: PR,
    threads: THREADS,
    checks,
    commentsOnly: true,
  });
  assert.equal(commentsOnly.ok, true);
  if (commentsOnly.ok) {
    assert.match(commentsOnly.prompt, /Unresolved review threads/);
    assert.ok(!commentsOnly.prompt.includes("Failed GitHub Actions checks"), commentsOnly.prompt);
  }
});

test("syncPrPrompt: a thread with no comments and a check with no log stay explicit", () => {
  const thread: ReviewThread = { path: "", line: null, isResolved: false, comments: [] };
  const prompt = syncPrPrompt("t1", PR, [thread], [{ name: "build", conclusion: "failure" }]);
  assert.match(prompt, /\(general comment\)/);
  assert.match(prompt, /\(no comment text\)/);
  assert.match(prompt, /\(no log available\)/);
});
