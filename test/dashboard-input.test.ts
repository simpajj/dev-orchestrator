import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  APPROVE_NOT_READY_NOTICE,
  MouseKeypressFilter,
  PAGE_SCROLL_LINES,
  PLAN_NOT_READY_NOTICE,
  keyToAction,
  parseSgrMouseEvents,
} from "../src/lib/dashboard/input.ts";
import {
  actionArgs,
  askArgs,
  challengeFixArgs,
  fixArgs,
  previewArgs,
  reviewArgs,
} from "../src/lib/dashboard/commands.ts";
import { isTaskInteractive } from "../src/lib/dashboard/model.ts";

test("dashboard keys: navigation and scrolling map to pure actions", () => {
  assert.deepEqual(keyToAction({ sequence: "j" }, "logs"), { type: "select", delta: 1 });
  assert.deepEqual(keyToAction({ name: "down" }, "logs"), { type: "select", delta: 1 });
  assert.deepEqual(keyToAction({ sequence: "k" }, "logs"), { type: "select", delta: -1 });
  assert.deepEqual(keyToAction({ name: "up" }, "logs"), { type: "select", delta: -1 });
  assert.deepEqual(keyToAction({ sequence: "J" }, "logs"), { type: "scroll", delta: PAGE_SCROLL_LINES });
  assert.deepEqual(keyToAction({ name: "pagedown" }, "logs"), {
    type: "scroll",
    delta: PAGE_SCROLL_LINES,
  });
  assert.deepEqual(keyToAction({ sequence: "K" }, "logs"), {
    type: "scroll",
    delta: -PAGE_SCROLL_LINES,
  });
  assert.deepEqual(keyToAction({ name: "pageup" }, "logs"), {
    type: "scroll",
    delta: -PAGE_SCROLL_LINES,
  });
});

test("dashboard keys: tabs switch directly and with Tab", () => {
  assert.deepEqual(keyToAction({ sequence: "1" }, "review"), { type: "tab", tab: "logs" });
  assert.deepEqual(keyToAction({ sequence: "2" }, "logs"), { type: "tab", tab: "diff" });
  assert.deepEqual(keyToAction({ sequence: "3" }, "logs"), { type: "tab", tab: "review" });
  assert.deepEqual(keyToAction({ sequence: "4" }, "logs"), { type: "tab", tab: "walkthrough" });
  assert.deepEqual(keyToAction({ sequence: "\t" }, "logs"), { type: "tab", tab: "diff" });
  assert.deepEqual(keyToAction({ name: "tab" }, "review"), { type: "tab", tab: "walkthrough" });
  assert.deepEqual(keyToAction({ name: "tab" }, "walkthrough"), { type: "tab", tab: "logs" });
});

test("dashboard keys: action keys dispatch existing fader commands", () => {
  const expected = {
    a: "attach",
    m: "merge",
    r: "retry",
    c: "clean",
  } as const;
  for (const [key, command] of Object.entries(expected)) {
    assert.deepEqual(keyToAction({ sequence: key }, "logs"), { type: "command", command });
    assert.deepEqual(actionArgs(command, "task-1"), [command, "task-1"]);
  }
  // Lowercase s toggles based on the selected task's state.
  assert.deepEqual(keyToAction({ sequence: "s" }, "logs", { taskActive: true }), {
    type: "command",
    command: "stop",
  });
  assert.deepEqual(keyToAction({ sequence: "s" }, "logs", { taskActive: false }), {
    type: "command",
    command: "start",
  });
  assert.deepEqual(keyToAction({ sequence: "s" }, "logs"), {
    type: "command",
    command: "start",
  });
  assert.deepEqual(actionArgs("start", "task-1"), ["start", "task-1"]);
  assert.deepEqual(keyToAction({ sequence: "A" }, "logs"), { type: "none" });
  assert.deepEqual(keyToAction({ sequence: "A" }, "logs", { taskNeedsInput: true }), {
    type: "command",
    command: "answer",
  });
  assert.deepEqual(actionArgs("answer", "task-1"), ["answer", "task-1"]);
  assert.deepEqual(keyToAction({ name: "a", shift: true }, "logs"), { type: "none" });
  assert.deepEqual(keyToAction({ name: "a", shift: true }, "logs", { taskNeedsInput: true }), {
    type: "command",
    command: "answer",
  });
  assert.deepEqual(keyToAction({ sequence: "R" }, "logs"), { type: "refresh" });
  assert.deepEqual(keyToAction({ sequence: "q" }, "logs"), { type: "quit" });
  assert.deepEqual(keyToAction({ sequence: "\u0003" }, "logs"), { type: "quit" });
  assert.deepEqual(keyToAction({ name: "c", ctrl: true }, "logs"), { type: "quit" });
  assert.deepEqual(keyToAction({ sequence: "x" }, "logs"), {
    type: "command",
    command: "challenge",
  });
  assert.deepEqual(actionArgs("challenge", "task-1"), ["challenge", "task-1"]);
  assert.deepEqual(keyToAction({ sequence: "S" }, "logs"), {
    type: "command",
    command: "sync-pr",
  });
  assert.deepEqual(keyToAction({ name: "s", shift: true }, "logs"), {
    type: "command",
    command: "sync-pr",
  });
  assert.deepEqual(actionArgs("sync-pr", "task-1"), ["sync-pr", "task-1"]);
  assert.deepEqual(keyToAction({ sequence: "w" }, "logs"), {
    type: "command",
    command: "walkthrough",
  });
  assert.deepEqual(actionArgs("walkthrough", "task-1"), [
    "walkthrough",
    "task-1",
    "--refresh",
  ]);
  assert.deepEqual(keyToAction({ sequence: "?" }, "logs"), { type: "ask" });
  assert.deepEqual(keyToAction({ sequence: "d" }, "walkthrough"), { type: "diff-prefix" });
  assert.deepEqual(keyToAction({ sequence: "D" }, "walkthrough"), { type: "none" });
  assert.deepEqual(keyToAction({ sequence: "1" }, "walkthrough", { diffPrefix: true }), {
    type: "diff-digit",
    digit: 1,
  });
  assert.deepEqual(keyToAction({ sequence: "2" }, "walkthrough", { diffPrefix: true }), {
    type: "diff-digit",
    digit: 2,
  });
  assert.deepEqual(keyToAction({ sequence: "\r" }, "walkthrough", { diffPrefix: true }), {
    type: "diff-commit",
  });
  assert.deepEqual(keyToAction({ sequence: "\x1b" }, "walkthrough", { diffPrefix: true }), {
    type: "diff-cancel",
  });
  assert.deepEqual(askArgs("task-1", "why this order?"), [
    "walkthrough",
    "task-1",
    "--ask",
    "why this order?",
  ]);
});

