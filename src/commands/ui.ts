import { spawn, type ChildProcess } from "node:child_process";
import * as readline from "node:readline";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRootFrom } from "../lib/git.ts";
import { fail } from "../lib/ui.ts";
import { actionArgs, askArgs, fixArgs, previewArgs, reviewArgs } from "../lib/dashboard/commands.ts";
import { loadDashboardEntries } from "../lib/dashboard/data.ts";
import {
  fixPickerFromFindings,
  ignoredFixPickerIndexes,
  moveFixPickerCursor,
  selectedBlockingFixPickerCount,
  toggleAllFixPickerItems,
  toggleFixPickerItem,
  type FixPickerState,
} from "../lib/dashboard/fix-picker.ts";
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
  isTaskInteractive,
  type DashboardEntry,
} from "../lib/dashboard/model.ts";
import { hasRunningTask, SPINNER_INTERVAL_MS } from "../lib/dashboard/spinner.ts";
import {
  dashboardLayout,
  fixPickerBody,
  fixPickerViewportOffset,
  previewBodyLines,
  renderDashboard,
} from "../lib/dashboard/render.ts";
import {
  walkthroughProgressLines,
  walkthroughRunPresentation,
} from "../lib/dashboard/walkthrough.ts";
import { diffIndexForLine } from "../lib/walkthrough/render.ts";
import { latestReviewFindings } from "../lib/review/findings.ts";
import {
  clampViewport,
  ensureSelectionVisible,
  moveSelection,
  previewBodyHeight,
  previewBodyRows,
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
/** A walkthrough model pass can take a minute or more. */
const WALKTHROUGH_TIMEOUT_MS = 5 * 60_000;
const REFRESH_MS = 2_000;
const MAX_CAPTURE_CHARS = 500_000;
/** The spinner shares a single lightweight timer while any task is running. */
const SPINNER_MS = SPINNER_INTERVAL_MS;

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
  // `w` generation runs inside the dashboard; this flag drives its progress
  // state. `previewHold` keeps a result or error visible while the 2s task
  // refresh continues in the background.
  let generatingWalkthrough = false;
  let generationChild: ChildProcess | null = null;
  let previewHold = false;
  // Walkthrough diff context: collapsed summaries by default. Global `d`
  // toggles everything; `d<N>` toggles one numbered diff. expanded/collapsed
  // are overrides on top of the global mode.
  let diffMode: "summary" | "full" = "summary";
  const expandedDiffs = new Set<number>();
  const collapsedDiffs = new Set<number>();
  let diffPrefix: string | null = null;
  let diffPrefixTimer: ReturnType<typeof setTimeout> | undefined;
  let mouseBuffer = "";
  // Suppresses the individual keypresses readline produces from a mouse
  // report (its release byte is literally "m" — the merge binding).
  const mouseFilter = new MouseKeypressFilter();
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let spinnerTimer: ReturnType<typeof setInterval> | undefined;
  let spinnerTick = 0;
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
    helpOpen: false,
  };
  // `f` checklist: blocking findings with independent toggles.
  let fixPicker: FixPickerState | null = null;
  let fixPickerEntryKey: string | null = null;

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
    // Borders + tab bar + divider + CTA banner are fixed chrome; only the
    // remaining rows scroll (kept in sync with renderPreviewPane).
    return previewBodyRows(dimensions().rows);
  }

  function closeFixPicker(): void {
    fixPicker = null;
    fixPickerEntryKey = null;
    view.previewOffset = 0;
  }

  /** Open the `f` checklist; no blocking findings still means no dispatch. */
  function openFixPicker(entry: DashboardEntry): void {
    const doc = latestReviewFindings(entry.task);
    const picker = doc ? fixPickerFromFindings(doc) : null;
    if (!picker) {
      showNotice("No blocking review findings — nothing to fix.");
      return;
    }
    fixPicker = picker;
    fixPickerEntryKey = entryKey(entry);
    view.previewOffset = 0;
    ensureFixPickerCursorVisible(picker);
    draw();
  }

  /** Scroll the checklist without moving its cursor (J/K and mouse wheel). */
  function scrollFixPicker(delta: number): void {
    if (!fixPicker) return;
    const body = fixPickerBody(fixPicker, dashboardLayout(dimensions()).right);
    view.previewOffset = scrollViewport(
      view.previewOffset,
      delta,
      body.lines.length,
      previewHeight(),
    );
    draw();
  }

  /** Move the viewport only when the cursor's finding would leave it. */
  function ensureFixPickerCursorVisible(picker: FixPickerState): void {
    const body = fixPickerBody(picker, dashboardLayout(dimensions()).right);
    view.previewOffset = fixPickerViewportOffset(body, view.previewOffset, previewHeight());
  }

  /** Preview body after tab-specific wrapping, for scrolling and clicks. */
  function currentPreviewBody(): string[] {
    const selected = entries[view.selectedIndex];
    return previewBodyLines(
      {
        tab: view.tab,
        lines: previewLines,
        error: previewError,
        loading: previewLoading,
      },
      selected?.task.id ?? null,
      dashboardLayout(dimensions()).right,
    );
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
        fixPicker,
        spinnerTick,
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
    // A suspended dashboard does not need animation ticks; syncSpinner()
    // restarts them when the alternate screen is restored.
    stopSpinner();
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
    clearDiffPrefixTimer();
    if (generationChild !== null) {
      try {
        generationChild.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      generationChild = null;
    }
    if (refreshTimer !== undefined) {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
    }
    if (spinnerTimer !== undefined) {
      clearInterval(spinnerTimer);
      spinnerTimer = undefined;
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

  /**
   * The spinner interval exists only while at least one card is running. It
   * calls draw() alone — never refresh() or a preview capture.
   */
  function syncSpinner(): void {
    if (hasRunningTask(entries) && !closed) {
      if (spinnerTimer === undefined) {
        spinnerTimer = setInterval(() => {
          spinnerTick++;
          draw();
        }, SPINNER_MS);
        spinnerTimer.unref?.();
      }
    } else if (spinnerTimer !== undefined) {
      clearInterval(spinnerTimer);
      spinnerTimer = undefined;
      spinnerTick = 0;
    }
  }

  function stopSpinner(): void {
    if (spinnerTimer !== undefined) {
      clearInterval(spinnerTimer);
      spinnerTimer = undefined;
    }
    spinnerTick = 0;
  }

  function attachInput(): void {
    process.stdin.on("keypress", onKeypress);
    process.stdin.on("data", onMouseData);
  }

  function detachInput(): void {
    process.stdin.off("keypress", onKeypress);
    process.stdin.off("data", onMouseData);
  }

  interface CapturedRun {
    stdout: string;
    stderr: string;
    error: string | null;
  }

  /**
   * Spawn a `dev` subcommand with piped output. `trackGeneration` exposes the
   * child to cleanup so quitting the dashboard does not leave a model pass
   * running in the background.
   */
  function runCaptured(
    entry: DashboardEntry,
    args: string[],
    timeoutMs: number,
    trackGeneration = false,
  ): Promise<CapturedRun> {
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
        resolve({ stdout: "", stderr: "", error: errorMessage(err) });
        return;
      }
      if (trackGeneration) generationChild = child;

      const finish = (error: string | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (trackGeneration && generationChild === child) generationChild = null;
        resolve({ stdout, stderr, error });
      };

      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish(`timed out after ${Math.round(timeoutMs / 1000)}s`);
      }, timeoutMs);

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

  async function capturePreview(entry: DashboardEntry, tab: PreviewTab): Promise<CaptureResult> {
    const args = previewArgs(
      tab,
      entry.task.id,
      dashboardLayout(dimensions()).right,
      diffMode,
      sortedDiffSet(expandedDiffs),
      sortedDiffSet(collapsedDiffs),
    );
    const run = await runCaptured(entry, args, PREVIEW_TIMEOUT_MS);
    // When the command failed, stderr is the error (rendered once by the
    // preview); do not also inject the same text as body lines.
    const text = (run.error === null ? [run.stdout, run.stderr] : [run.stdout])
      .filter((part) => part.trim() !== "")
      .join("\n")
      .replace(/\s+$/, "");
    const lines = text === "" ? [] : text.split("\n").map((line) => line.replace(/\r$/, ""));
    return { lines, error: run.error };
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
    view.previewOffset = clampViewport(view.previewOffset, currentPreviewBody().length, previewHeight());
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
      syncSpinner();

      let index = selectedKey === null ? -1 : entries.findIndex((entry) => entryKey(entry) === selectedKey);
      if (index < 0) index = entries.length === 0 ? 0 : Math.min(view.selectedIndex, entries.length - 1);
      view.selectedIndex = index;
      const pickerEntry = entries[view.selectedIndex];
      if (
        fixPicker !== null &&
        (pickerEntry === undefined || entryKey(pickerEntry) !== fixPickerEntryKey)
      ) {
        closeFixPicker();
      }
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
      if (previewHold && key === previewKey) return;
      previewHold = false;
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
    previewHold = false;
    if (diffPrefix !== null) cancelDiffPrefix();
    expandedDiffs.clear();
    collapsedDiffs.clear();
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
   * non-destructive: it can select, never attach/merge/clean.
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
    view.previewOffset = scrollViewport(
      view.previewOffset,
      delta,
      currentPreviewBody().length,
      previewHeight(),
    );
    draw();
  }

  function setTab(tab: PreviewTab): void {
    if (tab === view.tab) return;
    if (diffPrefix !== null) cancelDiffPrefix();
    previewHold = false;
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

  /**
   * Dispatch an existing `dev` command, temporarily leaving the alternate
   * screen (the established behavior for commands that may own the TTY).
   * `tabAfter` switches the preview before the post-command refresh so
   * review actions land on the fresh `3 Review` tab.
   */
  async function runDispatched(
    label: string,
    args: string[],
    tabAfter?: PreviewTab,
  ): Promise<void> {
    if (suspended || closed) return;
    const entry = entries[view.selectedIndex];
    if (!entry) return;

    previewHold = false;
    runningChild = true;
    stopTimer();
    detachInput();
    suspended = true;
    leaveTui();

    let result: { error?: string } = {};
    try {
      result = await runInherited(entry, args);
    } finally {
      runningChild = false;
      suspended = false;
      enterTui();
      attachInput();
      startTimer();
      syncSpinner();
      if (tabAfter !== undefined) {
        view.tab = tabAfter;
        view.previewOffset = 0;
        previewKey = null;
        previewLines = [];
        previewError = null;
      }
      draw();
    }

    await refresh();
    if (result.error) {
      previewError = `dev ${label}: ${result.error}`;
      previewHold = true;
      draw();
    }
  }

  async function runCommand(command: DashboardCommand): Promise<void> {
    const entry = entries[view.selectedIndex];
    if (!entry) return;
    await runDispatched(command, actionArgs(command, entry.task.id));
  }

  /** `v`: force a review and show the Review preview tab. */
  async function runReview(): Promise<void> {
    const entry = entries[view.selectedIndex];
    if (!entry) return;
    await runDispatched("review", reviewArgs(entry.task.id), "review");
  }

  /** Enter in the checklist: dispatch the selected blocking findings. */
  async function commitFixPicker(): Promise<void> {
    if (!fixPicker) return;
    const entry = entries[view.selectedIndex];
    if (!entry || entryKey(entry) !== fixPickerEntryKey) {
      closeFixPicker();
      draw();
      return;
    }
    if (selectedBlockingFixPickerCount(fixPicker) === 0) {
      fixPicker = { ...fixPicker, notice: "Select at least one blocking finding to fix." };
      draw();
      return;
    }
    const interactive = isTaskInteractive(entry.task);
    const ignore = ignoredFixPickerIndexes(fixPicker);
    const args = fixArgs(entry.task.id, interactive, ignore);
    closeFixPicker();
    draw();
    await runDispatched(interactive ? "restart" : "retry", args);
  }

  /** Non-error status message (e.g. `f` with no blocking findings). */
  function showNotice(message: string): void {
    if (suspended || closed) return;
    const entry = entries[view.selectedIndex];
    if (entry) previewKey = entryKey(entry);
    previewHold = true;
    previewError = message;
    draw();
  }

  /**
   * `w`: generate the walkthrough inside the dashboard. The preview shows an
   * immediate progress state, stays scrollable, and keeps model errors or
   * fallback warnings on screen instead of flashing them for one refresh.
   */
  async function runWalkthrough(): Promise<void> {
    if (suspended || closed || generatingWalkthrough) return;
    const entry = entries[view.selectedIndex];
    if (!entry) return;

    generatingWalkthrough = true;
    expandedDiffs.clear();
    collapsedDiffs.clear();
    previewHold = true;
    previewToken++;
    view.tab = "walkthrough";
    view.previewOffset = 0;
    previewKey = entryKey(entry);
    previewLoading = true;
    previewError = null;
    previewLines = walkthroughProgressLines(entry.task.id);
    draw();

    let run: CapturedRun;
    try {
      run = await runCaptured(
        entry,
        [...actionArgs("walkthrough", entry.task.id), "--json"],
        WALKTHROUGH_TIMEOUT_MS,
        true,
      );
    } finally {
      generatingWalkthrough = false;
    }
    if (closed) return;

    const selected = entries[view.selectedIndex];
    const stillVisible =
      selected !== undefined &&
      entryKey(selected) === entryKey(entry) &&
      view.tab === "walkthrough";
    if (!stillVisible) {
      draw();
      return;
    }

    const presentation = walkthroughRunPresentation(
      run,
      dashboardLayout(dimensions()).right,
      diffMode,
      sortedDiffSet(expandedDiffs),
      sortedDiffSet(collapsedDiffs),
    );
    previewLoading = false;
    view.previewOffset = 0;
    previewLines = presentation.lines;
    previewError = presentation.error;
    previewHold = presentation.hold;
    view.lastRefreshed = new Date();
    draw();
  }

  async function promptLine(label: string): Promise<string | null> {
    process.stdin.resume();
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(label);
    } catch {
      return null;
    } finally {
      rl.close();
    }
  }

  /**
   * `?`: suspend the dashboard, collect a reviewer question in a plain
   * terminal prompt, run the cited Q&A pass with the terminal attached, and
   * pause on the answer before restoring the dashboard.
   */
  async function runAsk(): Promise<void> {
    if (suspended || closed) return;
    const entry = entries[view.selectedIndex];
    if (!entry) return;

    stopTimer();
    detachInput();
    suspended = true;
    leaveTui();

    let error: string | undefined;
    try {
      const question = (await promptLine(`Ask about ${entry.task.id}: `))?.trim() ?? "";
      if (question !== "") {
        runningChild = true;
        try {
          const result = await runInherited(entry, askArgs(entry.task.id, question));
          error = result.error;
        } finally {
          runningChild = false;
        }
        await promptLine("Press Enter to return to dev ui…");
      }
    } catch (err) {
      error = errorMessage(err);
    } finally {
      suspended = false;
      enterTui();
      attachInput();
      startTimer();
      syncSpinner();
      draw();
    }

    await refresh();
    if (error) {
      previewError = `walkthrough Q&A: ${error}`;
      draw();
    }
  }

  function sortedDiffSet(values: Set<number>): number[] {
    return [...values].sort((a, b) => a - b);
  }

  function refreshWalkthroughPreview(): void {
    // Keep the in-dashboard progress state while generation is running; the
    // completed result is rendered with the current diff state.
    if (generatingWalkthrough) return;
    previewHold = false;
    if (view.tab !== "walkthrough") {
      setTab("walkthrough");
      return;
    }
    view.previewOffset = 0;
    previewKey = null;
    previewLines = [];
    previewError = null;
    const entry = entries[view.selectedIndex];
    if (entry) void fetchPreview(entry, "walkthrough", true);
    else draw();
  }

  /** Global `d`: expand every diff or collapse every diff. */
  function toggleAllDiffs(): void {
    if (suspended || closed) return;
    diffMode = diffMode === "summary" ? "full" : "summary";
    expandedDiffs.clear();
    collapsedDiffs.clear();
    refreshWalkthroughPreview();
  }

  /** `d<N>`: flip one numbered diff against the global mode. */
  function toggleDiff(index: number): void {
    if (suspended || closed) return;
    if (!Number.isFinite(index) || index < 1) return;
    if (diffMode === "summary") {
      if (expandedDiffs.has(index)) expandedDiffs.delete(index);
      else expandedDiffs.add(index);
      collapsedDiffs.delete(index);
    } else {
      if (collapsedDiffs.has(index)) collapsedDiffs.delete(index);
      else collapsedDiffs.add(index);
      expandedDiffs.delete(index);
    }
    refreshWalkthroughPreview();
  }

  function clearDiffPrefixTimer(): void {
    if (diffPrefixTimer !== undefined) {
      clearTimeout(diffPrefixTimer);
      diffPrefixTimer = undefined;
    }
  }

  function cancelDiffPrefix(): void {
    clearDiffPrefixTimer();
    diffPrefix = null;
  }

  function scheduleDiffPrefixCommit(): void {
    clearDiffPrefixTimer();
    diffPrefixTimer = setTimeout(() => {
      diffPrefixTimer = undefined;
      commitDiffPrefix();
    }, 700);
    diffPrefixTimer.unref?.();
  }

  function beginDiffPrefix(): void {
    diffPrefix = "";
    scheduleDiffPrefixCommit();
  }

  function addDiffDigit(digit: number): void {
    diffPrefix = `${diffPrefix ?? ""}${digit}`;
    scheduleDiffPrefixCommit();
  }

  function commitDiffPrefix(): void {
    const raw = diffPrefix ?? "";
    cancelDiffPrefix();
    if (raw === "") toggleAllDiffs();
    else toggleDiff(Number.parseInt(raw, 10));
  }

  function clickPreview(x: number, y: number): boolean {
    const layout = dashboardLayout(dimensions());
    // Right pane content starts after the left border + task pane + divider.
    if (x < layout.left + 3 || x > layout.columns - 1) return false;
    // Content rows: tab bar (1), divider (2), CTA banner (3), body (4+).
    // Terminal row 1 is the top border, so the body starts at row 5.
    if (y < 5 || y > layout.contentRows + 1) return false;
    const bodyHeight = previewBodyHeight(layout.contentRows);
    const body = currentPreviewBody();
    const offset = clampViewport(view.previewOffset, body.length, bodyHeight);
    const line = body[offset + (y - 5)];
    if (line === undefined) return false;
    const index = diffIndexForLine(line);
    if (index === null) return false;
    toggleDiff(index);
    return true;
  }

  function applyAction(action: DashboardAction): void {
    switch (action.type) {
      case "quit":
        quit();
        break;
      case "refresh":
        previewHold = false;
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
        if (action.command === "walkthrough") void runWalkthrough();
        else void runCommand(action.command);
        break;
      case "review":
        void runReview();
        break;
      case "fix": {
        const entry = entries[view.selectedIndex];
        if (entry) openFixPicker(entry);
        break;
      }
      case "fix-move":
        if (fixPicker) {
          fixPicker = moveFixPickerCursor(fixPicker, action.delta);
          ensureFixPickerCursorVisible(fixPicker);
          draw();
        }
        break;
      case "fix-scroll":
        scrollFixPicker(action.delta);
        break;
      case "fix-toggle":
        if (fixPicker) {
          fixPicker = toggleFixPickerItem(fixPicker);
          draw();
        }
        break;
      case "fix-toggle-all":
        if (fixPicker) {
          fixPicker = toggleAllFixPickerItems(fixPicker);
          draw();
        }
        break;
      case "fix-commit":
        void commitFixPicker();
        break;
      case "fix-cancel":
        if (fixPicker) {
          closeFixPicker();
          draw();
        }
        break;
      case "notice":
        showNotice(action.message);
        break;
      case "ask":
        void runAsk();
        break;
      case "diff-prefix":
        beginDiffPrefix();
        break;
      case "diff-digit":
        addDiffDigit(action.digit);
        break;
      case "diff-commit":
        commitDiffPrefix();
        break;
      case "diff-cancel":
        cancelDiffPrefix();
        break;
      case "help-toggle":
        view.helpOpen = !view.helpOpen;
        draw();
        break;
      case "help-close":
        view.helpOpen = false;
        draw();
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
        taskAwaitingApproval: selected?.task.status === "awaiting_approval",
        helpOpen: view.helpOpen === true,
        taskInteractive: selected ? isTaskInteractive(selected.task) : false,
        taskHasBlockingFindings: (selected?.blockingFindings ?? 0) > 0,
        fixPicker: fixPicker !== null,
        diffPrefix: diffPrefix !== null,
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
    // The checklist keeps its own scroll position; clicks must not change
    // the hidden task selection.
    if (fixPicker !== null) {
      let delta = 0;
      for (const event of parsed.events) {
        if (event.type === "wheel-up") delta -= WHEEL_SCROLL_LINES;
        else if (event.type === "wheel-down") delta += WHEEL_SCROLL_LINES;
      }
      if (delta !== 0) scrollFixPicker(delta);
      return;
    }
    let changed = false;
    for (const event of parsed.events) {
      if (event.type === "click") {
        if (!clickTask(event.x, event.y)) clickPreview(event.x, event.y);
        continue;
      }
      view.previewOffset = scrollViewport(
        view.previewOffset,
        event.type === "wheel-up" ? -WHEEL_SCROLL_LINES : WHEEL_SCROLL_LINES,
        currentPreviewBody().length,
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
    if (fixPicker) ensureFixPickerCursorVisible(fixPicker);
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
