import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import type { Task } from "../src/lib/state.ts";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";
import {
  ctaForEntry,
  formatCtaBanner,
  primaryCtaKeys,
  resolveTaskCta,
  type CtaTaskInput,
} from "../src/lib/dashboard/cta.ts";
import type { DashboardEntry } from "../src/lib/dashboard/model.ts";

function input(overrides: Partial<CtaTaskInput> = {}): CtaTaskInput {
  return { status: "stopped", ...overrides };
}

function withNoColor<T>(enabled: boolean, run: () => T): T {
  const previous = process.env["NO_COLOR"];
  try {
    if (enabled) process.env["NO_COLOR"] = "1";
    else delete process.env["NO_COLOR"];
    return run();
  } finally {
    if (previous === undefined) delete process.env["NO_COLOR"];
    else process.env["NO_COLOR"] = previous;
  }
}

test("dashboard CTA: needs input outranks every other signal", () => {
  const cta = resolveTaskCta(
    input({
      status: "needs_input",
      blockingFindings: 4,
      live: { stalled: true, runaway: true },
    }),
  );
  assert.equal(cta.id, "needs_input");
  assert.equal(cta.label, "NEEDS INPUT");
  assert.equal(cta.accent, "magenta");
  assert.deepEqual(cta.actions.map((action) => action.key), ["A"]);
  assert.match(cta.actions[0]!.label, /Answer/);
  assert.equal(primaryCtaKeys(cta).length, 1);
});

test("dashboard CTA: awaiting approval recommends edit and approve", () => {
  const cta = resolveTaskCta(input({ status: "awaiting_approval", blockingFindings: 2 }));
  assert.equal(cta.id, "awaiting_approval");
  assert.equal(cta.label, "PLAN READY");
  assert.equal(cta.accent, "cyan");
  assert.deepEqual(cta.actions.map((action) => action.key), ["p", "P"]);
  assert.deepEqual(cta.actions.map((action) => action.label), ["Edit plan", "Approve & run"]);
});

test("dashboard CTA: blocking findings outrank completed and running states", () => {
  const completed = resolveTaskCta(
    input({ status: "stopped", outcome: "completed", blockingFindings: 1 }),
  );
  assert.equal(completed.id, "blocking_findings");
  assert.equal(completed.label, "1 BLOCKING FINDINGS");
  assert.equal(completed.accent, "red");
  assert.deepEqual(completed.actions.map((action) => action.key), ["f", "3"]);

  const running = resolveTaskCta(
    input({ status: "running", blockingFindings: 3, live: { stalled: true, runaway: false } }),
  );
  assert.equal(running.id, "blocking_findings");
  assert.equal(running.label, "3 BLOCKING FINDINGS");
});

test("dashboard CTA: stalled, failed and interrupted runs recommend recovery", () => {
  const stalled = resolveTaskCta(
    input({ status: "running", live: { stalled: true, runaway: false } }),
  );
  assert.equal(stalled.id, "recover");
  assert.equal(stalled.label, "STALLED");
  assert.equal(stalled.accent, "amber");
  assert.deepEqual(stalled.actions.map((action) => action.key), ["r", "a", "c"]);

  const failed = resolveTaskCta(input({ status: "stopped", outcome: "failed" }));
  assert.equal(failed.id, "recover");
  assert.equal(failed.label, "FAILED");
  assert.equal(failed.accent, "red");
  assert.deepEqual(failed.actions.map((action) => action.key), ["r", "a", "c"]);

  const interrupted = resolveTaskCta(input({ status: "stopped", outcome: "interrupted" }));
  assert.equal(interrupted.id, "recover");
  assert.equal(interrupted.label, "INTERRUPTED");
  assert.deepEqual(interrupted.actions.map((action) => action.key), ["r", "a", "c"]);

  const unhealthy = resolveTaskCta({
    status: "stopped",
    execution: { interventionRequired: true },
  });
  assert.equal(unhealthy.id, "recover");
  assert.equal(unhealthy.label, "UNHEALTHY");
  assert.equal(unhealthy.accent, "red");
});

