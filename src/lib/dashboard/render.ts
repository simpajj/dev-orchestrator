import { wrapText } from "../wrap.ts";
import { bold, dim, fitAnsi, inverse, padAnsi, truncateAnsi, underline, visibleLength } from "./ansi.ts";
import { selectedFixPickerCount, type FixPickerState } from "./fix-picker.ts";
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
  /** Open `f` checklist; replaces the preview body while selecting. */
  fixPicker?: FixPickerState | null;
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
  "j/k select  J/K scroll  1/2/3/4 tab  a attach  m merge  s start/stop  r retry  v review  f fix  c clean  w walk  d diffs  ? ask  R refresh  q quit";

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
    { key: "1/2/3/4", label: "tab" },
    { key: "a", label: "attach" },
    { key: "m", label: "merge" },
    { key: "s", label: action },
    { key: "r", label: "retry" },
    { key: "v", label: "review" },
    { key: "f", label: "fix" },
    { key: "c", label: "clean" },
    { key: "w", label: "walk" },
    { key: "d", label: "diffs" },
    { key: "?", label: "ask" },
    ...answerBinding(showAnswer),
    { key: "R", label: "refresh" },
    { key: "q", label: "quit" },
  ];
}

function compactFooter(action: string, showAnswer: boolean): FooterBinding[] {
  return [
    { key: "j/k", label: "select" },
    { key: "J/K", label: "scroll" },
    { key: "1/2/3/4", label: "tab" },
    { key: "a m s", label: action },
    { key: showAnswer ? "r v f c A" : "r v f c", label: "actions" },
    { key: "w d ?", label: "walk/diffs/ask" },
    { key: "R", label: "refresh" },
    { key: "q", label: "quit" },
  ];
}

function minimalFooter(action: string, showAnswer: boolean): FooterBinding[] {
  return [
    { key: "j/k", label: "select" },
    { key: "J/K" },
    { key: "1/2/3/4" },
    { key: "a" },
    { key: "m" },
    { key: "s", label: action },
    { key: "r v f c" },
    { key: "w" },
    { key: "d" },
    { key: "?" },
    ...answerBinding(showAnswer),
    { key: "R" },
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
    case "walkthrough":
      return `No walkthrough yet${target}.`;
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
  const parts = PREVIEW_TABS.map((candidate, index) => {
    const text = `${candidate === tab ? "▸" : " "}${index + 1} ${tabLabel(candidate)}`;
    return candidate === tab ? bold(underline(text)) : dim(text);
  });
  const range =
    lineCount === 0
      ? ""
      : `${Math.min(lineCount, offset + 1)}-${Math.min(lineCount, offset + Math.max(1, height))}/${lineCount}`;
  // Four full tab labels need most of a narrow preview pane. Tighten the
  // separators before truncating a label, and drop the scroll range only
  // when even the tightest full row plus range cannot fit.
  const activeIndex = PREVIEW_TABS.indexOf(tab);
  const tightParts = parts.map((part, index) => (index === activeIndex ? ` ${part}` : part));
  const variants = [parts.join("  "), parts.join(" "), tightParts.join("")];
  if (range !== "") {
    const withRange = variants.find(
      (labels) => visibleLength(labels) + 1 + visibleLength(range) <= width,
    );
    if (withRange !== undefined) return joinSides(withRange, dim(range), width);
    // On narrow panes keep the full tab names and shorten the range marker
    // (first visible line / total) rather than truncating a tab label.
    const compactRange = `${Math.min(lineCount, offset + 1)}/${lineCount}`;
    const withCompact = variants.find(
      (labels) => visibleLength(labels) + 1 + compactRange.length <= width,
    );
    if (withCompact !== undefined) return joinSides(withCompact, dim(compactRange), width);
    const labelsOnly = variants.find((labels) => visibleLength(labels) <= width);
    return fitAnsi(labelsOnly ?? variants[variants.length - 1]!, width);
  }
  const labelsOnly = variants.find((labels) => visibleLength(labels) <= width);
  return fitAnsi(labelsOnly ?? variants[variants.length - 1]!, width);
}

function renderPreviewDivider(width: number): string {
  return width <= 0 ? "" : dim("─".repeat(width));
}

/**
 * Wrap one review line to the pane width. Leading indentation is kept and
 * list bullets get a hanging indent so continuation lines stay aligned.
 * Styled lines are left alone: truncateAnsi keeps their escape sequences
 * intact, and review findings are plain text in practice.
 */
function wrapReviewLine(line: string, width: number): string[] {
  const limit = Math.max(1, Math.floor(width));
  if (line.length <= limit || line.includes("\x1b")) return [line];
  const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
  const rest = line.slice(indent.length);
  if (rest === "") return [line];
  const bullet = /^(?:[-*+]|\d+[.)])\s+/.exec(rest)?.[0] ?? "";
  const body = rest.slice(bullet.length);
  if (body.trim() === "") return [line];
  const firstPrefix = `${indent}${bullet}`;
  const continuation = `${indent}${" ".repeat(bullet.length)}`;
  if (firstPrefix.length >= limit) return wrapText(line, limit);
  return wrapText(body, limit - firstPrefix.length).map(
    (part, index) => `${index === 0 ? firstPrefix : continuation}${part}`,
  );
}

