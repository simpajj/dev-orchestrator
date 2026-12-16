import {
  bold,
  dim,
  fitAnsi,
  inverse,
  padAnsi,
  tonePill,
  truncateAnsi,
  visibleLength,
  type AccentTone,
} from "./ansi.ts";

/**
 * Small generic modal used for in-dashboard confirmations and one-line text
 * prompts. Pure layout: callers supply content, this module returns terminal
 * rows exactly `columns` cells wide.
 */
export interface ModalContent {
  title: string;
  body: string[];
  hint: string;
  /** Optional filled status badge, e.g. CONFIRM. */
  badge?: string;
  tone?: AccentTone;
}

const BOX_MIN_WIDTH = 44;

export function modalOverlayLines(
  content: ModalContent,
  columns: number,
  rows: number,
): { top: number; lines: string[] } {
  const cols = Math.max(1, Math.floor(columns));
  const availableRows = Math.max(0, Math.floor(rows));
  if (availableRows === 0) return { top: 0, lines: [] };
  const widest = Math.max(
    visibleLength(content.title) + 12,
    visibleLength(content.hint) + 4,
    ...content.body.slice(0, 40).map((line) => visibleLength(line) + 4),
  );
  const boxWidth = Math.max(1, Math.min(cols, Math.max(BOX_MIN_WIDTH, widest + 6)));
  const innerWidth = Math.max(0, boxWidth - 4);
  const maxBody = Math.max(0, Math.min(availableRows, 20) - 4);
  const body = content.body.slice(0, maxBody).map((line) => truncateAnsi(line, innerWidth));
  if (body.length > 0 && content.body.length > maxBody) {
    body[body.length - 1] = truncateAnsi("… more", innerWidth);
  }
  const badge =
    content.badge === undefined
      ? ""
      : `${tonePill(` ${content.badge} `, content.tone ?? "amber")} `;
  const boxHeight = body.length + 4;
  const top = Math.max(0, Math.floor((availableRows - boxHeight) / 2));
  const left = Math.max(0, Math.floor((cols - boxWidth) / 2));
  const titleLabel = ` ${content.title} `;
  const title = truncateAnsi(titleLabel, Math.max(0, boxWidth - 3));
  const fill = Math.max(0, boxWidth - 3 - visibleLength(title));
  const box: string[] = [
    `╭─${title}${"─".repeat(fill)}╮`,
    ...body.map((line) => `│ ${fitAnsi(line, innerWidth)} │`),
    `│ ${fitAnsi(`${badge}${dim(content.hint)}`, innerWidth)} │`,
    `╰${"─".repeat(Math.max(0, boxWidth - 2))}╯`,
  ].map((line) => padAnsi(truncateAnsi(line, boxWidth), boxWidth));

  const lines = box.map((line) => {
    const right = Math.max(0, cols - left - visibleLength(line));
    return fitAnsi(" ".repeat(left) + line + " ".repeat(right), cols);
  });
  return { top, lines };
}

export function applyModalOverlay(
  frame: readonly string[],
  columns: number,
  rows: number,
  content: ModalContent,
): string[] {
  const overlay = modalOverlayLines(content, columns, rows);
  const out = frame.slice(0, rows);
  while (out.length < rows) out.push(fitAnsi("", columns));
  for (let index = 0; index < overlay.lines.length; index++) {
    const row = overlay.top + index;
    if (row < 0 || row >= rows) continue;
    out[row] = overlay.lines[index]!;
  }
  return out;
}

/** One-line input with a visible cursor, shared by text prompts. */
export function modalInputLine(buffer: string, placeholder: string, width: number): string {
  const max = Math.max(1, Math.floor(width) - 4);
  let shown: string;
  if (buffer === "") {
    shown = dim(truncateAnsi(placeholder, Math.max(1, max - 1)));
  } else {
    const chars = Array.from(buffer);
    shown = chars.length > max ? `…${chars.slice(-(max - 1)).join("")}` : buffer;
  }
  return `${bold("›")} ${shown}${inverse(" ")}`;
}