test("dashboard CTA: running recommends attach and stop", () => {
  const cta = resolveTaskCta(input({ status: "running" }));
  assert.equal(cta.id, "running");
  assert.equal(cta.label, "RUNNING");
  assert.equal(cta.accent, "cyan");
  assert.deepEqual(cta.actions.map((action) => action.key), ["a", "s"]);
  assert.equal(cta.actions[1]!.label, "Stop");

  assert.equal(resolveTaskCta(input({ status: "starting" })).label, "RUNNING");
});

test("dashboard CTA: cleanly completed is ready to merge", () => {
  const cta = resolveTaskCta(input({ status: "stopped", outcome: "completed" }));
  assert.equal(cta.id, "completed");
  assert.equal(cta.label, "READY TO MERGE");
  assert.equal(cta.accent, "green");
  assert.deepEqual(cta.actions.map((action) => action.key), ["m", "w", "c"]);
  assert.deepEqual(primaryCtaKeys(cta), ["m", "w"]);
});

test("dashboard CTA: merged, new and stopped have neutral terminal states", () => {
  const merged = resolveTaskCta(input({ status: "merged" }));
  assert.equal(merged.id, "merged");
  assert.equal(merged.label, "MERGED");
  assert.equal(merged.accent, "green");

  const fresh = resolveTaskCta(input({ status: "new" }));
  assert.equal(fresh.id, "idle");
  assert.equal(fresh.label, "NEW");
  assert.equal(fresh.accent, "neutral");
  assert.deepEqual(fresh.actions.map((action) => action.key), ["s", "a", "c"]);

  const stopped = resolveTaskCta(input({ status: "stopped" }));
  assert.equal(stopped.id, "idle");
  assert.equal(stopped.label, "STOPPED");
  assert.deepEqual(stopped.actions.map((action) => action.key), ["s", "a", "c"]);
});