/** The body lines actually drawn inside the preview pane. */
export function previewBodyLines(
  preview: DashboardPreview,
  slug: string | null,
  width = 0,
): string[] {
  const normalized = normalizePreview(preview, slug);
  if (normalized.empty !== null) return [dim(normalized.empty)];
  if (normalized.loading) return [dim("Loading…")];
  let lines: string[];
  if (normalized.error !== null) {
    const errorLines = normalized.error
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    lines = [
      ...errorLines.map((line) => `! ${line}`),
      ...(normalized.lines.length > 0 ? ["", ...normalized.lines] : []),
    ];
  } else {
    lines = normalized.lines;
  }
  // Review findings are prose: wrap them to the pane instead of letting the
  // frame renderer clip the right edge. Logs and diffs keep their own lines.
  if (preview.tab !== "review" || width <= 0) return lines;
  return lines.flatMap((line) => wrapReviewLine(line, width));
}

export interface FixPickerBody {
  lines: string[];
  /** First drawn line of the cursor's finding. */
  cursorStart: number;
  /** Last drawn line of the cursor's finding. */
  cursorEnd: number;
}

/** Checklist body for the `f` picker, wrapped to the preview pane width. */
export function fixPickerBody(picker: FixPickerState, width: number): FixPickerBody {
  const limit = Math.max(1, Math.floor(width));
  const lines = wrapText(
    "j/k move · J/K scroll · space toggle · a all · enter fix · esc cancel",
    limit,
  ).map(dim);
  if (picker.notice) lines.push(...wrapText(`! ${picker.notice}`, limit).map(dim));
  lines.push("");

  let cursorStart = 0;
  let cursorEnd = 0;
  for (let index = 0; index < picker.items.length; index++) {
    const item = picker.items[index]!;
    const prefix =
      `${index === picker.cursor ? "▸" : " "} [${item.selected ? "x" : " "}] ` +
      `${item.index}. [${item.severity}] `;
    let wrapped: string[];
    if (prefix.length >= limit) {
      wrapped = wrapText(`${prefix}${item.title}`, limit);
    } else {
      const continuation = " ".repeat(prefix.length);
      wrapped = wrapText(item.title, limit - prefix.length).map(
        (part, partIndex) => `${partIndex === 0 ? prefix : continuation}${part}`,
      );
    }
    if (index === picker.cursor) cursorStart = lines.length;
    for (const line of wrapped) {
      lines.push(index === picker.cursor ? inverse(padAnsi(line, limit)) : line);
    }
    if (item.suggestion !== undefined) {
      const fixPrefix = "      Fix: ";
      if (fixPrefix.length >= limit) {
        lines.push(...wrapText(`Fix: ${item.suggestion}`, limit).map(dim));
      } else {
        const continuation = " ".repeat(fixPrefix.length);
        lines.push(
          ...wrapText(item.suggestion, limit - fixPrefix.length).map((part, partIndex) =>
            dim(`${partIndex === 0 ? fixPrefix : continuation}${part}`),
          ),
        );
      }
    }
    if (index === picker.cursor) cursorEnd = lines.length - 1;
    if (index < picker.items.length - 1) lines.push("");
  }

  lines.push("");
  const selected = selectedFixPickerCount(picker);
  const blocking = picker.items.filter((item) => item.severity === "blocking");
  const minor = picker.items.filter((item) => item.severity === "minor");
  const counts = [`${selected} of ${picker.items.length} selected`];
  if (blocking.length > 0) {
    counts.push(`${blocking.filter((item) => item.selected).length}/${blocking.length} blocking`);
  }
  if (minor.length > 0) {
    counts.push(`${minor.filter((item) => item.selected).length}/${minor.length} minor`);
  }
  const note = `${counts.join(" · ")} · unchecked findings are ignored`;
  lines.push(...wrapText(note, limit).map(dim));
  return { lines, cursorStart, cursorEnd };
}

