import { spawn, type ChildProcess } from "node:child_process";
import * as readline from "node:readline";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../lib/config.ts";
import { loadPolicy } from "../lib/policy.ts";
import { repoRootFrom } from "../lib/git.ts";
import { fail } from "../lib/ui.ts";
import {
  actionArgs,
  askArgs,
  challengeFixArgs,
  fixArgs,
  previewArgs,
  reviewArgs,
} from "../lib/dashboard/commands.ts";
import {
  appendActivityLine,
  appendActivityOutput,
  finishActivity,
  startActivity,
  type CommandActivity,
} from "../lib/dashboard/activity.ts";
import { loadDashboardEntries } from "../lib/dashboard/data.ts";
import {
  appendFilterText,
  backspaceFilterText,
  beginFilter,
  clearFilter,
  commitFilter,
  filterEntries,
  isFilterActive,
  type FilterState,
} from "../lib/dashboard/filter.ts";
import {
  buildLauncherCommands,
  findCreatedEntryKey,
  launcherProfiles,
  type LauncherAnswers,
  type LauncherProfileOption,
} from "../lib/dashboard/launcher.ts";
import {
  launcherFormKey,
  startLauncher,
  type LauncherFormState,
} from "../lib/dashboard/launcher-form.ts";
import type { ModalContent } from "../lib/dashboard/modal.ts";
import {
  startTextPrompt,
  textPromptContent,
  textPromptKey,
  type TextPromptState,
} from "../lib/dashboard/text-prompt.ts";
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
  isChallengeFixable,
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
    fail("fader ui requires an interactive terminal (stdin and stdout must be TTYs)");
  }

  // Global by default (all projects, matching fader list). Only an explicit
  // --repo scopes the dashboard to the current project.
  const repoRoot = opts.scopeToRepo ? await repoRootFrom(process.cwd()) : null;
  if (opts.scopeToRepo && repoRoot === null) {
    fail("fader ui --repo: not inside a git repository");
  }

  // `entries` is the filtered view; `allEntries` is the unfiltered load used
  // by the live `/` filter and by the launcher's new-task detection.
  let allEntries: DashboardEntry[] = [];
  let entries: DashboardEntry[] = [];
  let loadErrors: string[] = [];
  let filter: FilterState = { query: "", editing: false };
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
  // A preferred selection queued behind an in-flight refresh (launcher).
  let pendingSelectionKey: string | null = null;
  let spinnerTimer: ReturnType<typeof setInterval> | undefined;
  let spinnerTick = 0;
  let refreshing = false;
  let pendingRefresh = false;
  let runningChild = false;
  let currentChild: ChildProcess | null = null;
  let suspended = false;
  // In-dashboard `n` wizard and command-activity modal. No alternate-screen
  // handoff: both render inside the dashboard.
  let launcher: LauncherFormState | null = null;
  let activity: CommandActivity | null = null;
  let activityChild: ChildProcess | null = null;
  let activityToken = 0;
  let activityCancel: (() => void) | null = null;
  let activityDrawTimer: ReturnType<typeof setTimeout> | undefined;
  // Small in-dashboard modals: destructive confirmations and one-line input.
  let confirmAction: {
    title: string;
    message: string[];
    label: string;
    args: string[];
    cwd: string;
  } | null = null;
  let textPrompt: {
    kind: "ask" | "answer";
    slug: string;
    cwd: string;
    state: TextPromptState;
  } | null = null;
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

  function currentModal(): ModalContent | null {
    if (confirmAction !== null) {
      return {
        title: confirmAction.title,
        body: confirmAction.message,
        hint: "Enter confirm · Esc cancel",
        badge: "CONFIRM",
        tone: "amber",
      };
    }
    if (textPrompt !== null) {
      return textPromptContent(
        textPrompt.state,
        Math.max(24, dimensions().columns - 12),
      );
    }
    return null;
  }

  function draw(): void {
    if (suspended || closed) return;
    const lines = renderDashboard(
      {
        entries,
        totalEntries: allEntries.length,
        filter: filter.query,
        launcher,
        activity,
        modal: currentModal(),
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
    if (activityDrawTimer !== undefined) {
      clearTimeout(activityDrawTimer);
      activityDrawTimer = undefined;
    }
    if (activityChild !== null) {
      try {
        activityChild.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      activityChild = null;
    }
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
   * Spawn a `fader` subcommand with piped output. `trackGeneration` exposes the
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

  /**
   * Reload tasks, re-apply the live filter, and fetch the selected preview.
   * `preferredKey` is used after the launcher creates a task so the new card
   * is selected even when the previous selection was elsewhere.
   */
  async function refresh(preferredKey?: string | null): Promise<void> {
    if (suspended || closed) return;
    if (refreshing) {
      pendingRefresh = true;
      if (preferredKey !== undefined && preferredKey !== null) {
        pendingSelectionKey = preferredKey;
      }
      return;
    }
    refreshing = true;
    const requestedKey = preferredKey ?? pendingSelectionKey;
    pendingSelectionKey = null;
    try {
      const selectedKey =
        requestedKey ??
        (entries[view.selectedIndex] ? entryKey(entries[view.selectedIndex]!) : previewKey);
      let result: ReturnType<typeof loadDashboardEntries>;
      try {
        result = loadDashboardEntries({ repoRoot });
      } catch (err) {
        result = { entries: [], errors: [errorMessage(err)] };
      }

      allEntries = result.entries;
      entries = filterEntries(allEntries, filter.query);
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

  /** Wait for an in-flight (possibly queued) refresh to settle. */
  async function waitForRefreshIdle(): Promise<void> {
    while (refreshing && !closed) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /**
   * Apply a `/` filter state to the already-loaded entries. Selection is
   * preserved by task key when possible; when the selected task no longer
   * matches, the nearest visible card becomes selected and the preview is
   * reloaded. Pure filtering lives in lib/dashboard/filter.ts.
   */
  function applyFilterState(next: FilterState): void {
    const previousKey = entries[view.selectedIndex]
      ? entryKey(entries[view.selectedIndex]!)
      : null;
    filter = next;
    previewHold = false;
    entries = filterEntries(allEntries, filter.query);
    let index =
      previousKey === null
        ? -1
        : entries.findIndex((entry) => entryKey(entry) === previousKey);
    if (index < 0) {
      index = entries.length === 0 ? 0 : Math.min(view.selectedIndex, entries.length - 1);
    }
    view.selectedIndex = index;
    view.listOffset = ensureSelectionVisible(0, index, listCardHeight(), entries.length);
    const nextEntry = entries[index];
    const nextKey = nextEntry ? entryKey(nextEntry) : null;
    if (nextKey !== previousKey) {
      previewToken++;
      previewKey = null;
      previewLines = [];
      previewError = null;
      previewLoading = false;
      view.previewOffset = 0;
      draw();
      if (nextEntry) void fetchPreview(nextEntry, view.tab, true);
      return;
    }
    draw();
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

  function runInheritedAt(cwd: string, args: string[]): Promise<{ error?: string }> {
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, [CLI_PATH, ...args], {
          cwd,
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

  function runInherited(entry: DashboardEntry, args: string[]): Promise<{ error?: string }> {
    return runInheritedAt(entry.repoRoot || process.cwd(), args);
  }

  /**
   * Dispatch an existing `fader` command, temporarily leaving the alternate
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
      previewError = `fader ${label}: ${result.error}`;
      previewHold = true;
      draw();
    }
  }

  async function runCommand(command: DashboardCommand): Promise<void> {
    const entry = entries[view.selectedIndex];
    if (!entry) return;
    const cwd = entry.repoRoot || process.cwd();
    const args = actionArgs(command, entry.task.id);

    if (command === "answer") {
      const request = entry.task.needsInput;
      const detail = [
        ...(request?.question ? [request.question] : []),
        ...(request?.options ?? []).map((option, index) => `  ${index + 1}) ${option}`),
      ];
      openTextPrompt(
        "answer",
        entry.task.id,
        cwd,
        `Answer ${entry.task.id}`,
        "Response",
        detail,
      );
      return;
    }
    if (command === "merge" && loadPolicy().forbidYes === true) {
      // An explicit policy opt-out of --yes must keep the terminal
      // confirmation path; there is no non-interactive UI equivalent.
      await runDispatched(command, args);
      return;
    }
    if (command === "merge" || command === "clean") {
      openConfirm(
        command === "merge" ? "Merge task" : "Clean task",
        command === "merge"
          ? [
              `Merge ${entry.task.id} into its base branch?`,
              "Nothing is pushed to a remote.",
            ]
          : [
              `Remove ${entry.task.id}, its worktree and branch?`,
              "This cannot be undone.",
            ],
        command,
        [...args, "--yes"],
        cwd,
      );
      return;
    }

    // Non-interactive commands stay inside the dashboard: their output is
    // streamed into the activity modal. attach and plan --edit still hand the
    // terminal over because they own the session or open $EDITOR.
    const captured: ReadonlySet<DashboardCommand> = new Set([
      "challenge",
      "sync-pr",
      "start",
      "stop",
      "retry",
      "approve",
    ]);
    if (captured.has(command)) {
      await dispatchCapturedAction(command, args, cwd);
      return;
    }
    await runDispatched(command, args);
  }

  /** `f` when the latest challenge was broken/weak_tests and nothing blocks. */
  async function runChallengeFix(): Promise<void> {
    const entry = entries[view.selectedIndex];
    if (!entry) return;
    await dispatchCapturedAction(
      "retry --from-challenge",
      challengeFixArgs(entry.task.id),
      entry.repoRoot || process.cwd(),
    );
  }

  /** `v`: force a review and show the Review preview tab. */
  async function runReview(): Promise<void> {
    const entry = entries[view.selectedIndex];
    if (!entry) return;
    await dispatchCapturedAction(
      "review --restart",
      reviewArgs(entry.task.id),
      entry.repoRoot || process.cwd(),
      "review",
    );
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
    await dispatchCapturedAction(
      `${interactive ? "restart" : "retry"} --from-review`,
      args,
      entry.repoRoot || process.cwd(),
    );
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



  function launcherProfileOptions(): LauncherProfileOption[] {
    try {
      return launcherProfiles(loadConfig());
    } catch {
      // A malformed config is reported by fader init/doctor; the launcher still
      // works without profile presets.
      return [];
    }
  }

  function openLauncher(): void {
    if (suspended || closed || activity !== null) return;
    view.helpOpen = false;
    closeFixPicker();
    launcher = startLauncher(launcherProfileOptions());
    draw();
  }

  function handleLauncherKey(key: DashboardKey): void {
    if (launcher === null) return;
    const update = launcherFormKey(launcher, key);
    if (update.cancel === true) {
      launcher = null;
      draw();
      return;
    }
    launcher = update.state;
    if (update.submit !== undefined) {
      const answers = update.submit;
      launcher = null;
      draw();
      void dispatchLauncher(answers);
      return;
    }
    draw();
  }

  function scheduleActivityDraw(): void {
    if (activityDrawTimer !== undefined) return;
    activityDrawTimer = setTimeout(() => {
      activityDrawTimer = undefined;
      draw();
    }, 50);
    activityDrawTimer.unref?.();
  }



  interface StreamResult {
    error?: string;
    cancelled?: boolean;
  }

  /** Run one CLI child with piped output streamed into the activity modal. */
  function runStreamingCommand(
    cwd: string,
    args: string[],
    token: number,
  ): Promise<StreamResult> {
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, [CLI_PATH, ...args], {
          cwd,
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        resolve({ error: errorMessage(err) });
        return;
      }
      activityChild = child;
      let settled = false;
      let cancelled = false;
      let forceKill: ReturnType<typeof setTimeout> | undefined;
      // CLI commands have their own deadlines; this is only a backstop for a
      // hung child. Challenge runs can legitimately take a long time.
      const timer = setTimeout(() => {
        cancel();
      }, 2 * 60 * 60_000);
      timer.unref?.();

      const cancel = (): void => {
        if (settled || cancelled) return;
        cancelled = true;
        child.kill("SIGTERM");
        forceKill = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
        }, 2_000);
        forceKill.unref?.();
      };
      activityCancel = cancel;
      const finish = (result: StreamResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceKill !== undefined) clearTimeout(forceKill);
        if (activityChild === child) activityChild = null;
        if (activityCancel === cancel) activityCancel = null;
        resolve(result);
      };
      const append = (chunk: Buffer): void => {
        if (token !== activityToken || activity === null) return;
        activity = appendActivityOutput(activity, chunk.toString("utf8"));
        scheduleActivityDraw();
      };
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      child.on("error", (err) => finish({ error: errorMessage(err) }));
      child.on("close", (code, signal) => {
        if (cancelled) {
          finish({ cancelled: true });
          return;
        }
        finish(
          code === 0
            ? {}
            : {
                error:
                  signal !== null
                    ? `terminated by ${signal}`
                    : `exit ${code ?? "?"}`,
              },
        );
      });
    });
  }

  /**
   * Dispatch one or more existing `fader` commands inside the dashboard.
   * Output streams into a modal; the alternate screen is never left.
   */
  async function runCapturedCommands(
    title: string,
    commands: ReadonlyArray<{ args: string[] }>,
    cwd: string,
  ): Promise<"done" | "failed" | "cancelled" | "busy"> {
    if (activity !== null) return "busy";
    stopTimer();
    stopSpinner();
    const token = ++activityToken;
    activity = startActivity(title);
    draw();
    try {
      for (const command of commands) {
        if (token !== activityToken || activity === null) return "cancelled";
        activity = appendActivityLine(activity, `$ fader ${command.args.join(" ")}`);
        draw();
        const result = await runStreamingCommand(cwd, command.args, token);
        if (token !== activityToken || activity === null) return "cancelled";
        if (result.cancelled === true || activity.status === "cancelled") {
          activity = finishActivity(activity, "cancelled");
          draw();
          return "cancelled";
        }
        if (result.error !== undefined) {
          activity = finishActivity(activity, "failed", result.error);
          draw();
          return "failed";
        }
      }
      activity = finishActivity(activity, "done");
      draw();
      return "done";
    } finally {
      activityCancel = null;
      activityChild = null;
      if (!closed) {
        startTimer();
        syncSpinner();
      }
    }
  }

  function handleActivityKey(key: DashboardKey): void {
    if (activity === null) return;
    const sequence = key.sequence ?? "";
    const name = key.name ?? "";
    const cancelKey =
      sequence === "\u0003" ||
      (key.ctrl === true && name === "c") ||
      sequence === "\u001b" ||
      name === "escape";
    if (activity.status === "running") {
      if (cancelKey) {
        activity = { ...activity, status: "cancelled" };
        draw();
        activityCancel?.();
      }
      return;
    }
    if (
      cancelKey ||
      sequence === "\r" ||
      sequence === "\n" ||
      name === "return" ||
      name === "enter"
    ) {
      activity = null;
      draw();
    }
  }

  function openConfirm(
    title: string,
    message: string[],
    label: string,
    args: string[],
    cwd: string,
  ): void {
    if (suspended || closed || activity !== null || launcher !== null) return;
    confirmAction = { title, message, label, args, cwd };
    draw();
  }

  function handleConfirmKey(key: DashboardKey): void {
    if (confirmAction === null) return;
    const sequence = key.sequence ?? "";
    const name = key.name ?? "";
    if (sequence === "\u0003" || (key.ctrl === true && name === "c")) {
      confirmAction = null;
      draw();
      return;
    }
    if (sequence === "\u001b" || name === "escape") {
      confirmAction = null;
      draw();
      return;
    }
    if (
      sequence === "\r" ||
      sequence === "\n" ||
      name === "return" ||
      name === "enter"
    ) {
      const pending = confirmAction;
      confirmAction = null;
      draw();
      void dispatchCapturedAction(pending.label, pending.args, pending.cwd);
    }
  }

  function openTextPrompt(
    kind: "ask" | "answer",
    slug: string,
    cwd: string,
    title: string,
    label: string,
    detail: string[] = [],
  ): void {
    if (suspended || closed || activity !== null || launcher !== null) return;
    textPrompt = {
      kind,
      slug,
      cwd,
      state: startTextPrompt(title, label, detail),
    };
    draw();
  }

  function handleTextPromptKey(key: DashboardKey): void {
    if (textPrompt === null) return;
    const update = textPromptKey(textPrompt.state, key);
    if (update.cancel === true) {
      textPrompt = null;
      draw();
      return;
    }
    textPrompt = { ...textPrompt, state: update.state };
    if (update.submit !== undefined) {
      const pending = textPrompt;
      textPrompt = null;
      draw();
      if (pending.kind === "ask") {
        void dispatchCapturedAction(
          "walkthrough --ask",
          askArgs(pending.slug, update.submit),
          pending.cwd,
        );
      } else {
        void dispatchCapturedAction(
          "answer",
          ["answer", pending.slug, update.submit],
          pending.cwd,
        );
      }
      return;
    }
    draw();
  }

  async function dispatchCapturedAction(
    label: string,
    args: string[],
    cwd: string,
    tabAfter?: PreviewTab,
  ): Promise<void> {
    const status = await runCapturedCommands(`fader ${label}`, [{ args }], cwd);
    if (status === "busy" || status === "cancelled") return;
    if (tabAfter !== undefined) {
      view.tab = tabAfter;
      view.previewOffset = 0;
      previewKey = null;
      previewLines = [];
      previewError = null;
    }
    await refresh();
  }

  async function dispatchLauncher(answers: LauncherAnswers): Promise<void> {
    const commands = buildLauncherCommands(answers);
    if (commands.length === 0) {
      activity = startActivity("fader launch");
      activity = appendActivityLine(activity, "Nothing to launch — check the task slug.");
      activity = finishActivity(activity, "failed");
      draw();
      return;
    }
    const beforeKeys = new Set(allEntries.map((entry) => entryKey(entry)));
    const title = answers.mode === "interactive" ? "fader new + fader start" : "fader spawn";
    const status = await runCapturedCommands(
      title,
      commands.map((args) => ({ args })),
      repoRoot ?? process.cwd(),
    );
    if (status === "busy") return;
    // Even a cancelled spawn may have created the task before Esc was pressed.
    if (isFilterActive(filter.query)) filter = clearFilter();
    await refresh();
    await waitForRefreshIdle();
    const createdKey = findCreatedEntryKey(
      beforeKeys,
      allEntries.map((entry) => ({ key: entryKey(entry), slug: entry.task.id })),
      answers.slug ?? null,
    );
    if (createdKey !== null) {
      await refresh(createdKey);
      await waitForRefreshIdle();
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
      case "challenge-fix":
        void runChallengeFix();
        break;
      case "launcher":
        openLauncher();
        break;
      case "filter-start":
        applyFilterState(beginFilter(filter.query));
        break;
      case "filter-input":
        applyFilterState({
          ...filter,
          query: appendFilterText(filter.query, action.text),
        });
        break;
      case "filter-backspace":
        applyFilterState({ ...filter, query: backspaceFilterText(filter.query) });
        break;
      case "filter-commit":
        applyFilterState(commitFilter(filter));
        break;
      case "filter-clear":
        applyFilterState(clearFilter());
        break;
      case "notice":
        showNotice(action.message);
        break;
      case "ask": {
        const entry = entries[view.selectedIndex];
        if (entry) {
          openTextPrompt(
            "ask",
            entry.task.id,
            entry.repoRoot || process.cwd(),
            `Ask about ${entry.task.id}`,
            "Question",
          );
        }
        break;
      }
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
    if (launcher !== null) {
      handleLauncherKey(key);
      return;
    }
    if (activity !== null) {
      handleActivityKey(key);
      return;
    }
    if (confirmAction !== null) {
      handleConfirmKey(key);
      return;
    }
    if (textPrompt !== null) {
      handleTextPromptKey(key);
      return;
    }

    const selected = entries[view.selectedIndex];
    applyAction(
      keyToAction(key, view.tab, {
        taskActive: selected ? isTaskActive(selected.task) : false,
        taskNeedsInput: selected ? isTaskAwaitingInput(selected.task) : false,
        taskAwaitingApproval: selected?.task.status === "awaiting_approval",
        helpOpen: view.helpOpen === true,
        taskInteractive: selected ? isTaskInteractive(selected.task) : false,
        taskHasBlockingFindings: (selected?.blockingFindings ?? 0) > 0,
        taskChallengeFixable: selected ? isChallengeFixable(selected.task.challenge) : false,
        fixPicker: fixPicker !== null,
        diffPrefix: diffPrefix !== null,
        filterEditing: filter.editing,
        filterActive: isFilterActive(filter.query),
      }),
    );
  }

  function onMouseData(chunk: Buffer | string): void {
    if (
      suspended ||
      closed ||
      launcher !== null ||
      activity !== null ||
      confirmAction !== null ||
      textPrompt !== null
    ) {
      return;
    }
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
    if (signal === "SIGINT" && launcher !== null) {
      launcher = null;
      draw();
      return;
    }
    if (signal === "SIGINT" && activity?.status === "running") {
      activityCancel?.();
      return;
    }
    if (signal === "SIGINT" && (confirmAction !== null || textPrompt !== null)) {
      confirmAction = null;
      textPrompt = null;
      draw();
      return;
    }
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
      process.stderr.write(`fader ui: ${errorMessage(err)}\n`);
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
