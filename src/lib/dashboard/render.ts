import { fitAnsi, padAnsi, truncateAnsi, visibleLength } from "./ansi.ts";
import { formatTaskHeader, formatTaskRow, isTaskActive, type DashboardEntry } from "./model.ts";
import {
  PREVIEW_TABS,
  clampViewport,
  tabLabel,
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

function footerLegends(action: string): [string, string, string] {
  return [
    `j/k select  J/K scroll  1/2/3 tab  a attach  m merge  s ${action}  r retry  c clean  R refresh  q quit`,
    `j/k move  J/K scroll  1/2/3 tab  a m s ${action} r c actions  R refresh  q quit`,
    `j/k J/K 1/2/3 a m s ${action} r c R refresh q quit`,
  ];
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
  const lines: string[] = [formatTaskHeader(width)];
  if (snapshot.error) lines.push(fitAnsi(`! ${snapshot.error}`, width));

  const listHeight = Math.max(0, height - lines.length);
  if (snapshot.entries.length === 0) {
    lines.push(fitAnsi(" No tasks.", width));
    if (lines.length < height) lines.push(fitAnsi(" Create one: dev new <slug>", width));
    return lines;
  }

  const offset = clampViewport(view.listOffset, snapshot.entries.length, listHeight);
  const visible = viewportSlice(snapshot.entries, offset, listHeight);
  for (let i = 0; i < visible.length; i++) {
    const index = offset + i;
    lines.push(formatTaskRow(visible[i]!, width, index === view.selectedIndex));
  }
  return lines;
}

function renderPreviewTabs(
  tab: PreviewTab,
  width: number,
  lineCount: number,
  offset: number,
  height: number,
): string {
  const labels = PREVIEW_TABS.map(
    (candidate, index) => `${candidate === tab ? "▸" : " "}${index + 1} ${tabLabel(candidate)}`,
  ).join("  ");
  const range =
    lineCount === 0
      ? ""
      : `${Math.min(lineCount, offset + 1)}-${Math.min(lineCount, offset + Math.max(1, height))}/${lineCount}`;
  return joinSides(labels, range, width);
}

function renderPreviewPane(
  preview: DashboardPreview,
  view: DashboardViewState,
  width: number,
  height: number,
): string[] {
  if (height <= 0) return [];
  const bodyHeight = Math.max(0, height - 1);
  const lines: string[] = [
    renderPreviewTabs(preview.tab, width, preview.lines.length, view.previewOffset, bodyHeight),
  ];

  let body = preview.lines;
  if (preview.error) body = [`! ${preview.error}`, ...(body.length > 0 ? ["", ...body] : [])];
  if (body.length === 0) body = [preview.loading ? "Loading…" : "(no output)"];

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
): string {
  if (width <= 0) return "";
  const right = `updated ${formatTimestamp(lastRefreshed)}`;
  const [full, compact, minimal] = footerLegends(taskAction);
  const legend =
    [full, compact, minimal].find(
      (candidate) => visibleLength(candidate) + visibleLength(right) + 1 <= width,
    ) ?? minimal;
  return joinSides(legend, right, width);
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
  const columns = Math.max(1, Math.floor(dimensions.columns));
  const rows = Math.max(1, Math.floor(dimensions.rows));
  if (rows < 2 || columns < 10) return renderTooSmall(columns, rows);

  const inner = Math.max(0, columns - 3);
  let left = Math.min(52, Math.max(18, Math.floor(inner * 0.42)));
  if (left > inner - 8) left = Math.max(4, inner - 8);
  let right = inner - left;
  if (right < 4) {
    right = Math.max(0, inner - 4);
    left = inner - right;
  }

  const contentRows = Math.max(0, rows - 2);
  const leftLines = renderTaskPane(snapshot, view, left, contentRows);
  const rightLines = renderPreviewPane(snapshot.preview, view, right, contentRows);

  const leftTitle = `Tasks (${snapshot.entries.length})${snapshot.error ? " !" : ""}`;
  const rightTitle = `Preview: ${tabLabel(view.tab)}`;
  const out: string[] = [
    `┌${borderSegment(left, leftTitle)}┬${borderSegment(right, rightTitle)}┐`,
  ];
  for (let i = 0; i < contentRows; i++) {
    out.push(
      `│${fitAnsi(leftLines[i] ?? "", left)}│${fitAnsi(rightLines[i] ?? "", right)}│`,
    );
  }
  if (rows >= 2) {
    const selected = snapshot.entries[view.selectedIndex];
    const taskAction = selected === undefined ? "start/stop" : isTaskActive(selected.task) ? "stop" : "start";
    out.push(`└${fitAnsi(renderFooter(inner, view.lastRefreshed, taskAction), inner)}┘`);
  }
  while (out.length < rows) out.push(fitAnsi("", columns));
  return out.slice(0, rows).map((line) =>
    visibleLength(line) > columns ? fitAnsi(line, columns) : padAnsi(line, columns),
  );
}
