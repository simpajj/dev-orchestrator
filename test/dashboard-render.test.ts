import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import type { Task } from "../src/lib/state.ts";
import { emptyUsage } from "../src/lib/workers/usage.ts";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";
import type { DashboardEntry } from "../src/lib/dashboard/model.ts";
import {
  dashboardLayout,
  fixPickerBody,
  fixPickerViewportOffset,
  previewBodyLines,
  renderDashboard,
  renderFooter,
  type DashboardSnapshot,
  type DashboardViewState,
} from "../src/lib/dashboard/render.ts";
import { previewBodyHeight } from "../src/lib/dashboard/view.ts";

function task(id: string, status: Task["status"] = "stopped"): Task {
  return {
    id,
    branch: `fader/${id}`,
    worktree: `/tmp/${id}`,
    base: "main",
    status,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function entry(id: string, status: Task["status"] = "stopped"): DashboardEntry {
  return {
    task: task(id, status),
    repoRoot: "/repo",
    projectDir: "/state/project",
    usage: { ...emptyUsage(), costUsd: 0.1, totalTokens: 1200, turns: 2 },
    outcome: status === "running" ? null : "completed",
    live: null,
  };
}

function view(overrides: Partial<DashboardViewState> = {}): DashboardViewState {
  return {
    selectedIndex: 0,
    listOffset: 0,
    previewOffset: 0,
    tab: "logs",
    lastRefreshed: new Date("2026-01-01T12:34:56Z"),
    ...overrides,
  };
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

test("dashboard render: every frame line has the terminal width and row count", () => {
  const previewLines = Array.from({ length: 30 }, (_, i) =>
    i === 6 ? "\x1b[31mred line that is intentionally much longer than the preview pane width\x1b[0m" : `preview line ${i}`,
  );
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha", "running"), entry("beta")],
    preview: { tab: "logs", lines: previewLines },
  };
  const frame = renderDashboard(snapshot, view({ previewOffset: 5 }), { columns: 80, rows: 24 });

  assert.equal(frame.length, 24);
  for (const line of frame) assert.equal(visibleLength(line), 80);
  const plain = frame.map(stripVTControlCharacters);
  assert.match(plain[0]!, /Tasks \(2\)/);
  assert.match(plain[0]!, /Preview: Logs/);
  assert.match(plain[23]!, /updated \d\d:\d\d:\d\d/);
  assert.match(plain[23]!, /q quit/);
  assert.match(plain[23]!, /\bs\b/);
  assert.match(plain[23]!, /h help/);
  assert.match(plain[1]!, /6(?:-\d+)?\/30/);

  const red = frame.find((line) => stripVTControlCharacters(line).includes("red line"));
  assert.ok(red, "preview content should be visible");
  assert.ok(stripVTControlCharacters(red!).startsWith("│"));
  assert.ok(stripVTControlCharacters(red!).endsWith("│"), "ANSI reset must protect the right pane border");
  assert.equal(visibleLength(red!), 80);
});

test("dashboard render: review findings wrap to the pane instead of truncating", () => {
  const long =
    "The change protects the backend from the incident's analytics stampede by serialising " +
    "requests per portfolio and coalescing in-flight ranges. FINAL";
  const body = previewBodyLines({ tab: "review", lines: [`- Rationale: ${long}`] }, "alpha", 40);
  assert.ok(body.length > 1, "the finding should span multiple lines");
  for (const line of body) assert.ok(visibleLength(line) <= 40);
  assert.equal(body.join(" ").replace(/\s+/g, " ").trim(), `- Rationale: ${long}`);
  assert.ok(
    body.slice(1).every((line) => line.startsWith("  ")),
    "continuation lines keep the bullet's hanging indent",
  );

  // Other tabs preserve their own line structure (logs/diffs are pre-formatted).
  assert.deepEqual(
    previewBodyLines({ tab: "logs", lines: [`- Rationale: ${long}`] }, "alpha", 40),
    [`- Rationale: ${long}`],
  );

  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "review", lines: ["## Summary", long] },
  };
  const frame = renderDashboard(snapshot, view({ tab: "review" }), { columns: 100, rows: 20 });
  const text = frame.map(stripVTControlCharacters).join("\n");
  assert.match(text, /analytics stampede by serialising requests per portfolio/);
  assert.match(text, /FINAL/);
});