test("dashboard keys: x challenges the task and S syncs PR feedback", () => {
  assert.deepEqual(keyToAction({ sequence: "x" }, "logs"), {
    type: "command",
    command: "challenge",
  });
  assert.deepEqual(actionArgs("challenge", "task-1"), ["challenge", "task-1"]);

  assert.deepEqual(keyToAction({ sequence: "S" }, "logs"), {
    type: "command",
    command: "sync-pr",
  });
  assert.deepEqual(keyToAction({ name: "s", shift: true }, "logs"), {
    type: "command",
    command: "sync-pr",
  });
  assert.deepEqual(actionArgs("sync-pr", "task-1"), ["sync-pr", "task-1"]);

  // Lowercase s remains start/stop; uppercase X is not a binding.
  assert.deepEqual(keyToAction({ sequence: "s" }, "logs"), {
    type: "command",
    command: "start",
  });
  assert.deepEqual(keyToAction({ sequence: "X" }, "logs"), { type: "none" });
});

test("dashboard keys: p/P edit and approve the plan only while awaiting approval", () => {
  const context = { taskAwaitingApproval: true } as const;
  assert.deepEqual(keyToAction({ sequence: "p" }, "logs", context), {
    type: "command",
    command: "plan",
  });
  assert.deepEqual(actionArgs("plan", "task-1"), ["plan", "task-1", "--edit"]);

  assert.deepEqual(keyToAction({ sequence: "P" }, "logs", context), {
    type: "command",
    command: "approve",
  });
  assert.deepEqual(keyToAction({ name: "p", shift: true }, "logs", context), {
    type: "command",
    command: "approve",
  });
  assert.deepEqual(actionArgs("approve", "task-1"), ["approve", "task-1"]);

  // Every other state gets a clear status message and dispatches nothing.
  for (const other of [{}, { taskAwaitingApproval: false }]) {
    assert.deepEqual(keyToAction({ sequence: "p" }, "logs", other), {
      type: "notice",
      message: PLAN_NOT_READY_NOTICE,
    });
    assert.deepEqual(keyToAction({ sequence: "P" }, "logs", other), {
      type: "notice",
      message: APPROVE_NOT_READY_NOTICE,
    });
  }
  assert.match(PLAN_NOT_READY_NOTICE, /awaiting approval/);
  assert.match(APPROVE_NOT_READY_NOTICE, /awaiting approval/);
});

test("dashboard keys: v restarts the review and switches to the Review tab", () => {
  assert.deepEqual(keyToAction({ sequence: "v" }, "logs"), { type: "review" });
  assert.deepEqual(keyToAction({ name: "v" }, "diff"), { type: "review" });
  assert.deepEqual(keyToAction({ sequence: "V" }, "logs"), { type: "none" });
  assert.deepEqual(reviewArgs("task-1"), ["review", "task-1", "--restart"]);
});

