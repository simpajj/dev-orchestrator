import { bold, dim, fitAnsi, padAnsi, truncateAnsi, underline, visibleLength } from "./ansi.ts";
import { formatTaskCard, isTaskActive, isTaskAwaitingInput, type DashboardEntry } from "./model.ts";
import {
  PREVIEW_TABS,
  clampViewport,
  ensureSelectionVisible,
  tabLabel,
  taskCardViewportHeight,
  viewportSlice,
  type PreviewTab,
} from "./view.ts";

export interface DashboardPreview {
  tab: PreviewTab;
  lines: string[];
  error?: string | null;
  loading?: boolean;
}

export interface DashboardSnapshot {
  entries: DashboardEntry[];
  error?: string | null;
  preview: DashboardPreview;
}

export interface DashboardViewState {
  selectedIndex: number;
  listOffset: number;
  previewOffset: number;
  tab: PreviewTab;
  lastRefreshed: Date | string | null;
}

export interface DashboardDimensions {
  columns: number;
  rows: number;
}

export const FOOTER_LEGEND =
  "j/k select  J/K scroll  1/2/3 tab  a attach  m merge  s start/stop  r retry  c clean  R refresh  q quit";

interface FooterBinding {
  key: string;
  label?: string;
}

function answerBinding(show: boolean): FooterBinding[] {
  return show ? [{ key: "A", label: "answer" }] : [];
}

function fullFooter(action: string, showAnswer: boolean): FooterBinding[] {
  return [
    { key: "j/k", label: "select" },
    { key: "J/K", label: "scroll" },
    { key: "1/2/3", label: "tab" },
    { key: "a", label: "attach" },
    { key: "m", label: "merge" },
    { key: "s", label: action },
    { key: "r", label: "retry" },
    { key: "c", label: "clean" },
    ...answerBinding(showAnswer),
    { key: "R", label: "refresh" },
    { key: "q", label: "quit" },
  ];
}

function compactFooter(action: string, showAnswer: boolean): FooterBinding[] {
  return [
    { key: "j/k", label: "select" },
    { key: "J/K", label: "scroll" },
    { key: "1/2/3", label: "tab" },
    { key: "a m s", label: action },
    { key: showAnswer ? "r c A" : "r c", label: "actions" },
    { key: "R", label: "refresh" },
    { key: "q", label: "quit" },
  ];
}

function minimalFooter(action: string, showAnswer: boolean): FooterBinding[] {
  return [
    { key: "j/k", label: "select" },
    { key: "J/K" },
    { key: "1/2/3" },
    { key: "a" },
    { key: "m" },
    { key: "s", label: action },
    { key: "r" },
    { key: "c" },
    ...answerBinding(showAnswer),
    { key: "R", label: "refresh" },
    { key: "q", label: "quit" },
  ];
}

function bindingText(binding: FooterBinding): string {
  const key = bold(binding.key);
  return binding.label === undefined ? key : `${key} ${dim(binding.label)}`;
}

function legendText(bindings: FooterBinding[], separator: string): string {
  return bindings.map(bindingText).join(separator);
}

function joinSides(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  if (right === "") return fitAnsi(left, width);
  const rightWidth = visibleLength(right);
  if (rightWidth >= width) return truncateAnsi(right, width);
  const leftWidth = Math.max(0, width - rightWidth - 1);
  const clipped = truncateAnsi(left, leftWidth).trimEnd();
  const gap = Math.max(1, width - visibleLength(clipped) - rightWidth);
  return fitAnsi(clipped + " ".repeat(gap) + right, width);
}

function borderSegment(width: number, title: string): string {
  if (width <= 0) return "";
  if (width === 1) return "─";
  const label = truncateAnsi(` ${title} `, width - 1);
  const fill = Math.max(0, width - 1 - visibleLength(label));
  return `─${label}${"─".repeat(fill)}`;
}

function renderTooSmall(columns: number, rows: number): string[] {
  const message = "Terminal too small for dev ui";
  const out: string[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(fitAnsi(i === Math.floor(rows / 2) ? message : "", columns));
  }
  return out;
}

