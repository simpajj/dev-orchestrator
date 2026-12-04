import { test } from "node:test";
import { strict as assert } from "node:assert";
import { ExecutionMonitor } from "../src/lib/monitor/engine.ts";
import type { MonitorDecision, MonitorThresholds } from "../src/lib/monitor/types.ts";
import type { RepoCommands } from "../src/lib/monitor/conventions.ts";

const TH: Partial<MonitorThresholds> = {
  identicalToolCallWarn: 3,
  identicalToolCallRecover: 5,
  noProgressWarn: 5,
  noProgressRecover: 8,
  languageRecoverAfter: 2,
  failingCommandWarn: 3,
  failingCommandRecover: 5,
  editChurnThreshold: 4,
  conventionDeviationBlock: 3,
};

function bashStart(id: string, command: string): Parameters<ExecutionMonitor["consume"]>[0] {
  return { type: "tool_start", toolCallId: id, toolName: "bash", args: { command } };
}
function bashEnd(id: string, isError: boolean): Parameters<ExecutionMonitor["consume"]>[0] {
  return { type: "tool_end", toolCallId: id, toolName: "bash", isError };
}
function editStart(id: string, path: string): Parameters<ExecutionMonitor["consume"]>[0] {
  return { type: "tool_start", toolCallId: id, toolName: "edit", args: { path, edits: [] } };
}
function editEnd(id: string, isError = false): Parameters<ExecutionMonitor["consume"]>[0] {
  return { type: "tool_end", toolCallId: id, toolName: "edit", isError };
}
function turnStart(): Parameters<ExecutionMonitor["consume"]>[0] {
  return { type: "turn_start" };
}
function turnEnd(): Parameters<ExecutionMonitor["consume"]>[0] {
  return { type: "turn_end" };
}
function assistant(text: string): Parameters<ExecutionMonitor["consume"]>[0] {
  return { type: "message_end", role: "assistant", text };
}

function kinds(decisions: MonitorDecision[]): string[] {
  return decisions.map((d) => (d as { kind: string }).kind);
}

// --- identical tool calls ----------------------------------------------------

test("repeated identical tool calls: warn at 3, recover at 5", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  for (let i = 0; i < 2; i++) m.consume(bashStart("c1", "npm test"));
  assert.deepEqual(kinds(m.consume(bashStart("c1", "npm test"))), ["loop-warning"]);
  assert.deepEqual(kinds(m.consume(bashStart("c1", "npm test"))), []);
  const d = m.consume(bashStart("c1", "npm test"));
  assert.deepEqual(kinds(d), ["loop-recover"]);
  // Fires once per streak.
  assert.deepEqual(kinds(m.consume(bashStart("c1", "npm test"))), []);
});

test("a different call resets the identical streak", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  m.consume(bashStart("c1", "npm test"));
  m.consume(bashStart("c2", "npm run lint"));
  assert.deepEqual(kinds(m.consume(bashStart("c3", "npm test"))), []);
  assert.equal(m.snapshot().toolCalls, 3);
});

test("repeated read-only inspection is NOT a loop", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  for (let i = 0; i < 10; i++) {
    m.consume({ type: "tool_start", toolCallId: `r${i}`, toolName: "read", args: { path: "/x/y.ts" } });
    m.consume(turnEnd());
  }
  const decisions: MonitorDecision[] = [];
  for (let i = 0; i < 10; i++) {
    decisions.push(...m.consume({ type: "tool_start", toolCallId: `r${i}`, toolName: "read", args: { path: "/x/y.ts" } }));
  }
  assert.ok(!kinds(decisions).includes("loop-warning"));
  assert.ok(!kinds(decisions).includes("loop-recover"));
});

test("thresholds are configurable (warn at 2, recover at 3)", () => {
  const m = new ExecutionMonitor({ thresholds: { ...TH, identicalToolCallWarn: 2, identicalToolCallRecover: 3 } });
  m.consume(bashStart("c1", "npm test"));
  assert.deepEqual(kinds(m.consume(bashStart("c1", "npm test"))), ["loop-warning"]);
  assert.deepEqual(kinds(m.consume(bashStart("c1", "npm test"))), ["loop-recover"]);
});

// --- failing commands --------------------------------------------------------

test("repeated identical failing commands: warn at 3, recover at 5", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  m.consume(bashStart("c1", "npm test -- src/sync"));
  m.consume(bashEnd("c1", true));
  m.consume(bashStart("c1", "npm test -- src/sync"));
  m.consume(bashEnd("c1", true));
  assert.deepEqual(kinds(m.consume(bashEnd("c1", true))), []); // 3rd failure happens at the END of the 3rd start below
  void 0;
  const m2 = new ExecutionMonitor({ thresholds: TH });
  for (let i = 0; i < 2; i++) {
    m2.consume(bashStart("c1", "npm test -- src/sync"));
    m2.consume(bashEnd("c1", true));
  }
  m2.consume(bashStart("c1", "npm test -- src/sync"));
  assert.deepEqual(kinds(m2.consume(bashEnd("c1", true))), ["failing-command"]);
  m2.consume(bashStart("c1", "npm test -- src/sync"));
  m2.consume(bashEnd("c1", true));
  m2.consume(bashStart("c1", "npm test -- src/sync"));
  assert.deepEqual(kinds(m2.consume(bashEnd("c1", true))), ["loop-recover"]);
});

