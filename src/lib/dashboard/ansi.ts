import { stripVTControlCharacters } from "node:util";

/**
 * ANSI-aware text helpers for the dashboard.
 *
 * Terminal output from `dev diff` / `dev logs` can contain SGR colors. The
 * dashboard measures with Node's stripVTControlCharacters (never a hand-rolled
 * regex) and preserves escape sequences while truncating, so a colored line can
 * never bleed through a pane border. Styled lines are reset before padding.
 */

const ANSI_AT_START =
  /^(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*?(?:\x07|\x1b\\)|\x1b[@-_])/;
const RESET = "\x1b[0m";

function ansiAt(text: string, index: number): string | null {
  const code = text.charCodeAt(index);
  if (code !== 0x1b && code !== 0x9b) return null;
  const match = ANSI_AT_START.exec(text.slice(index));
  return match ? match[0] : null;
}

function containsAnsi(text: string): boolean {
  return text.includes("\x1b") || text.includes("\u009b");
}

/** Visible width, ignoring ANSI escape sequences. */
export function visibleLength(text: string): number {
  return Array.from(stripVTControlCharacters(text)).length;
}

/**
 * Truncate to `width` visible columns, preserving complete ANSI sequences.
 * A styled result always ends with SGR reset so following chrome (borders,
 * padding) cannot inherit the line's color. Truncated lines use a single-width
 * ellipsis, never a partial escape sequence.
 */
export function truncateAnsi(text: string, width: number): string {
  const limit = Math.max(0, Math.floor(width));
  if (limit === 0) return "";
  const styled = containsAnsi(text);
  if (visibleLength(text) <= limit) return styled ? text + RESET : text;

  const target = Math.max(0, limit - 1);
  let out = "";
  let visible = 0;
  let sawAnsi = false;

  for (let i = 0; i < text.length; ) {
    const escape = ansiAt(text, i);
    if (escape !== null) {
      out += escape;
      sawAnsi = true;
      i += escape.length;
      continue;
    }
    const codePoint = text.codePointAt(i);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    if (visible >= target) break;
    out += char;
    visible++;
    i += char.length;
  }

  out += "…";
  if (sawAnsi || styled) out += RESET;
  return out;
}

/** Pad a line to exactly `width` visible columns (never truncates). */
export function padAnsi(text: string, width: number): string {
  const target = Math.max(0, Math.floor(width));
  const current = visibleLength(text);
  return current >= target ? text : text + " ".repeat(target - current);
}

/** Truncate then pad: the result is exactly `width` visible columns. */
export function fitAnsi(text: string, width: number): string {
  return padAnsi(truncateAnsi(text, width), width);
}