function renderTaskPane(
  snapshot: DashboardSnapshot,
  view: DashboardViewState,
  width: number,
  height: number,
): string[] {
  if (height <= 0) return [];
  const lines: string[] = [];
  if (snapshot.error) lines.push(fitAnsi(`! ${snapshot.error}`, width));

  const listHeight = Math.max(0, height - lines.length);
  const cardHeight = taskCardViewportHeight(listHeight);
  if (snapshot.entries.length === 0) {
    lines.push(fitAnsi(dim(" No tasks."), width));
    if (lines.length < height) lines.push(fitAnsi(dim(" Create one: dev new <slug>"), width));
    return lines;
  }
  if (cardHeight === 0) return lines;

  const offset = ensureSelectionVisible(
    view.listOffset,
    view.selectedIndex,
    cardHeight,
    snapshot.entries.length,
  );
  const visible = viewportSlice(snapshot.entries, offset, cardHeight);
  for (let i = 0; i < visible.length; i++) {
    const index = offset + i;
    const card = formatTaskCard(visible[i]!, width, index === view.selectedIndex);
    lines.push(card[0], card[1]);
  }
  return lines.slice(0, height);
}

/** Tab-specific, human empty state for a preview with nothing to show. */
export function previewEmptyMessage(tab: PreviewTab, slug: string | null): string {
  const target = slug === null || slug === "" ? "" : ` for ${slug}`;
  switch (tab) {
    case "logs":
      return `No logs captured yet${target}.`;
    case "diff":
      return `No diff captured yet${target}.`;
    case "review":
      return `No review findings yet${target}.`;
  }
}

interface NormalizedPreview {
  lines: string[];
  error: string | null;
  empty: string | null;
  loading: boolean;
}

function withoutDevPrefix(text: string): string {
  return text.trim().replace(/^dev:\s*/i, "").trim();
}

function isNoOutputError(text: string): boolean {
  return /no output available/i.test(text);
}

function isBlank(text: string): boolean {
  return text.trim() === "";
}

/**
 * Collapse duplicated stderr/error output into one presentation: expected
 * "no output available" failures become a clean empty state, while genuine
 * errors stay visible exactly once.
 */
export function normalizePreview(preview: DashboardPreview, slug: string | null): NormalizedPreview {
  const error = preview.error?.trim() || null;
  const rawLines = preview.lines.map((line) => line.replace(/\r$/, ""));
  const noOutputLine = rawLines.some(isNoOutputError);
  const onlyNoOutputLines = rawLines.every((line) => isBlank(line) || isNoOutputError(line));
  const expectedNoOutput =
    (error !== null && isNoOutputError(error)) || (error === null && noOutputLine && onlyNoOutputLines);

  if (expectedNoOutput) {
    return { lines: [], error: null, empty: previewEmptyMessage(preview.tab, slug), loading: false };
  }

  let lines = rawLines;
  const keptError = error;
  if (keptError !== null) {
    const target = withoutDevPrefix(keptError);
    lines = lines.filter((line) => withoutDevPrefix(line) !== target);
  }

  if (lines.every(isBlank)) {
    if (preview.loading) return { lines: [], error: null, empty: null, loading: true };
    if (keptError !== null) return { lines: [], error: keptError, empty: null, loading: false };
    return {
      lines: [],
      error: null,
      empty: previewEmptyMessage(preview.tab, slug),
      loading: false,
    };
  }

  return { lines, error: keptError, empty: null, loading: false };
}

function renderPreviewTabs(
  tab: PreviewTab,
  width: number,
  lineCount: number,
  offset: number,
  height: number,
): string {
  const labels = PREVIEW_TABS.map((candidate, index) => {
    const text = `${candidate === tab ? "▸" : " "}${index + 1} ${tabLabel(candidate)}`;
    return candidate === tab ? bold(underline(text)) : dim(text);
  }).join("  ");
  const range =
    lineCount === 0
      ? ""
      : `${Math.min(lineCount, offset + 1)}-${Math.min(lineCount, offset + Math.max(1, height))}/${lineCount}`;
  return joinSides(labels, range === "" ? "" : dim(range), width);
}

function renderPreviewDivider(width: number): string {
  return width <= 0 ? "" : dim("─".repeat(width));
}

function renderPreviewPane(
  preview: DashboardPreview,
  view: DashboardViewState,
  slug: string | null,
  width: number,
  height: number,
): string[] {
  if (height <= 0) return [];
  const bodyHeight = Math.max(0, height - 2);
  const lines: string[] = [
    renderPreviewTabs(preview.tab, width, preview.lines.length, view.previewOffset, bodyHeight),
  ];
  if (height >= 2) lines.push(renderPreviewDivider(width));

  const normalized = normalizePreview(preview, slug);
  let body = normalized.lines;
  if (normalized.empty !== null) body = [dim(normalized.empty)];
  else if (normalized.loading) body = [dim("Loading…")];
  else if (normalized.error !== null) {
    const errorLines = normalized.error
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    body = [...errorLines.map((line) => `! ${line}`), ...(body.length > 0 ? ["", ...body] : [])];
  }

  const offset = clampViewport(view.previewOffset, body.length, bodyHeight);
  for (const line of viewportSlice(body, offset, bodyHeight)) lines.push(line);
  return lines;
}