test("dashboard render: fix picker lists blocking findings with cursor and key hints", () => {
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "review", lines: ["review body is replaced while picking"] },
    fixPicker: {
      items: [
        {
          index: 1,
          title: "First blocker",
          severity: "blocking",
          suggestion: "Add the missing guard.",
          selected: true,
        },
        {
          index: 2,
          title: "Optional cleanup",
          severity: "minor",
          suggestion: "Name the constant.",
          selected: false,
        },
        { index: 3, title: "Second blocker", severity: "blocking", selected: false },
      ],
      cursor: 2,
    },
  };
  const frame = renderDashboard(snapshot, view({ tab: "review" }), { columns: 100, rows: 24 });
  const text = frame.map(stripVTControlCharacters).join("\n");
  assert.match(text, /Preview: Fix findings/);
  assert.match(text, /\[x\] 1\. \[blocking\] First blocker/);
  assert.match(text, /\[ \] 2\. \[minor\] Optional cleanup/);
  assert.match(text, /▸ \[ \] 3\. \[blocking\] Second blocker/);
  assert.match(text, /space toggle/);
  assert.match(text, /enter fix/);
  assert.match(text, /Fix: Add the missing guard\./);
  assert.match(text, /Fix: Name the constant\./);
  assert.match(text, /1 of 3 selected/);
  assert.match(text, /1\/2 blocking/);
  assert.match(text, /0\/1 minor/);
  assert.match(text, /esc cancel/);
  assert.doesNotMatch(text, /review body is replaced/);
});

test("dashboard render: fix picker scrolls to keep the cursor visible", () => {
  const items = Array.from({ length: 30 }, (_, index) => ({
    index: index + 1,
    title: `Finding ${index + 1}`,
    severity: "blocking" as const,
    selected: true,
  }));
  const picker = { items, cursor: 24 };
  const dimensions = { columns: 90, rows: 16 };
  const layout = dashboardLayout(dimensions);
  const body = fixPickerBody(picker, layout.right);
  const offset = fixPickerViewportOffset(body, 0, previewBodyHeight(layout.contentRows));
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "review", lines: [] },
    fixPicker: picker,
  };
  const frame = renderDashboard(
    snapshot,
    view({ tab: "review", previewOffset: offset }),
    dimensions,
  );
  const text = frame.map(stripVTControlCharacters).join("\n");
  assert.ok(offset > 0, "the cursor should scroll the picker");
  assert.match(text, /▸ \[x\] 25\. \[blocking\] Finding 25/);
  assert.doesNotMatch(text, /1\. Finding 1\b/);
});

test("dashboard render: tasks render as 2-line cards with no table header", () => {
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha"), entry("beta")],
    preview: { tab: "logs", lines: ["preview"] },
  };
  const frame = renderDashboard(snapshot, view(), { columns: 120, rows: 12 });
  const plain = frame.map(stripVTControlCharacters);

  assert.ok(plain[1]!.includes("▸ ✓ alpha"));
  assert.ok(plain[2]!.includes("     READY   review: – · $0.1000 · 1.2k"));
  assert.ok(plain[3]!.includes("  ✓ beta"));
  assert.ok(plain[4]!.includes("     READY   review: – · $0.1000 · 1.2k"));
  const text = plain.join("\n");
  assert.doesNotMatch(text, /TASK\s+STATUS\s+REVIEW\s+USAGE/);
});

test("dashboard render: task-list viewport uses complete 2-line cards", () => {
  const entries = Array.from({ length: 8 }, (_, i) => entry(`task-${i}`));
  const snapshot: DashboardSnapshot = {
    entries,
    preview: { tab: "logs", lines: ["preview"] },
  };
  const frame = renderDashboard(
    snapshot,
    view({ selectedIndex: 5, listOffset: 2 }),
    { columns: 90, rows: 10 },
  );
  const plain = frame.map(stripVTControlCharacters);
  const text = plain.join("\n");

  // 8 content rows = 4 complete cards: indices 2,3,4,5.
  for (const id of ["task-2", "task-3", "task-4", "task-5"]) assert.match(text, new RegExp(id));
  assert.doesNotMatch(text, /task-1/);
  assert.doesNotMatch(text, /task-6/);
  assert.match(plain[1]!, /task-2/);
  assert.match(plain[2]!, /READY/);
  assert.match(plain[7]!, /task-5/);
  assert.match(plain[8]!, /READY/);
});

