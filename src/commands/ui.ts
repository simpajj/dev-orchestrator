import { spawn, type ChildProcess } from "node:child_process";
import * as readline from "node:readline";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRootFrom } from "../lib/git.ts";
import { fail } from "../lib/ui.ts";
import { actionArgs, previewArgs } from "../lib/dashboard/commands.ts";
import { loadDashboardEntries } from "../lib/dashboard/data.ts";
import {
  keyToAction,
  MouseKeypressFilter,
  parseSgrMouseEvents,
  WHEEL_SCROLL_LINES,
  type DashboardAction,
  type DashboardCommand,
  type DashboardKey,
} from "../lib/dashboard/input.ts";
import {
  entryKey,
  isTaskActive,
  isTaskAwaitingInput,
  type DashboardEntry,
} from "../lib/dashboard/model.ts";
import { dashboardLayout, renderDashboard } from "../lib/dashboard/render.ts";
import {
  clampViewport,
  ensureSelectionVisible,
  moveSelection,
  scrollViewport,
  taskCardViewportHeight,
  type PreviewTab,
} from "../lib/dashboard/view.ts";

const CLI_PATH = resolve(process.argv[1] ?? fileURLToPath(new URL("../cli.ts", import.meta.url)));

const ENTER_ALT = "\x1b[?1049h";
const EXIT_ALT = "\x1b[?1049l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const MOUSE_ON = "\x1b[?1000h\x1b[?1006h";
const MOUSE_OFF = "\x1b[?1000l\x1b[?1006l";

const PREVIEW_TIMEOUT_MS = 10_000;
const REFRESH_MS = 2_000;
const MAX_CAPTURE_CHARS = 500_000;

export interface UiOptions {
  /** True only when --repo was explicitly supplied. */
  scopeToRepo?: boolean;
}

interface CaptureResult {
  lines: string[];
  error: string | null;
}

function captureLimit(text: string): string {
  return text.length > MAX_CAPTURE_CHARS ? text.slice(-MAX_CAPTURE_CHARS) : text;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Interactive dashboard. All rendering/state logic lives in lib/dashboard/*;
 * this module only owns the TTY lifecycle, child handoff, and timers.
 */
export async function cmdUi(opts: UiOptions = {}): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    fail("dev ui requires an interactive terminal (stdin and stdout must be TTYs)");
  }

  // Global by default (all projects, matching dev list). Only an explicit
  // --repo scopes the dashboard to the current project.
  const repoRoot = opts.scopeToRepo ? await repoRootFrom(process.cwd()) : null;
  if (opts.scopeToRepo && repoRoot === null) {
    fail("dev ui --repo: not inside a git repository");
  }

  let entries: DashboardEntry[] = [];
  let loadErrors: string[] = [];
  let previewLines: string[] = [];
  let previewError: string | null = null;
  let previewLoading = false;
  let previewKey: string | null = null;
  let previewToken = 0;
  let mouseBuffer = "";
  // Suppresses the individual keypresses readline produces from a mouse
  // report (its release byte is literally "m" — the merge binding).
  const mouseFilter = new MouseKeypressFilter();
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let refreshing = false;
  let pendingRefresh = false;
  let runningChild = false;
  let currentChild: ChildProcess | null = null;
  let suspended = false;
  let closed = false;
  let cleaned = false;
  let finishUi: (() => void) | null = null;

  const view = {
    selectedIndex: 0,
    listOffset: 0,
    previewOffset: 0,
    tab: "logs" as PreviewTab,
    lastRefreshed: null as Date | null,
  };

  function dimensions(): { columns: number; rows: number } {
    return {
      columns: process.stdout.columns || 80,
      rows: process.stdout.rows || 24,
    };
  }

  function listCardHeight(): number {
    const contentRows = Math.max(0, dimensions().rows - 3);
    const errorRows = loadErrors.length > 0 ? 1 : 0;
    return taskCardViewportHeight(Math.max(0, contentRows - errorRows));
  }

  function previewHeight(): number {
    // Content rows minus the tab bar and its divider.
    return Math.max(0, dimensions().rows - 4);
  }

  function draw(): void {
    if (suspended || closed) return;
    const lines = renderDashboard(
      {
        entries,
        error: loadErrors.length > 0 ? loadErrors.join("; ") : null,
        preview: {
          tab: view.tab,
          lines: previewLines,
          error: previewError,
          loading: previewLoading,
        },
      },
      view,
      dimensions(),
    );
    // One write per frame, wrapped in synchronized-output markers.
    process.stdout.write(`\x1b[?2026h\x1b[H${lines.join("\r\n")}\x1b[0J\x1b[?2026l`);
  }

  function enterTui(): void {
    process.stdout.write(ENTER_ALT + HIDE_CURSOR + MOUSE_ON);
    try {
      process.stdin.setRawMode(true);
    } catch {
      // The TTY check above makes this unlikely; keep the UI alive if it fails.
    }
    process.stdin.resume();
  }

  function leaveTui(): void {
    try {
      process.stdin.setRawMode(false);
    } catch {
      // Already detached from the TTY.
    }
    try {
      process.stdin.pause();
    } catch {
      // Best effort.
    }
    process.stdout.write(MOUSE_OFF + SHOW_CURSOR + EXIT_ALT);
  }

  function cleanup(): void {
    if (cleaned) return;
    cleaned = true;
    closed = true;
    suspended = true;
    if (refreshTimer !== undefined) {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
    }
    detachInput();
    process.off("SIGWINCH", onResize);
    try {
      process.stdin.setRawMode(false);
    } catch {
      // Already detached from the TTY.
    }
    try {
      process.stdin.pause();
    } catch {
      // Best effort.
    }
    try {
      process.stdout.write(MOUSE_OFF + SHOW_CURSOR + EXIT_ALT);
    } catch {
      // Nothing more we can safely do during shutdown.
    }
  }

  function quit(): void {
    if (closed) return;
    cleanup();
    finishUi?.();
  }

  function startTimer(): void {
    if (refreshTimer !== undefined || closed) return;
    refreshTimer = setInterval(() => {
      void refresh();
    }, REFRESH_MS);
  }

  function stopTimer(): void {
    if (refreshTimer === undefined) return;
    clearInterval(refreshTimer);
    refreshTimer = undefined;
  }

  function attachInput(): void {
    process.stdin.on("keypress", onKeypress);
    process.stdin.on("data", onMouseData);
  }

  function detachInput(): void {
    process.stdin.off("keypress", onKeypress);
    process.stdin.off("data", onMouseData);
  }

  async function capturePreview(entry: DashboardEntry, tab: PreviewTab): Promise<CaptureResult> {
    const args = previewArgs(tab, entry.task.id);
    return new Promise((resolve) => {
      let settled = false;
      let stdout = "";
      let stderr = "";
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, [CLI_PATH, ...args], {
          cwd: entry.repoRoot || process.cwd(),
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        resolve({ lines: [], error: errorMessage(err) });
        return;
      }

      const finish = (error: string | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // When the command failed, stderr is the error (rendered once by the
        // preview); do not also inject the same text as body lines.
        const text = (error === null ? [stdout, stderr] : [stdout])
          .filter((part) => part.trim() !== "")
          .join("\n")
          .replace(/\s+$/, "");
        const lines = text === "" ? [] : text.split("\n").map((line) => line.replace(/\r$/, ""));
        resolve({ lines, error });
      };

      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish(`timed out after ${Math.round(PREVIEW_TIMEOUT_MS / 1000)}s`);
      }, PREVIEW_TIMEOUT_MS);

      child.stdout?.on("data", (chunk: Buffer) => {
        stdout = captureLimit(stdout + chunk.toString("utf8"));
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = captureLimit(stderr + chunk.toString("utf8"));
      });
      child.on("error", (err) => finish(errorMessage(err)));
      child.on("close", (code) => {
        if (code !== 0 && stdout.trim() === "") finish(stderr.trim() || `exit ${code}`);
        else finish(null);
      });
    });
  }

  async function fetchPreview(entry: DashboardEntry, tab: PreviewTab, reset: boolean): Promise<void> {
    const token = ++previewToken;
    previewKey = entryKey(entry);
    if (reset) {
      view.previewOffset = 0;
      previewLines = [];
      previewError = null;
    }
    previewLoading = true;
    draw();

    const result = await capturePreview(entry, tab);
    if (token !== previewToken || suspended || closed) return;

    previewLoading = false;
    previewLines = result.lines;
    previewError = result.error;
    view.previewOffset = clampViewport(view.previewOffset, previewLines.length, previewHeight());
    view.lastRefreshed = new Date();
    draw();
  }

  async function refresh(): Promise<void> {
    if (suspended || closed) return;
    if (refreshing) {
      pendingRefresh = true;
      return;
    }
    refreshing = true;
    try {
      const selectedKey = entries[view.selectedIndex] ? entryKey(entries[view.selectedIndex]!) : previewKey;
      let result: ReturnType<typeof loadDashboardEntries>;
      try {
        result = loadDashboardEntries({ repoRoot });
      } catch (err) {
        result = { entries: [], errors: [errorMessage(err)] };
      }

      entries = result.entries;
      loadErrors = result.errors;

      let index = selectedKey === null ? -1 : entries.findIndex((entry) => entryKey(entry) === selectedKey);
      if (index < 0) index = entries.length === 0 ? 0 : Math.min(view.selectedIndex, entries.length - 1);
      view.selectedIndex = index;
      view.listOffset = ensureSelectionVisible(
        view.listOffset,
        view.selectedIndex,
        listCardHeight(),
        entries.length,
      );
      view.lastRefreshed = new Date();
      draw();

      const entry = entries[view.selectedIndex];
      if (!entry) {
        previewToken++;
        previewKey = null;
        previewLines = [];
        previewError = null;
        previewLoading = false;
        draw();
        return;
      }

      const key = entryKey(entry);
      await fetchPreview(entry, view.tab, key !== previewKey);
    } finally {
      refreshing = false;
      if (pendingRefresh && !closed && !suspended) {
        pendingRefresh = false;
        void refresh();
      }
    }
  }

  function selectIndex(next: number): void {
    if (entries.length === 0) return;
    const index = Math.min(entries.length - 1, Math.max(0, Math.floor(next)));
    if (index === view.selectedIndex) return;
    view.selectedIndex = index;
    view.listOffset = ensureSelectionVisible(view.listOffset, index, listCardHeight(), entries.length);
    previewKey = null;
    previewLines = [];
    previewError = null;
    view.previewOffset = 0;
    draw();
    const entry = entries[index];
    if (entry) void fetchPreview(entry, view.tab, false);
  }

  function moveSelected(delta: number): void {
    if (entries.length === 0) return;
    selectIndex(moveSelection(view.selectedIndex, delta, entries.length));
  }

  /**
   * Map a mouse click in the task-list pane to a card selection. Clicking is
   * deliberately non-destructive: it can select, never attach/merge/clean.
   */
  function clickTask(x: number, y: number): boolean {
    if (entries.length === 0) return false;
    const layout = dashboardLayout(dimensions());
    // 1-based terminal coordinates; content starts inside the top/left border.
    if (x < 2 || x > layout.left + 1) return false;
    if (y < 2 || y > layout.contentRows + 1) return false;
    const errorRows = loadErrors.length > 0 ? 1 : 0;
    const listRow = y - 2 - errorRows;
    if (listRow < 0) return false;
    const cardHeight = taskCardViewportHeight(Math.max(0, layout.contentRows - errorRows));
    if (cardHeight <= 0) return false;
    const cardIndex = Math.floor(listRow / 2);
    if (cardIndex >= cardHeight) return false;
    // Match renderTaskPane exactly: the drawn offset may be adjusted from
    // view.listOffset to keep the selection visible.
    const offset = ensureSelectionVisible(
      view.listOffset,
      view.selectedIndex,
      cardHeight,
      entries.length,
    );
    const index = offset + cardIndex;
    if (index < 0 || index >= entries.length) return false;
    selectIndex(index);
    return true;
  }

  function scrollPreview(delta: number): void {
    view.previewOffset = scrollViewport(view.previewOffset, delta, previewLines.length, previewHeight());
    draw();
  }

  function setTab(tab: PreviewTab): void {
    if (tab === view.tab) return;
    view.tab = tab;
    view.previewOffset = 0;
    previewKey = null;
    previewLines = [];
    previewError = null;
    draw();
    const entry = entries[view.selectedIndex];
    if (entry) void fetchPreview(entry, tab, false);
  }

  function runInherited(entry: DashboardEntry, args: string[]): Promise<{ error?: string }> {
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, [CLI_PATH, ...args], {
          cwd: entry.repoRoot || process.cwd(),
          env: process.env,
          stdio: "inherit",
        });
      } catch (err) {
        resolve({ error: errorMessage(err) });
        return;
      }
      currentChild = child;
      child.on("error", (err) => {
        currentChild = null;
        resolve({ error: errorMessage(err) });
      });
      child.on("exit", (code, signal) => {
        currentChild = null;
        resolve({
          error:
            signal !== null
              ? `terminated by ${signal}`
              : code !== null && code !== 0
                ? `exit ${code}`
                : undefined,
        });
      });
    });
  }

  async function runCommand(command: DashboardCommand): Promise<void> {
    if (suspended || closed) return;
    const entry = entries[view.selectedIndex];
    if (!entry) return;

    runningChild = true;
    stopTimer();
    detachInput();
    suspended = true;
    leaveTui();

    let result: { error?: string } = {};
    try {
      result = await runInherited(entry, actionArgs(command, entry.task.id));
    } finally {
      runningChild = false;
      suspended = false;
      enterTui();
      attachInput();
      startTimer();
      draw();
    }

    await refresh();
    if (result.error) {
      previewError = `dev ${command}: ${result.error}`;
      draw();
    }
  }

  function applyAction(action: DashboardAction): void {
    switch (action.type) {
      case "quit":
        quit();
        break;
      case "refresh":
        void refresh();
        break;
      case "select":
        moveSelected(action.delta);
        break;
      case "scroll":
        scrollPreview(action.delta);
        break;
      case "tab":
        setTab(action.tab);
        break;
      case "command":
        void runCommand(action.command);
        break;
      case "none":
        break;
    }
  }

  function onKeypress(_text: string | undefined, key: DashboardKey): void {
    if (suspended || closed) return;
    const sequence = key.sequence ?? "";
    if (mouseFilter.shouldIgnore(sequence)) return;

    const selected = entries[view.selectedIndex];
    applyAction(
      keyToAction(key, view.tab, {
        taskActive: selected ? isTaskActive(selected.task) : false,
        taskNeedsInput: selected ? isTaskAwaitingInput(selected.task) : false,
      }),
    );
  }

  function onMouseData(chunk: Buffer | string): void {
    if (suspended || closed) return;
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (mouseBuffer === "" && !text.includes("\x1b")) return;
    mouseBuffer += text;
    const parsed = parseSgrMouseEvents(mouseBuffer);
    mouseBuffer = parsed.rest;
    let changed = false;
    for (const event of parsed.events) {
      if (event.type === "click") {
        clickTask(event.x, event.y);
        continue;
      }
      view.previewOffset = scrollViewport(
        view.previewOffset,
        event.type === "wheel-up" ? -WHEEL_SCROLL_LINES : WHEEL_SCROLL_LINES,
        previewLines.length,
        previewHeight(),
      );
      changed = true;
    }
    if (changed) draw();
  }

  function onResize(): void {
    if (suspended || closed) return;
    view.listOffset = ensureSelectionVisible(
      view.listOffset,
      view.selectedIndex,
      listCardHeight(),
      entries.length,
    );
    draw();
  }

  function onSignal(signal: NodeJS.Signals): void {
    // While an interactive child owns the terminal, Ctrl-C belongs to it.
    if (runningChild && signal === "SIGINT") return;
    if (currentChild !== null) {
      try {
        currentChild.kill("SIGTERM");
      } catch {
        // Child already exited.
      }
    }
    cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  }

  function onFatal(err: unknown): void {
    cleanup();
    try {
      process.stderr.write(`dev ui: ${errorMessage(err)}\n`);
    } catch {
      // Nothing more we can safely do during shutdown.
    }
    process.exit(1);
  }

  readline.emitKeypressEvents(process.stdin);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGWINCH", onResize);
  process.once("uncaughtException", onFatal);
  process.once("unhandledRejection", onFatal);
  process.once("exit", cleanup);

  enterTui();
  attachInput();
  await refresh();
  startTimer();

  await new Promise<void>((resolve) => {
    finishUi = resolve;
  });
}
