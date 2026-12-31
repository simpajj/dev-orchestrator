import { wrapText } from "../wrap.ts";
import {
  bold,
  dim,
  fitAnsi,
  inverse,
  padAnsi,
  primaryBorder,
  secondaryBorder,
  tonePill,
  truncateAnsi,
  visibleLength,
} from "./ansi.ts";
import { ctaForEntry, formatCtaBanner, type TaskCta } from "./cta.ts";
import { selectedFixPickerCount, type FixPickerState } from "./fix-picker.ts";
import { formatTimestamp, renderFooterBar, type FooterOptions } from "./footer.ts";
import { applyActivityOverlay, type CommandActivity } from "./activity.ts";
import {
  emptyStateContent,
  emptyStateFooter,
  emptyStateKind,
} from "./empty-state.ts";
import { filterEntries, taskPaneTitle } from "./filter.ts";
import { applyHelpOverlay } from "./help-overlay.ts";
import { applyLauncherOverlay } from "./launcher-overlay.ts";
import type { LauncherFormState } from "./launcher-form.ts";
import { applyModalOverlay, type ModalContent } from "./modal.ts";
import { formatTaskCard, type DashboardEntry } from "./model.ts";
import { spinnerFrame } from "./spinner.ts";
import {
  PREVIEW_TABS,
  clampViewport,
  ensureSelectionVisible,
  previewBodyHeight,
  tabLabel,
  taskCardViewportHeight,
  viewportSlice,
  type PreviewTab,
} from "./view.ts";

export { formatTimestamp };

export interface DashboardPreview {
  tab: PreviewTab;
  lines: string[];
  error?: string | null;
  loading?: boolean;
}

export interface DashboardSnapshot {
  /** Task list. May be full (filter is applied here) or pre-filtered. */
  entries: DashboardEntry[];
  /** Unfiltered task count; defaults to `entries.length`. */
  totalEntries?: number;
  /** Active live-filter query; shown as a badge in the task-list header. */
  filter?: string;
  /** In-dashboard `n` launcher wizard; replaces the normal frame while open. */
  launcher?: LauncherFormState | null;
  /** In-dashboard command output modal. Takes precedence over other modals. */
  activity?: CommandActivity | null;
  /** Confirmation or one-line input modal (lower priority than activity). */
  modal?: ModalContent | null;
  error?: string | null;
  preview: DashboardPreview;
  /** Open `f` checklist; replaces the preview body while selecting. */
  fixPicker?: FixPickerState | null;
  /** Monotonic spinner tick; only running cards consume it. */
  spinnerTick?: number;
  /** Alternate spelling for the help overlay; also accepted on the view. */
  helpOpen?: boolean;
}

export interface DashboardViewState {
  selectedIndex: number;
  listOffset: number;
  previewOffset: number;
  tab: PreviewTab;
  lastRefreshed: Date | string | null;
  /** Centered `h` help overlay is open. */
  helpOpen?: boolean;
}

