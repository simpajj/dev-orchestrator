import { stripVTControlCharacters } from "node:util";

/**
 * ANSI-aware text helpers for the dashboard.
 *
 * Terminal output from `fader diff` / `fader logs` can contain SGR colors. The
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
 * NO_COLOR is a presence check (not a truthiness check): setting it at all
 * asks for a color-free UI. Bold/dim/reverse/underline remain available —
 * they carry hierarchy without relying on hue.
 */
export function colorEnabled(): boolean {
  return process.env["NO_COLOR"] === undefined;
}

/** Secondary text, borders, inactive tabs and metadata. */
export function dim(text: string): string {
  return `\x1b[2m${text}\x1b[22m`;
}

/** Primary/selected text and footer keys. */
export function bold(text: string): string {
  return `\x1b[1m${text}\x1b[22m`;
}

export function underline(text: string): string {
  return `\x1b[4m${text}\x1b[24m`;
}

export function inverse(text: string): string {
  return `\x1b[7m${text}\x1b[27m`;
}

/** Dark-gray full-width highlight for the selected 2-line task card. */
export function selectedBackground(text: string): string {
  return colorEnabled() ? `\x1b[48;5;236m${text}\x1b[49m` : text;
}

const MARKER_COLORS: Record<string, number> = {
  "✓": 32, // green
  "●": 36, // cyan
  "◌": 33, // yellow
  "?": 33, // yellow: blocked on a human, not broken
  "✗": 31, // red
};

/** Semantic accent tones shared by CTA banners, pill badges and the footer. */
export type AccentTone = "cyan" | "green" | "red" | "amber" | "magenta" | "neutral";

interface ToneStyle {
  /** Foreground SGR used for accent text and emphasis. */
  foreground: number;
  /** 256-color background used for a filled pill. */
  background: number;
  /** Foreground on the filled pill background. */
  onPill: number;
}

const TONES: Record<AccentTone, ToneStyle> = {
  cyan: { foreground: 36, background: 37, onPill: 30 },
  green: { foreground: 32, background: 35, onPill: 30 },
  red: { foreground: 31, background: 160, onPill: 97 },
  amber: { foreground: 33, background: 214, onPill: 30 },
  magenta: { foreground: 35, background: 200, onPill: 30 },
  neutral: { foreground: 37, background: 240, onPill: 97 },
};

/** Accent-colored text. NO_COLOR leaves only the caller's bold/dim styling. */
export function accentText(text: string, tone: AccentTone): string {
  if (!colorEnabled()) return text;
  return `\x1b[${TONES[tone].foreground}m${text}\x1b[39m`;
}

/**
 * Filled, high-contrast pill. NO_COLOR falls back to reverse + bold, which
 * keeps the same filled silhouette without emitting any color SGR codes.
 * `restoreBackground` re-opens the selected-card background after the pill's
 * own background is closed.
 */
export function tonePill(text: string, tone: AccentTone, restoreBackground = false): string {
  if (!colorEnabled()) return inverse(bold(text));
  const style = TONES[tone];
  const restore = restoreBackground ? "\x1b[48;5;236m" : "";
  return (
    `\x1b[48;5;${style.background}m` +
    `\x1b[38;5;${style.onPill}m` +
    `\x1b[1m${text}\x1b[22m` +
    `\x1b[39m\x1b[49m` +
    restore
  );
}

/** Subtle accent used for the primary outer chrome (top/bottom borders). */
export function primaryBorder(text: string): string {
  if (!colorEnabled()) return dim(text);
  return `\x1b[38;5;39m${text}\x1b[39m`;
}

/** Dim gray used for secondary pane borders and dividers. */
export function secondaryBorder(text: string): string {
  return dim(text);
}

/** Color only the status glyph; NO_COLOR leaves it uncolored. */
export function colorizeMarker(marker: string): string {
  if (!colorEnabled()) return marker;
  const code = MARKER_COLORS[marker];
  return code === undefined ? marker : `\x1b[${code}m${marker}\x1b[39m`;
}

/** Cyan braille spinner frame (single-width; all frames share one color). */
export function colorizeSpinner(frame: string): string {
  if (!colorEnabled()) return frame;
  return `\x1b[36m${frame}\x1b[39m`;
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