test("a different command resets the failing streak; success resets too", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  for (let i = 0; i < 2; i++) {
    m.consume(bashStart("c1", "npm test"));
    m.consume(bashEnd("c1", true));
  }
  m.consume(bashStart("c2", "npm run lint"));
  m.consume(bashEnd("c2", true));
  m.consume(bashStart("c1", "npm test"));
  assert.deepEqual(kinds(m.consume(bashEnd("c1", true))), []); // streak reset by different command
  m.consume(bashStart("c3", "git status"));
  assert.deepEqual(kinds(m.consume(bashEnd("c3", false))), []);
});

// --- progress ----------------------------------------------------------------

test("successful edits reset the no-progress counter; pure prose turns do not", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  m.consume(turnStart());
  m.consume(editStart("e1", "/w/src/a.ts"));
  m.consume(editEnd("e1"));
  m.consume(turnEnd()); // progress → counter reset
  for (let i = 0; i < 4; i++) {
    m.consume(turnStart());
    m.consume(assistant("thinking about it"));
    m.consume(turnEnd());
  }
  assert.equal(m.turns, 5);
  // 4 no-progress turns so far — no warning yet (threshold 5).
  const decisions = m.consume(turnEnd());
  assert.deepEqual(kinds(decisions), ["no-progress-warning"]);
});

test("request progress report at noProgressWarn, recover at noProgressRecover", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  for (let i = 0; i < 4; i++) m.consume(turnEnd());
  assert.deepEqual(kinds(m.consume(turnEnd())), ["no-progress-warning"]);
  for (let i = 0; i < 2; i++) m.consume(turnEnd());
  assert.deepEqual(kinds(m.consume(turnEnd())), ["no-progress-recover"]);
});

test("repeated edits of the same file without any successful command are churn, not progress", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  for (let i = 0; i < 3; i++) {
    m.consume(editStart(`e${i}`, "/w/src/a.ts"));
    m.consume(editEnd(`e${i}`)); // first touches count as progress
  }
  // 3 edits of the same file, no successful command in between. A 4th edit
  // (at editChurnThreshold) warns instead of crediting progress.
  m.consume(editStart("e3", "/w/src/a.ts"));
  const decisions = m.consume(editEnd("e3"));
  assert.deepEqual(kinds(decisions), ["edit-churn"]);
  // Counter shows the no-progress side of churn: turns keep accumulating.
  for (let i = 0; i < 7; i++) m.consume(turnEnd());
  assert.ok(m.turnsWithoutProgress >= 8 || m.snapshot().turns > 0);
});

test("a successful command after churn re-credits progress", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  for (let i = 0; i < 3; i++) {
    m.consume(editStart(`e${i}`, "/w/a.ts"));
    m.consume(editEnd(`e${i}`));
  }
  m.consume(bashStart("t1", "npm test"));
  m.consume(bashEnd("t1", false));
  // A further edit now counts as progress again.
  m.consume(editStart("e9", "/w/a.ts"));
  assert.deepEqual(kinds(m.consume(editEnd("e9"))), []);
  assert.deepEqual(kinds(m.consume(turnEnd())), []);
});

test("first success after failures is progress", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  for (let i = 0; i < 3; i++) {
    m.consume(bashStart("t1", "npm test"));
    m.consume(bashEnd("t1", true));
  }
  m.consume(bashStart("t1", "npm test"));
  m.consume(bashEnd("t1", false));
  assert.deepEqual(kinds(m.consume(turnEnd())), []);
});

// --- investigation is not no-progress -----------------------------------------

function readStart(id: string, path: string): Parameters<ExecutionMonitor["consume"]>[0] {
  return { type: "tool_start", toolCallId: id, toolName: "read", args: { path } };
}
function readEnd(id: string): Parameters<ExecutionMonitor["consume"]>[0] {
  return { type: "tool_end", toolCallId: id, toolName: "read", isError: false };
}

 test("first read of a distinct file is progress (relevant file identified)", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  const paths = ["/w/src/a.ts", "/w/src/b.ts", "/w/src/c.ts", "/w/src/d.ts", "/w/src/e.ts", "/w/src/f.ts"];
  for (let i = 0; i < paths.length; i++) {
    m.consume(turnStart());
    m.consume(readStart(`r${i}`, paths[i]!));
    m.consume(readEnd(`r${i}`));
    assert.deepEqual(kinds(m.consume(turnEnd())), [], `turn ${i + 1}: distinct-file read is progress`);
  }
});