test("dashboard render: active tab is a filled pill, inactive tabs are dim, and a divider separates content", () => {
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "diff", lines: ["diff --stat output"] },
  };
  const frame = renderDashboard(snapshot, view({ tab: "diff" }), { columns: 70, rows: 12 });
  const tabs = frame[1]!;
  assert.ok(tabs.includes("\x1b[48;5;"), "active tab is a filled pill");
  assert.ok(tabs.includes("\x1b[1m"), "pill text is bold");
  assert.ok(tabs.includes("\x1b[2m"), "inactive tabs and range are dimmed");

  const plainTabs = stripVTControlCharacters(tabs);
  assert.match(plainTabs, /2 Diff/);
  assert.match(plainTabs, /1 Logs/);
  assert.match(plainTabs, /3 Review/);

  const segments = stripVTControlCharacters(frame[2]!).split("│");
  assert.match(segments[2]!, /^─+$/);
  assert.ok(segments[2]!.length > 10, "divider spans the preview pane");
  assert.match(stripVTControlCharacters(frame[0]!), /Preview: Diff/);
  assert.match(stripVTControlCharacters(frame[11]!), /q quit/);
  assert.match(stripVTControlCharacters(frame[11]!), /h help/);
});

test("dashboard render: NO_COLOR removes color and selection background but keeps styling", () => {
  withNoColor(true, () => {
    const snapshot: DashboardSnapshot = {
      entries: [entry("alpha", "running")],
      preview: { tab: "logs", lines: ["preview"] },
    };
    const frame = renderDashboard(snapshot, view(), { columns: 80, rows: 12 });
    const text = frame.join("\n");
    assert.ok(!text.includes("\x1b[48;5;236m"));
    assert.ok(!/\x1b\[(?:3[0-9]|4[0-9]|38;|48;)/.test(text));
    assert.ok(frame[1]!.includes("\x1b[7m"), "selection falls back to inverse");
    assert.ok(frame[1]!.includes("\x1b[2m"));
    assert.ok(frame[1]!.includes("\x1b[1m"));
  });
});

test("dashboard render: empty previews show one clean, tab-specific message", () => {
  const logs: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "logs", lines: [] },
  };
  const logsFrame = renderDashboard(logs, view(), { columns: 90, rows: 12 });
  const logsText = logsFrame.map(stripVTControlCharacters).join("\n");
  assert.match(logsText, /No logs captured yet for alpha\./);
  assert.doesNotMatch(logsText, /\(no output\)/);
  assert.doesNotMatch(logsText, /^\s*!/m);

  const review: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "review", lines: [] },
  };
  const reviewFrame = renderDashboard(review, view({ tab: "review" }), { columns: 90, rows: 12 });
  assert.match(
    reviewFrame.map(stripVTControlCharacters).join("\n"),
    /No review findings yet for alpha\./,
  );

  const diff: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "diff", lines: [] },
  };
  const diffFrame = renderDashboard(diff, view({ tab: "diff" }), { columns: 90, rows: 12 });
  assert.match(diffFrame.map(stripVTControlCharacters).join("\n"), /No diff captured yet for alpha\./);
});

test("dashboard render: no-output errors become an empty state instead of a banner plus stderr", () => {
  const message = 'fader: no output available for task "alpha"';
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "logs", lines: [message], error: message },
  };
  const frame = renderDashboard(snapshot, view(), { columns: 90, rows: 12 });
  const text = frame.map(stripVTControlCharacters).join("\n");
  assert.match(text, /No logs captured yet for alpha\./);
  assert.doesNotMatch(text, /no output available/i);
  assert.equal((text.match(/No logs captured yet/g) ?? []).length, 1);
  assert.doesNotMatch(text, /^\s*!/m);
});

test("dashboard render: genuine errors are visible exactly once", () => {
  const message = "fader: failed to inspect worktree";
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "review", lines: [message], error: message },
  };
  const frame = renderDashboard(snapshot, view({ tab: "review" }), { columns: 90, rows: 12 });
  const text = frame.map(stripVTControlCharacters).join("\n");
  assert.equal((text.match(/failed to inspect worktree/g) ?? []).length, 1);
  assert.equal((text.match(/!/g) ?? []).length, 1);
  assert.doesNotMatch(text, /No review findings yet/);
});