test("dashboard keys: f dispatches the right fix pass and guards no-blocking-findings", () => {
  // No blocking findings → a status notice, never a worker launch.
  assert.deepEqual(keyToAction({ sequence: "f" }, "logs"), {
    type: "notice",
    message: "No blocking review findings — nothing to fix.",
  });
  assert.deepEqual(keyToAction({ sequence: "f" }, "logs", { taskHasBlockingFindings: false }), {
    type: "notice",
    message: "No blocking review findings — nothing to fix.",
  });

  // Interactive session → restart --from-review (resumes and seeds the chat).
  assert.deepEqual(
    keyToAction({ sequence: "f" }, "logs", {
      taskHasBlockingFindings: true,
      taskInteractive: true,
    }),
    { type: "fix", interactive: true },
  );
  assert.deepEqual(fixArgs("task-1", true), ["restart", "task-1", "--from-review"]);
  assert.deepEqual(fixArgs("task-1", true, [2, 4]), [
    "restart",
    "task-1",
    "--from-review",
    "--ignore",
    "2,4",
  ]);

  // Headless task → retry --from-review (the capped headless loop).
  assert.deepEqual(
    keyToAction({ sequence: "f" }, "logs", { taskHasBlockingFindings: true }),
    { type: "fix", interactive: false },
  );
  assert.deepEqual(fixArgs("task-1", false), ["retry", "task-1", "--from-review"]);
  assert.deepEqual(fixArgs("task-1", false, [1]), [
    "retry",
    "task-1",
    "--from-review",
    "--ignore",
    "1",
  ]);
  assert.deepEqual(keyToAction({ sequence: "F" }, "logs"), { type: "none" });
});

test("dashboard keys: f fixes a broken/weak challenge unless blocking findings win", () => {
  assert.deepEqual(
    keyToAction({ sequence: "f" }, "logs", { taskChallengeFixable: true }),
    { type: "challenge-fix" },
  );
  assert.deepEqual(challengeFixArgs("task-1"), ["retry", "task-1", "--from-challenge"]);

  // Blocking review findings take precedence over the challenge verdict.
  assert.deepEqual(
    keyToAction({ sequence: "f" }, "logs", {
      taskHasBlockingFindings: true,
      taskChallengeFixable: true,
      taskInteractive: true,
    }),
    { type: "fix", interactive: true },
  );
  assert.deepEqual(
    keyToAction({ sequence: "f" }, "logs", {
      taskHasBlockingFindings: true,
      taskChallengeFixable: true,
    }),
    { type: "fix", interactive: false },
  );

  // A survived challenge is not fixable.
  assert.deepEqual(keyToAction({ sequence: "f" }, "logs", { taskChallengeFixable: false }), {
    type: "notice",
    message: "No blocking review findings — nothing to fix.",
  });
});

test("dashboard keys: the fix checklist owns movement, toggles and dispatch", () => {
  const context = { fixPicker: true, taskHasBlockingFindings: true } as const;
  assert.deepEqual(keyToAction({ sequence: "j" }, "review", context), {
    type: "fix-move",
    delta: 1,
  });
  assert.deepEqual(keyToAction({ name: "down" }, "review", context), {
    type: "fix-move",
    delta: 1,
  });
  assert.deepEqual(keyToAction({ sequence: "k" }, "review", context), {
    type: "fix-move",
    delta: -1,
  });
  assert.deepEqual(keyToAction({ sequence: "J" }, "review", context), {
    type: "fix-scroll",
    delta: PAGE_SCROLL_LINES,
  });
  assert.deepEqual(keyToAction({ name: "pageup" }, "review", context), {
    type: "fix-scroll",
    delta: -PAGE_SCROLL_LINES,
  });
  assert.deepEqual(keyToAction({ sequence: " " }, "review", context), { type: "fix-toggle" });
  assert.deepEqual(keyToAction({ name: "space" }, "review", context), { type: "fix-toggle" });
  assert.deepEqual(keyToAction({ sequence: "a" }, "review", context), { type: "fix-toggle-all" });
  assert.deepEqual(keyToAction({ sequence: "\r" }, "review", context), { type: "fix-commit" });
  assert.deepEqual(keyToAction({ sequence: "\x1b" }, "review", context), { type: "fix-cancel" });
  assert.deepEqual(keyToAction({ sequence: "q" }, "review", context), { type: "fix-cancel" });
  // Unrelated dashboard actions are inert while the checklist is open.
  assert.deepEqual(keyToAction({ sequence: "f" }, "review", context), { type: "none" });
  assert.deepEqual(keyToAction({ sequence: "m" }, "review", context), { type: "none" });
  // Ctrl-C still quits rather than silently cancelling the checklist.
  assert.deepEqual(keyToAction({ sequence: "\u0003" }, "review", context), { type: "quit" });
});

