import { test } from "node:test";
import { strict as assert } from "node:assert";
import { planRecovery, buildRecoveryPrompt, isRecoverableKind, DEFAULT_RECOVERY_CONFIG, type RecoveryConfig, type RecoveryHistory } from "../src/lib/recovery.ts";

const cfg = (over: Partial<RecoveryConfig> = {}): RecoveryConfig => ({ ...DEFAULT_RECOVERY_CONFIG, ...over });
const hist = (over: Partial<RecoveryHistory> = {}): RecoveryHistory => ({
  attempts: 0,
  escalations: 0,
  pastRecoveryOutcomes: [],
  currentRunIsRecovery: false,
  ...over,
});

// --- ladder ------------------------------------------------------------------

test("first loop recovery: fresh session, same model", () => {
  const plan = planRecovery("loop-recover", "5 identical calls", hist(), cfg({ maxAttempts: 2 }));
  assert.equal(plan.action, "recover");
  if (plan.action === "recover") {
    assert.equal(plan.attempt, 1);
    assert.equal(plan.escalate, false);
    assert.equal(plan.model, null);
  }
});

test("second recovery after a failed first recovery escalates to the fallback model", () => {
  const plan = planRecovery(
    "no-progress-recover",
    "8 turns without progress",
    hist({ attempts: 1, pastRecoveryOutcomes: ["failed"] }),
    cfg({ maxAttempts: 3, fallbackModel: "anthropic/claude-sonnet-4-5", fallbackThinking: "high" }),
  );
  assert.equal(plan.action, "recover");
  if (plan.action === "recover") {
    assert.equal(plan.attempt, 2);
    assert.equal(plan.escalate, true);
    assert.equal(plan.model, "anthropic/claude-sonnet-4-5");
    assert.equal(plan.thinking, "high");
  }
});

test("max attempts caps the ladder regardless of how many recover decisions fire", () => {
  const plan = planRecovery("loop-recover", "still looping", hist({ attempts: 1 }), cfg({ maxAttempts: 1 }));
  assert.equal(plan.action, "give-up");
  assert.match(plan.reason, /maximum recovery attempts/);
});

test("escalation is capped by maxEscalations", () => {
  const plan = planRecovery(
    "language-recover",
    "drift persisted",
    hist({ attempts: 1, escalations: 1, pastRecoveryOutcomes: ["failed"] }),
    cfg({ maxAttempts: 5, maxEscalations: 1, fallbackModel: "x/y" }),
  );
  assert.equal(plan.action, "give-up");
  assert.match(plan.reason, /escalations/);
});

test("no fallback model: recovery after a failed recovery gives up instead of guessing", () => {
  const plan = planRecovery("loop-recover", "looping", hist({ attempts: 1, pastRecoveryOutcomes: ["failed"] }), cfg({ maxAttempts: 3 }));
  assert.equal(plan.action, "give-up");
  assert.match(plan.reason, /no fallback model/);
});

test("recovery disabled → give-up", () => {
  const plan = planRecovery("loop-recover", "looping", hist(), cfg({ enabled: false }));
  assert.equal(plan.action, "give-up");
});

test("non-recoverable kinds never trigger recovery", () => {
  assert.equal(isRecoverableKind("loop-warning"), false);
  assert.equal(isRecoverableKind("convention-deviation"), false);
  assert.equal(isRecoverableKind("language-recover"), true);
  assert.equal(isRecoverableKind("no-progress-recover"), true);
  assert.equal(isRecoverableKind("loop-recover"), true);
  const plan = planRecovery("convention-deviation", "bypasses", hist(), cfg());
  assert.equal(plan.action, "give-up");
});

// --- recovery prompt ---------------------------------------------------------

test("recovery prompt instructs diff-first inspection and continuation", () => {
  const prompt = buildRecoveryPrompt({
    taskId: "fix-login",
    issue: "ACME-123",
    prompt: "Fix the off-by-one in quota.ts.",
    checkpointSummary: '{"taskId":"fix-login","evidence":{}}',
    handoff: "I fixed the loop but the test still fails.",
    reason: "8 turns without observable progress",
    base: "fader/base",
  });
  assert.match(prompt, /git diff fader\/base/);
  assert.match(prompt, /Fix the off-by-one in quota\.ts\./);
  assert.match(prompt, /ACME-123/);
  assert.match(prompt, /I fixed the loop but the test still fails\./);
  assert.match(prompt, /checkpoint/);
  assert.match(prompt, /do NOT restart the task/i);
  assert.match(prompt, /never discard the worktree/i);
  assert.match(prompt, /repository's established development and verification commands/i);
  assert.match(prompt, /without observable progress/);
});

test("recovery prompt without handoff/checkpoint stays valid", () => {
  const prompt = buildRecoveryPrompt({ taskId: "t", prompt: "do it", reason: "loop" });
  assert.ok(!prompt.includes("Progress report"));
  assert.ok(!prompt.includes("Harness checkpoint"));
  assert.match(prompt, /git status/);
});