test("dashboard render: A answer appears only when the selected task needs input", () => {
  const regular: DashboardSnapshot = {
    entries: [entry("alpha", "running")],
    preview: { tab: "logs", lines: ["preview"] },
  };
  const regularFrame = renderDashboard(regular, view(), { columns: 200, rows: 12 });
  assert.doesNotMatch(stripVTControlCharacters(regularFrame[11]!), /A answer/);

  const waiting: DashboardSnapshot = {
    entries: [
      {
        ...entry("blocked", "needs_input"),
        task: {
          ...task("blocked", "needs_input"),
          needsInput: {
            requestId: "r1",
            taskId: "blocked",
            question: "Which API?",
            askedAt: "2026-01-01T00:00:00.000Z",
            runDir: "/tmp/run",
          },
        },
      },
    ],
    preview: { tab: "logs", lines: ["preview"] },
  };
  const waitingFrame = renderDashboard(waiting, view(), { columns: 200, rows: 12 });
  assert.match(stripVTControlCharacters(waitingFrame[3]!), /NEEDS INPUT/);
  assert.match(stripVTControlCharacters(waitingFrame[3]!), /\[A\] Answer/);
  assert.match(stripVTControlCharacters(waitingFrame[1]!), /\? blocked/);
});

test("dashboard render: footer keys are bold, labels are dim, and timestamp stays dim", () => {
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "logs", lines: ["preview"] },
  };
  const frame = renderDashboard(snapshot, view(), { columns: 170, rows: 12 });
  const footer = frame[11]!;
  assert.match(footer, /\x1b\[1mj\/k\x1b\[22m/);
  assert.match(footer, /\x1b\[2mselect\x1b\[22m/);
  assert.match(footer, /\x1b\[2mupdated \d\d:\d\d:\d\d\x1b\[22m/);
  assert.match(stripVTControlCharacters(footer), /q quit/);

  const narrow = renderFooter(80, new Date("2026-01-01T12:34:56Z"), "stop");
  assert.match(narrow, /\x1b\[1mj\/k\x1b\[22m/);
  assert.match(narrow, /\x1b\[1ms\x1b\[22m/);
  assert.match(narrow, /\x1b\[2mupdated \d\d:\d\d:\d\d\x1b\[22m/);
});

test("dashboard render: small terminals still produce bounded frames", () => {
  const snapshot: DashboardSnapshot = {
    entries: [],
    preview: { tab: "review", lines: [] },
  };
  const frame = renderDashboard(snapshot, view({ tab: "review" }), { columns: 30, rows: 6 });
  assert.equal(frame.length, 6);
  for (const line of frame) assert.equal(visibleLength(line), 30);
});

test("dashboard render: no tasks shows the first-run home panel", () => {
  const snapshot: DashboardSnapshot = {
    entries: [],
    preview: { tab: "logs", lines: [] },
  };
  const frame = renderDashboard(snapshot, view(), { columns: 90, rows: 16 });
  const text = stripVTControlCharacters(frame.join("\n"));
  assert.match(text, /Welcome to fader ui/);
  assert.match(text, /\[n\] Start a new task \(Linear issue or prompt\)/);
  assert.match(text, /\[h\] View all shortcuts/);
  assert.doesNotMatch(text, /No logs captured yet/);
  for (const line of frame) assert.equal(visibleLength(line), 90);
});

test("dashboard render: an active filter shows a badge and a no-match state", () => {
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha"), entry("beta")],
    totalEntries: 2,
    filter: "beta",
    preview: { tab: "logs", lines: [] },
  };
  const filtered = renderDashboard(snapshot, view(), { columns: 100, rows: 16 });
  const filteredText = stripVTControlCharacters(filtered.join("\n"));
  assert.match(filteredText, /Tasks \(1\/2\)/);
  assert.match(filteredText, /\[filter: beta\]/);

  const none = renderDashboard(
    { ...snapshot, entries: [], filter: "missing" },
    view(),
    { columns: 100, rows: 16 },
  );
  const noneText = stripVTControlCharacters(none.join("\n"));
  assert.match(noneText, /No tasks matching "missing"/);
  assert.match(noneText, /\[Esc\] Clear filter/);
  assert.match(noneText, /\[filter: missing\]/);
  for (const line of none) assert.equal(visibleLength(line), 100);
});

test("dashboard render: Walkthrough is the fourth preview tab", () => {
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "walkthrough", lines: ["Summary", "1. Centralize the guard"] },
  };
  const frame = renderDashboard(snapshot, view({ tab: "walkthrough" }), { columns: 96, rows: 14 });
  const tabs = stripVTControlCharacters(frame[1]!);
  assert.match(tabs, /4 Walkthrough/);
  assert.match(tabs, /1 Logs/);
  assert.match(tabs, /2 Diff/);
  assert.match(tabs, /3 Review/);
  assert.match(stripVTControlCharacters(frame[0]!), /Preview: Walkthrough/);
  assert.match(frame.map(stripVTControlCharacters).join("\n"), /Centralize the guard/);

  const empty: DashboardSnapshot = {
    entries: [entry("alpha")],
    preview: { tab: "walkthrough", lines: [] },
  };
  const emptyFrame = renderDashboard(empty, view({ tab: "walkthrough" }), { columns: 96, rows: 14 });
  assert.match(
    emptyFrame.map(stripVTControlCharacters).join("\n"),
    /No walkthrough yet for alpha\./,
  );

  // At a common 80-column terminal the fourth tab stays readable; the
  // scroll range compacts instead of truncating the label.
  const narrow = renderDashboard(
    { entries: [entry("alpha")], preview: { tab: "walkthrough", lines: Array.from({ length: 30 }, (_, i) => `line ${i}`) } },
    view({ tab: "walkthrough", previewOffset: 5 }),
    { columns: 80, rows: 24 },
  );
  const narrowTabs = stripVTControlCharacters(narrow[1]!);
  assert.match(narrowTabs, /4 Walkthrough/);
  assert.match(narrowTabs, /6\/30/);
});

test("dashboard chrome: rounded borders, CTA row under the divider, and CTA-aware body math", () => {
  const previewLines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha", "running")],
    preview: { tab: "logs", lines: previewLines },
  };
  const dimensions = { columns: 80, rows: 24 };
  const frame = renderDashboard(snapshot, view({ previewOffset: 5 }), dimensions);
  const plain = frame.map(stripVTControlCharacters);

  // Rounded primary chrome with a junction; secondary vertical borders dim.
  assert.ok(plain[0]!.startsWith("╭─ Tasks (1)"));
  assert.ok(plain[0]!.endsWith("╮"));
  assert.match(plain[0]!, /┬/);
  assert.ok(frame[0]!.includes("\x1b[38;5;39m"), "primary border is subtly accented");
  assert.ok(frame[1]!.includes("\x1b[2m│"), "pane borders are dim");
  assert.ok(plain[23]!.startsWith("╰"));
  assert.ok(plain[23]!.endsWith("╯"));

  // Tab bar, divider, CTA strip, then the scrollable body.
  assert.match(plain[1]!, /1 Logs/);
  assert.match(plain[2]!, /│─+│$/);
  assert.ok(plain[3]!.includes("RUNNING"), "CTA strip sits directly under the divider");
  assert.ok(plain[3]!.includes("[a] Attach"));
  assert.ok(plain[3]!.includes("[s] Stop"));
  assert.match(plain[4]!, /line 5/, "preview offset starts at the first body row");
  assert.match(plain[22]!, /line 23/, "banner + chrome leave 19 scrollable rows");
  assert.doesNotMatch(plain[22]!, /line 24/);

  // Every frame line is still exactly the terminal width.
  for (const line of frame) assert.equal(visibleLength(line), 80);
});

test("dashboard render: h help overlay replaces the frame with grouped keybindings", () => {
  const snapshot: DashboardSnapshot = {
    entries: [entry("alpha", "awaiting_approval")],
    preview: { tab: "logs", lines: ["preview"] },
  };
  const frame = renderDashboard(snapshot, view({ helpOpen: true }), { columns: 80, rows: 24 });
  assert.equal(frame.length, 24);
  for (const line of frame) assert.equal(visibleLength(line), 80);
  const text = frame.map(stripVTControlCharacters).join("\n");
  for (const title of ["Navigation", "Task Actions", "Review & Walkthrough", "Plan & Input"]) {
    assert.match(text, new RegExp(title));
  }
  assert.match(text, /p, P\s+Edit \/ approve plan \(awaiting approval\)/);
  assert.match(text, /q, Ctrl-C\s+Quit fader ui/);
  assert.match(text, /╭─ Help /);
  assert.match(text, /╰─+╯/);
});