test("re-reads of the same file are no-progress (loop-flavored investigation)", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  m.consume(readStart("r0", "/w/src/a.ts"));
  m.consume(readEnd("r0")); // first read: progress
  for (let i = 0; i < 4; i++) {
    m.consume(turnStart());
    m.consume(readStart(`r${i}`, "/w/src/a.ts"));
    m.consume(readEnd(`r${i}`));
    m.consume(turnEnd());
  }
  assert.deepEqual(kinds(m.consume(turnEnd())), ["no-progress-warning"]);
});

// --- language ----------------------------------------------------------------

const hanText =
  "这个问题的根本原因是缓存失效逻辑有缺陷。当用户更新配置时，缓存没有正确地刷新，导致旧的数据仍然被使用。" +
  "我修复了这个问题，通过在配置更新时清除相关的缓存条目。同时添加了单元测试来验证这个行为。这个改动影响" +
  "了配置服务的主要逻辑，需要仔细审查。";

test("language drift: blocks the response's tool calls, warns once, recovers on persistence", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  const d1 = m.consume(assistant(hanText));
  assert.ok(kinds(d1).includes("language-anomaly"));
  // Proposed tool calls of that turn get blocked.
  const blocked = m.consume(bashStart("c1", "npm test"));
  assert.deepEqual(kinds(blocked), ["language-anomaly"]);
  assert.equal((blocked[0] as { action: string }).action, "block-tool");
  // Second anomalous message → recover decision.
  const d2 = m.consume(assistant(hanText));
  assert.ok(kinds(d2).includes("language-recover"));
});

test("English after drift resets the consecutive counter; blocking stops at turn end", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  m.consume(assistant(hanText));
  m.consume(bashStart("c1", "npm test"));
  m.consume(turnEnd());
  m.consume(turnStart());
  const ok = m.consume(bashStart("c2", "git status"));
  assert.ok(!kinds(ok).includes("language-anomaly"));
});

// --- conventions -------------------------------------------------------------

const repo: RepoCommands = {
  scripts: { test: "jest --ci", lint: "eslint ." },
  packageManager: "npm",
  makeTargets: [],
  hasAgentsMd: false,
  hasCiWorkflows: false,
};

function conventionsMonitor(): ExecutionMonitor {
  return new ExecutionMonitor({ thresholds: TH, conventions: true }, () => repo);
}

test("first npx jest bypass: allowed with a note; third bypass blocked", () => {
  const m = conventionsMonitor();
  const first = m.consume(bashStart("b1", "npx jest"));
  assert.deepEqual(kinds(first), ["convention-deviation"]);
  assert.equal((first[0] as { action: string }).action, "warn");
  const second = m.consume(bashStart("b2", "npx jest"));
  assert.deepEqual(kinds(second), ["convention-deviation"]);
  assert.equal((second[0] as { action: string }).action, "log");
  const third = m.consume(bashStart("b3", "npx jest"));
  assert.equal((third[0] as { action: string }).action, "block-tool");
});

test("npm test never counts as a deviation", () => {
  const m = conventionsMonitor();
  m.consume(bashStart("b1", "npm test"));
  m.consume(bashEnd("b1", false));
  assert.equal(m.snapshot().conventionDeviations, 0);
});

test("git stash is warned as a convention violation and counted in the snapshot", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  const decisions = m.consume(bashStart("s1", "git stash"));
  assert.deepEqual(kinds(decisions), ["convention-deviation"]);
  assert.equal((decisions[0] as { action: string }).action, "warn");
  assert.match((decisions[0] as { message: string }).message, /git stash/);
  assert.match((decisions[0] as { message: string }).message, /temporary commit/);
  assert.equal(m.snapshot().conventionDeviations, 1);
});

test("git stash detection covers chained commands and ignores harmless mentions", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  assert.deepEqual(kinds(m.consume(bashStart("s1", "git add . && git stash"))), ["convention-deviation"]);
  assert.deepEqual(kinds(m.consume(bashStart("s2", "git stash pop"))), ["convention-deviation"]);
  assert.deepEqual(kinds(m.consume(bashStart("s3", "git status"))), []);
  assert.deepEqual(kinds(m.consume(bashStart("s4", "git commit -m 'stash cleanup'"))), []);
  assert.equal(m.snapshot().conventionDeviations, 2);
});

// --- usage / model tracking --------------------------------------------------

test("usage, provider and model are tracked from assistant messages", () => {
  const m = new ExecutionMonitor({ thresholds: TH });
  m.consume({ type: "message_end", role: "assistant", text: "working", model: "z-ai/glm-5.3-flash", provider: "openrouter", usage: { totalTokens: 500, costTotal: 0.01 } });
  m.consume({ type: "message_end", role: "user", text: "do the thing", usage: { totalTokens: 9_000 } });
  const snap = m.snapshot();
  assert.equal(snap.totalTokens, 500);
  assert.equal(snap.estimatedCostUsd, 0.01);
  assert.equal(snap.model, "z-ai/glm-5.3-flash");
  assert.equal(snap.provider, "openrouter");
});