export interface DashboardDimensions {
  columns: number;
  rows: number;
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
  const message = "Terminal too small for fader ui";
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
    if (lines.length < height) lines.push(fitAnsi(dim(" Create one: fader new <slug>"), width));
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
  const frame = spinnerFrame(snapshot.spinnerTick ?? 0);
  for (let i = 0; i < visible.length; i++) {
    const index = offset + i;
    const card = formatTaskCard(visible[i]!, width, index === view.selectedIndex, frame);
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

function withoutFaderPrefix(text: string): string {
  return text.trim().replace(/^fader:\s*/i, "").trim();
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
    const target = withoutFaderPrefix(keptError);
    lines = lines.filter((line) => withoutFaderPrefix(line) !== target);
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
  const raw = PREVIEW_TABS.map((candidate, index) => ` ${index + 1} ${tabLabel(candidate)} `);
  const activeIndex = PREVIEW_TABS.indexOf(tab);
  const range =
    lineCount === 0
      ? ""
      : `${Math.min(lineCount, offset + 1)}-${Math.min(lineCount, offset + Math.max(1, height))}/${lineCount}`;
  // Keep all four tab names readable on narrow panes: close the separators
  // first, then shorten/drop the scroll range. Labels are never truncated
  // unless the pane is narrower than the labels themselves.
  const variant = (separator: string, trimInactive: boolean): { plain: string; render: () => string } => {
    const parts = raw.map((text, index) =>
      index === activeIndex || !trimInactive ? text : text.trimEnd(),
    );
    return {
      plain: parts.join(separator),
      render: () =>
        parts
          .map((text, index) => {
            const styled = index === activeIndex ? tonePill(text, "neutral") : dim(text);
            return styled + (separator !== "" && index < parts.length - 1 ? separator : "");
          })
          .join(""),
    };
  };
  const variants = [
    variant(" ", false),
    variant("", false),
    variant("", true),
  ];
  const fitsWith = (candidate: { plain: string }, marker: string): boolean =>
    visibleLength(candidate.plain) + (marker === "" ? 0 : 1 + visibleLength(marker)) <= width;
  if (range !== "") {
    const withRange = variants.find((candidate) => fitsWith(candidate, range));
    if (withRange !== undefined) return joinSides(withRange.render(), dim(range), width);
    const compactRange = `${Math.min(lineCount, offset + 1)}/${lineCount}`;
    const withCompact = variants.find((candidate) => fitsWith(candidate, compactRange));
    if (withCompact !== undefined) return joinSides(withCompact.render(), dim(compactRange), width);
  }
  const labelsOnly = variants.find((candidate) => visibleLength(candidate.plain) <= width);
  return fitAnsi((labelsOnly ?? variants[variants.length - 1]!).render(), width);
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
  fixPicker: FixPickerState | null,
  cta: TaskCta | null,
): string[] {
  if (height <= 0) return [];
  const bodyHeight = previewBodyHeight(height);
  const pickerBody = fixPicker ? fixPickerBody(fixPicker, width) : null;
  const body = pickerBody ? pickerBody.lines : previewBodyLines(preview, slug, width);
  const offset = clampViewport(view.previewOffset, body.length, bodyHeight);
  const lines: string[] = [
    renderPreviewTabs(preview.tab, width, body.length, offset, bodyHeight),
  ];
  if (height >= 2) lines.push(renderPreviewDivider(width));
  if (height >= 3) lines.push(formatCtaBanner(cta, width));

  for (const line of viewportSlice(body, offset, bodyHeight)) lines.push(line);
  return lines;
}

/** Footer while the `f` checklist owns the keyboard. */
function renderFixPickerFooter(width: number): string {
  const bindings = [
    `${bold("J/K")} ${dim("scroll")}`,
    `${bold("space")} ${dim("toggle")}`,
    `${bold("a")} ${dim("all")}`,
    `${bold("enter")} ${dim("fix")}`,
  ];
  return joinSides(bindings.join("  "), dim("esc cancel"), width);
}

/** Backwards-compatible footer entry point used by tests and view callers. */
export function renderFooter(
  width: number,
  lastRefreshed: Date | string | null,
  cta: TaskCta | string | null = null,
  opts: FooterOptions = {},
): string {
  const resolved = cta !== null && typeof cta === "object" ? cta : null;
  const options = typeof cta === "string" ? { ...opts, actionLabel: cta } : opts;
  return renderFooterBar(width, lastRefreshed, resolved, options);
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

/** Activity > launcher wizard > help; each modal is opaque over the frame. */
function composeOverlays(
  out: string[],
  columns: number,
  rows: number,
  snapshot: DashboardSnapshot,
  view: DashboardViewState,
): string[] {
  let composed = out;
  const activity = snapshot.activity ?? null;
  const launcher = snapshot.launcher ?? null;
  if (activity !== null) {
    composed = applyActivityOverlay(out, columns, rows, activity);
  } else if (launcher !== null) {
    composed = applyLauncherOverlay(out, columns, rows, launcher);
  } else if (snapshot.modal !== undefined && snapshot.modal !== null) {
    composed = applyModalOverlay(out, columns, rows, snapshot.modal);
  } else if (snapshot.helpOpen === true || view.helpOpen === true) {
    composed = applyHelpOverlay(out, columns, rows);
  }
  return composed.slice(0, rows).map((line) =>
    visibleLength(line) > columns ? fitAnsi(line, columns) : padAnsi(line, columns),
  );
}

/**
 * Full-width first-run / no-match frame. There is no selected task, so the
 * normal two-pane chrome (and its contextual CTA) would only show blanks.
 */
function renderEmptyDashboard(
  snapshot: DashboardSnapshot,
  view: DashboardViewState,
  dimensions: DashboardDimensions,
  kind: "home" | "filter",
): string[] {
  const columns = Math.max(1, Math.floor(dimensions.columns));
  const rows = Math.max(1, Math.floor(dimensions.rows));
  const inner = Math.max(0, columns - 2);
  const total = snapshot.totalEntries ?? snapshot.entries.length;
  const title =
    kind === "home" ? "fader ui" : taskPaneTitle(0, total, snapshot.filter);
  const content = emptyStateContent({
    width: inner,
    height: Math.max(0, rows - 2),
    totalTasks: kind === "home" ? 0 : total,
    filter: snapshot.filter ?? "",
  });
  const out: string[] = [primaryBorder(`╭${borderSegment(inner, title)}╮`)];
  for (const line of content) {
    out.push(`${secondaryBorder("│")}${fitAnsi(line, inner)}${secondaryBorder("│")}`);
  }
  if (rows >= 2) {
    out.push(
      primaryBorder(`╰${fitAnsi(emptyStateFooter(inner, view.lastRefreshed, kind), inner)}╯`),
    );
  }
  while (out.length < rows) out.push(fitAnsi("", columns));
  return composeOverlays(out, columns, rows, snapshot, view);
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

  const total = snapshot.totalEntries ?? snapshot.entries.length;
  // Accept either an already-filtered list (the TTY layer keeps one for
  // selection) or the full list plus `filter`; filtering twice is idempotent.
  const effective: DashboardSnapshot = {
    ...snapshot,
    entries: filterEntries(snapshot.entries, snapshot.filter ?? ""),
    totalEntries: total,
  };
  const emptyKind = emptyStateKind({
    totalTasks: total,
    filter: effective.entries.length === 0 ? effective.filter : "",
  });
  if (emptyKind !== null && (total === 0 || effective.entries.length === 0)) {
    return renderEmptyDashboard(effective, view, dimensions, emptyKind);
  }

  const selected = effective.entries[view.selectedIndex];
  const cta = selected === undefined ? null : ctaForEntry(selected);
  const leftLines = renderTaskPane(effective, view, left, contentRows);
  const rightLines = renderPreviewPane(
    effective.preview,
    view,
    selected?.task.id ?? null,
    right,
    contentRows,
    effective.fixPicker ?? null,
    cta,
  );

  const leftTitle = `${taskPaneTitle(
    effective.entries.length,
    total,
    effective.filter,
  )}${effective.error ? " !" : ""}`;
  const rightTitle = `Preview: ${snapshot.fixPicker ? "Fix findings" : tabLabel(view.tab)}`;
  const out: string[] = [
    primaryBorder(`╭${borderSegment(left, leftTitle)}┬${borderSegment(right, rightTitle)}╮`),
  ];
  for (let i = 0; i < contentRows; i++) {
    out.push(
      `${secondaryBorder("│")}${fitAnsi(leftLines[i] ?? "", left)}${secondaryBorder("│")}${fitAnsi(rightLines[i] ?? "", right)}${secondaryBorder("│")}`,
    );
  }
  if (rows >= 2) {
    // The bottom edge has no pane junction, so its interior is one cell
    // wider than the top edge's left+right segments.
    const footerWidth = inner + 1;
    const footer = effective.fixPicker
      ? renderFixPickerFooter(footerWidth)
      : renderFooterBar(footerWidth, view.lastRefreshed, cta);
    out.push(primaryBorder(`╰${fitAnsi(footer, footerWidth)}╯`));
  }
  while (out.length < rows) out.push(fitAnsi("", columns));
  return composeOverlays(out, columns, rows, effective, view);
}