/** Local HH:MM:SS timestamp for the footer. */
export function formatTimestamp(value: Date | string | null): string {
  if (value === null) return "--:--:--";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return date.toTimeString().slice(0, 8);
}

export function renderFooter(
  width: number,
  lastRefreshed: Date | string | null,
  taskAction = "start/stop",
  showAnswer = false,
): string {
  if (width <= 0) return "";
  const right = dim(`updated ${formatTimestamp(lastRefreshed)}`);
  const candidates = [
    { bindings: fullFooter(taskAction, showAnswer), separator: "  " },
    { bindings: compactFooter(taskAction, showAnswer), separator: "  " },
    { bindings: minimalFooter(taskAction, showAnswer), separator: " " },
  ];
  const chosen =
    candidates.find(({ bindings, separator }) => {
      const plainLength = bindings.reduce(
        (sum, binding) =>
          sum + visibleLength(binding.key) + (binding.label === undefined ? 0 : 1 + visibleLength(binding.label)),
        0,
      ) + separator.length * Math.max(0, bindings.length - 1);
      return plainLength + visibleLength(right) + 1 <= width;
    }) ?? candidates[candidates.length - 1]!;
  return joinSides(legendText(chosen.bindings, chosen.separator), right, width);
}

export interface DashboardLayout {
  columns: number;
  rows: number;
  inner: number;
  /** Task-list pane width (inside the borders). */
  left: number;
  /** Preview pane width (inside the borders). */
  right: number;
  contentRows: number;
}

/**
 * Deterministic pane geometry shared by the renderer and the TTY layer's
 * mouse hit-testing. Keeping one source prevents click coordinates from
 * drifting away from what is drawn.
 */
export function dashboardLayout(dimensions: DashboardDimensions): DashboardLayout {
  const columns = Math.max(1, Math.floor(dimensions.columns));
  const rows = Math.max(1, Math.floor(dimensions.rows));
  const inner = Math.max(0, columns - 3);
  let left = Math.min(52, Math.max(18, Math.floor(inner * 0.42)));
  if (left > inner - 8) left = Math.max(4, inner - 8);
  let right = inner - left;
  if (right < 4) {
    right = Math.max(0, inner - 4);
    left = inner - right;
  }
  return { columns, rows, inner, left, right, contentRows: Math.max(0, rows - 2) };
}

/**
 * Render one complete dashboard frame as exactly `rows` lines of exactly
 * `columns` visible cells. Pure: the TTY layer owns cursor movement,
 * synchronized-output wrapping, and the single write call.
 */
export function renderDashboard(
  snapshot: DashboardSnapshot,
  view: DashboardViewState,
  dimensions: DashboardDimensions,
): string[] {
  const { columns, rows, inner, left, right, contentRows } = dashboardLayout(dimensions);
  if (rows < 2 || columns < 10) return renderTooSmall(columns, rows);

  const selected = snapshot.entries[view.selectedIndex];
  const leftLines = renderTaskPane(snapshot, view, left, contentRows);
  const rightLines = renderPreviewPane(
    snapshot.preview,
    view,
    selected?.task.id ?? null,
    right,
    contentRows,
  );

  const leftTitle = `Tasks (${snapshot.entries.length})${snapshot.error ? " !" : ""}`;
  const rightTitle = `Preview: ${tabLabel(view.tab)}`;
  const out: string[] = [
    dim(`┌${borderSegment(left, leftTitle)}┬${borderSegment(right, rightTitle)}┐`),
  ];
  for (let i = 0; i < contentRows; i++) {
    out.push(
      `${dim("│")}${fitAnsi(leftLines[i] ?? "", left)}${dim("│")}${fitAnsi(rightLines[i] ?? "", right)}${dim("│")}`,
    );
  }
  if (rows >= 2) {
    const taskAction = selected === undefined ? "start/stop" : isTaskActive(selected.task) ? "stop" : "start";
    const showAnswer = selected !== undefined && isTaskAwaitingInput(selected.task);
    out.push(
      `${dim("└")}${fitAnsi(renderFooter(inner, view.lastRefreshed, taskAction, showAnswer), inner)}${dim("┘")}`,
    );
  }
  while (out.length < rows) out.push(fitAnsi("", columns));
  return out.slice(0, rows).map((line) =>
    visibleLength(line) > columns ? fitAnsi(line, columns) : padAnsi(line, columns),
  );
}