/**
 * Clamp a picker scroll offset and keep the cursor's finding visible. Used by
 * the TTY layer after cursor movement and resize; rendering itself obeys the
 * stored offset so J/K and the mouse wheel can scroll long suggestions.
 */
export function fixPickerViewportOffset(
  body: FixPickerBody,
  offset: number,
  height: number,
): number {
  let target = offset;
  if (body.cursorStart < target) target = body.cursorStart;
  else if (body.cursorEnd >= target + height) {
    target = Math.max(0, body.cursorEnd - height + 1);
  }
  return clampViewport(target, body.lines.length, height);
}

function renderPreviewPane(
  preview: DashboardPreview,
  view: DashboardViewState,
  slug: string | null,
  width: number,
  height: number,
  fixPicker?: FixPickerState | null,
): string[] {
  if (height <= 0) return [];
  const bodyHeight = Math.max(0, height - 2);
  const pickerBody = fixPicker ? fixPickerBody(fixPicker, width) : null;
  const body = pickerBody ? pickerBody.lines : previewBodyLines(preview, slug, width);
  const offset = clampViewport(view.previewOffset, body.length, bodyHeight);
  const lines: string[] = [
    renderPreviewTabs(preview.tab, width, body.length, offset, bodyHeight),
  ];
  if (height >= 2) lines.push(renderPreviewDivider(width));

  for (const line of viewportSlice(body, offset, bodyHeight)) lines.push(line);
  return lines;
}

/** Footer while the `f` checklist owns the keyboard. */
function renderFixPickerFooter(width: number): string {
  const bindings = [
    { key: "J/K", label: "scroll" },
    { key: "space", label: "toggle" },
    { key: "a", label: "all" },
    { key: "enter", label: "fix" },
  ];
  return joinSides(legendText(bindings, "  "), dim("esc cancel"), width);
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
    snapshot.fixPicker ?? null,
  );

  const leftTitle = `Tasks (${snapshot.entries.length})${snapshot.error ? " !" : ""}`;
  const rightTitle = `Preview: ${snapshot.fixPicker ? "Fix findings" : tabLabel(view.tab)}`;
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
    const footer = snapshot.fixPicker
      ? renderFixPickerFooter(inner)
      : renderFooter(inner, view.lastRefreshed, taskAction, showAnswer);
    out.push(`${dim("└")}${fitAnsi(footer, inner)}${dim("┘")}`);
  }
  while (out.length < rows) out.push(fitAnsi("", columns));
  return out.slice(0, rows).map((line) =>
    visibleLength(line) > columns ? fitAnsi(line, columns) : padAnsi(line, columns),
  );
}