test("dashboard model: interactive sessions are detected from the latest impl run", () => {
  assert.equal(isTaskInteractive({ workers: [{ dir: "/r", startedAt: "x", mode: "interactive" }] }), true);
  assert.equal(isTaskInteractive({ workers: [{ dir: "/r", startedAt: "x", mode: "headless" }] }), false);
  assert.equal(isTaskInteractive({ workers: [{ dir: "/r", startedAt: "x" }] }), false);
  assert.equal(isTaskInteractive({ workers: [] }), false);
});

test("dashboard preview commands: each tab invokes the requested CLI command", () => {
  assert.deepEqual(previewArgs("logs", "t1"), ["logs", "t1"]);
  assert.deepEqual(previewArgs("diff", "t1"), ["diff", "t1", "--stat"]);
  assert.deepEqual(previewArgs("review", "t1"), ["review", "t1"]);
  assert.deepEqual(previewArgs("walkthrough", "t1"), [
    "walkthrough",
    "t1",
    "--cached",
    "--color",
    "--diffs",
    "full",
  ]);
  assert.deepEqual(previewArgs("walkthrough", "t1", 44, "summary"), [
    "walkthrough",
    "t1",
    "--cached",
    "--color",
    "--diffs",
    "summary",
    "--width",
    "44",
  ]);
  assert.deepEqual(previewArgs("walkthrough", "t1", 44, "summary", [1, 3], [2]), [
    "walkthrough",
    "t1",
    "--cached",
    "--color",
    "--diffs",
    "summary",
    "--expand-diffs",
    "1,3",
    "--collapse-diffs",
    "2",
    "--width",
    "44",
  ]);
});

test("dashboard mouse: SGR wheel up/down is parsed with coordinates", () => {
  const parsed = parseSgrMouseEvents("\x1b[<64;12;7M\x1b[<65;13;8M");
  assert.equal(parsed.rest, "");
  assert.deepEqual(parsed.events, [
    { type: "wheel-up", x: 12, y: 7 },
    { type: "wheel-down", x: 13, y: 8 },
  ]);
});

test("dashboard mouse: modifier bits do not change the wheel direction", () => {
  const parsed = parseSgrMouseEvents("\x1b[<68;1;2M\x1b[<81;3;4M");
  assert.deepEqual(parsed.events, [
    { type: "wheel-up", x: 1, y: 2 },
    { type: "wheel-down", x: 3, y: 4 },
  ]);
});

test("dashboard mouse: partial sequences survive across input chunks", () => {
  const first = parseSgrMouseEvents("\x1b[<64;10");
  assert.deepEqual(first.events, []);
  assert.equal(first.rest, "\x1b[<64;10");

  const second = parseSgrMouseEvents(`${first.rest};5M`);
  assert.equal(second.rest, "");
  assert.deepEqual(second.events, [{ type: "wheel-up", x: 10, y: 5 }]);
});

test("dashboard mouse: split SGR release bytes are swallowed (never `m` = merge)", () => {
  const filter = new MouseKeypressFilter();
  // readline emits the report one character at a time (matches Node's
  // readline parser). The final lowercase m is the release report.
  for (const part of ["\x1b[<", "0", ";", "1", "0", ";", "5", "m"]) {
    assert.equal(filter.shouldIgnore(part), true, `must ignore mouse part ${JSON.stringify(part)}`);
  }
  // Real keyboard input after the mouse report is processed normally.
  assert.equal(filter.shouldIgnore("m"), false);
  assert.equal(filter.shouldIgnore("A"), false);

  // A report delivered in one keypress is also ignored.
  assert.equal(filter.shouldIgnore("\x1b[<0;1;2M"), true);
  assert.equal(filter.shouldIgnore("j"), false);

  // X10 reports: ESC[M plus exactly three bytes.
  for (const part of ["\x1b[M", " ", "#", "m"]) {
    assert.equal(filter.shouldIgnore(part), true, `must ignore X10 part ${JSON.stringify(part)}`);
  }
  assert.equal(filter.shouldIgnore("m"), false);
});

test("dashboard mouse: left clicks are parsed but releases/right clicks are ignored", () => {
  const parsed = parseSgrMouseEvents(
    "\x1b[<0;12;7M\x1b[<0;12;7m\x1b[<2;3;4M\x1b[<64;5;6M",
  );
  assert.deepEqual(parsed.events, [
    { type: "click", x: 12, y: 7 },
    { type: "wheel-up", x: 5, y: 6 },
  ]);
});

test("dashboard mouse: keyboard text around mouse reports is ignored", () => {
  const parsed = parseSgrMouseEvents("j\x1b[<64;1;2Mk");
  assert.equal(parsed.rest, "");
  assert.deepEqual(parsed.events, [{ type: "wheel-up", x: 1, y: 2 }]);
});