test("dashboard CTA: ctaForEntry consumes exactly the dashboard evidence", () => {
  const task: Task = {
    id: "demo",
    branch: "fader/demo",
    worktree: "/tmp/demo",
    base: "main",
    status: "stopped",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const entry: DashboardEntry = {
    task,
    repoRoot: "/repo",
    projectDir: "/state/project",
    usage: null,
    outcome: "completed",
    live: null,
    blockingFindings: 0,
  };
  assert.equal(ctaForEntry(entry).label, "READY TO MERGE");
  assert.equal(ctaForEntry({ ...entry, blockingFindings: 2 }).label, "2 BLOCKING FINDINGS");
});

test("dashboard CTA banner: one ANSI-safe action strip with accent styling", () => {
  const cta = resolveTaskCta(input({ status: "awaiting_approval" }));
  const banner = formatCtaBanner(cta, 120);
  assert.equal(visibleLength(banner), 120);
  const plain = stripVTControlCharacters(banner);
  assert.match(plain, /PLAN READY/);
  assert.match(plain, /\[p\] Edit plan/);
  assert.match(plain, /\[P\] Approve & run/);
  assert.ok(banner.includes("\x1b[48;5;"), "headline is a filled pill");
  assert.ok(banner.includes("\x1b[36m"), "recommended keys use the cyan accent");

  const narrow = formatCtaBanner(cta, 20);
  assert.equal(visibleLength(narrow), 20);
  assert.match(stripVTControlCharacters(narrow), /…/);
});

test("dashboard CTA banner: NO_COLOR falls back to reverse/bold with no color codes", () => {
  withNoColor(true, () => {
    const cta = resolveTaskCta(input({ status: "needs_input" }));
    const banner = formatCtaBanner(cta, 80);
    assert.match(banner, /\x1b\[7m/, "pill falls back to reverse video");
    assert.match(banner, /\x1b\[1m/, "pill/key text stays bold");
    assert.ok(!/\x1b\[(?:3[0-9]|4[0-9]|38;|48;)/.test(banner));
    assert.equal(visibleLength(banner), 80);
  });
});

test("dashboard CTA: accepts direct derived statuses and dashboard-entry shape", () => {
  assert.equal(resolveTaskCta(input({ status: "completed" })).id, "completed");
  assert.equal(resolveTaskCta(input({ status: "stalled" })).label, "STALLED");
  assert.equal(resolveTaskCta(input({ status: "failed" })).label, "FAILED");
  assert.equal(resolveTaskCta(input({ status: "interrupted" })).label, "INTERRUPTED");

  const fromEntry = resolveTaskCta({
    task: input({ status: "stopped" }),
    outcome: "completed",
    blockingFindings: 0,
  });
  assert.equal(fromEntry.label, "READY TO MERGE");
});

test("dashboard CTA: broken or weak challenge outranks a clean completed state", () => {
  const broken = resolveTaskCta(
    input({
      status: "stopped",
      outcome: "completed",
      challenge: { verdict: "broken" },
    }),
  );
  assert.equal(broken.id, "challenge_fix");
  assert.equal(broken.label, "CHALLENGE BROKEN");
  assert.equal(broken.accent, "red");
  assert.deepEqual(broken.actions.map((action) => action.key), ["f"]);
  assert.equal(broken.actions[0]!.label, "Fix challenge");
  assert.equal(broken.status, "challenge");
  assert.deepEqual(primaryCtaKeys(broken), ["f"]);
  assert.match(stripVTControlCharacters(formatCtaBanner(broken, 80)), /\[f\] Fix challenge/);

  const weak = resolveTaskCta(
    input({
      status: "stopped",
      outcome: "completed",
      challenge: { verdict: "weak_tests" },
    }),
  );
  assert.equal(weak.id, "challenge_fix");
  assert.equal(weak.label, "WEAK TESTS");
  assert.equal(weak.accent, "amber");
  assert.deepEqual(weak.actions.map((action) => action.key), ["f"]);

  // A survived challenge is clean: the normal completed state remains.
  const survived = resolveTaskCta(
    input({
      status: "stopped",
      outcome: "completed",
      challenge: { verdict: "survived" },
    }),
  );
  assert.equal(survived.id, "completed");
});

test("dashboard CTA: needs input, approval, merged and blocking findings outrank a challenge", () => {
  const challenge = { verdict: "broken" } as const;
  assert.equal(
    resolveTaskCta(input({ status: "needs_input", challenge })).id,
    "needs_input",
  );
  assert.equal(
    resolveTaskCta(input({ status: "awaiting_approval", challenge })).id,
    "awaiting_approval",
  );
  assert.equal(resolveTaskCta(input({ status: "merged", challenge })).id, "merged");

  const blocking = resolveTaskCta(
    input({
      status: "stopped",
      outcome: "completed",
      blockingFindings: 2,
      challenge,
    }),
  );
  assert.equal(blocking.id, "blocking_findings");
  assert.equal(blocking.label, "2 BLOCKING FINDINGS");
  assert.deepEqual(blocking.actions.map((action) => action.key), ["f", "3"]);
});

test("dashboard CTA: ctaForEntry forwards the challenge verdict from the task", () => {
  const task: Task = {
    id: "challenged",
    branch: "fader/challenged",
    worktree: "/tmp/challenged",
    base: "main",
    status: "stopped",
    createdAt: "2026-01-01T00:00:00.000Z",
    challenge: {
      verdict: "weak_tests",
      finishedAt: "2026-01-01T00:00:00.000Z",
      report: "/tmp/challenge.md",
    },
  };
  const entry: DashboardEntry = {
    task,
    repoRoot: "/repo",
    projectDir: "/state/project",
    usage: null,
    outcome: "completed",
    live: null,
    blockingFindings: 0,
  };
  assert.equal(ctaForEntry(entry).id, "challenge_fix");
});
