import { stripVTControlCharacters } from "node:util";
import { colorEnabled, truncateAnsi } from "../dashboard/ansi.ts";
import { hunksForLineRange } from "./diff.ts";
import type { WalkthroughData, WalkthroughPatch } from "./types.ts";

export interface RenderWalkthroughOptions {
  /** Wrap width in terminal columns. Default 76. */
  width?: number;
  /** Bold titles, lead-ins and diff colors. Defaults to colorEnabled(). */
  styled?: boolean;
  /** Per-file unified diffs to show beside cited files. */
  patches?: readonly WalkthroughPatch[];
  /**
   * full: show the selected hunks beside each file.
   * summary: show only "[N] ▸ diff: X lines" placeholders (dev ui collapsed).
   */
  diffMode?: "full" | "summary";
  /** 1-based diff indices forced open / closed over the global mode. */
  expandedDiffs?: readonly number[];
  collapsedDiffs?: readonly number[];
}

export type WalkthroughPromptState = "missing" | "stale" | "invalid";

/** Keep one file's diff from dominating a narrow preview. */
export const MAX_DIFF_LINES_PER_FILE = 120;

function patchForPath(
  patches: readonly WalkthroughPatch[],
  path: string,
): WalkthroughPatch | undefined {
  const clean = path.replace(/^\.\//, "");
  return (
    patches.find((patch) => patch.path === clean) ??
    patches.find((patch) => clean.endsWith(`/${patch.path}`)) ??
    patches.find((patch) => patch.path.endsWith(`/${clean}`))
  );
}

function styleDiffLine(line: string, styled: boolean): string {
  if (!styled) return line;
  if (line.startsWith("@@")) return `\x1b[36m${line}\x1b[39m`;
  if (line.startsWith("+")) return `\x1b[32m${line}\x1b[39m`;
  if (line.startsWith("-")) return `\x1b[31m${line}\x1b[39m`;
  if (line.startsWith("\\")) return `\x1b[2m${line}\x1b[22m`;
  return `\x1b[2m${line}\x1b[22m`;
}

function renderFileDiff(
  filePath: string,
  lineRange: string | undefined,
  patches: readonly WalkthroughPatch[],
  width: number,
  styled: boolean,
  mode: "full" | "summary",
  index: number,
  expandedSet: ReadonlySet<number>,
  collapsedSet: ReadonlySet<number>,
): string[] | null {
  const patch = patchForPath(patches, filePath);
  if (!patch) return null;
  const raw = hunksForLineRange(patch.patch, lineRange);
  if (raw.length === 0) return null;
  const isExpanded = collapsedSet.has(index)
    ? false
    : expandedSet.has(index)
      ? true
      : mode === "full";
  const marker = isExpanded ? "▾" : "▸";
  const summary =
    `     [${index}] ${marker} diff: ${raw.length} line${raw.length === 1 ? "" : "s"}`;
  if (!isExpanded) {
    return [truncateAnsi(styled ? `\x1b[2m${summary}\x1b[22m` : summary, width)];
  }
  const shown = raw.slice(0, MAX_DIFF_LINES_PER_FILE);
  const header = `     [${index}] ▾ diff`;
  const lines = [truncateAnsi(styled ? `\x1b[2m${header}\x1b[22m` : header, width)];
  for (const line of shown) {
    lines.push(truncateAnsi(`   ${styleDiffLine(line, styled)}`, width));
  }
  if (raw.length > shown.length) {
    lines.push(`   … ${raw.length - shown.length} more diff lines`);
  }
  return lines;
}

/** Diff index on a rendered line (`[3] ▸ diff` / `[3] ▾ diff`), for clicks. */
export function diffIndexForLine(line: string): number | null {
  const plain = stripVTControlCharacters(line);
  const match = /\[(\d+)\]\s*[▸▾]\s*diff\b/.exec(plain);
  return match?.[1] !== undefined ? Number.parseInt(match[1], 10) : null;
}

function clampWidth(value: number | undefined): number {
  const n = value === undefined || !Number.isFinite(value) ? 76 : Math.floor(value);
  return Math.max(20, Math.min(200, n));
}

/** Wrap plain text at `width` columns; long words are hard-sliced. */
export function wrapText(text: string, width: number): string[] {
  const limit = Math.max(1, Math.floor(width));
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length === 0) return [""];
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current === "") current = word;
    else if (current.length + 1 + word.length <= limit) current += ` ${word}`;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current !== "") lines.push(current);
  return lines.flatMap((line) => {
    if (line.length <= limit) return [line];
    const chunks: string[] = [];
    for (let i = 0; i < line.length; i += limit) chunks.push(line.slice(i, i + limit));
    return chunks;
  });
}

function pushWrapped(
  lines: string[],
  prefix: string,
  text: string,
  continuation: string,
  width: number,
): void {
  const available = Math.max(1, width - prefix.length);
  const wrapped = wrapText(text, available);
  lines.push(prefix + (wrapped[0] ?? ""));
  for (const extra of wrapped.slice(1)) lines.push(continuation + extra);
}

/** Push `indent + bold(label) + text`, wrapping on the plain prefix width. */
function pushLabeled(
  lines: string[],
  indent: string,
  label: string,
  text: string,
  width: number,
  bold: (text: string) => string,
): void {
  const plainPrefix = `${indent}${label} `;
  const available = Math.max(4, width - plainPrefix.length);
  const wrapped = wrapText(text, available);
  lines.push(`${indent}${bold(label)} ${wrapped[0] ?? ""}`);
  for (const extra of wrapped.slice(1)) lines.push(" ".repeat(plainPrefix.length) + extra);
}

/** Push a numbered title; every wrapped line stays bold when styled. */
function pushTitle(
  lines: string[],
  number: string,
  title: string,
  width: number,
  bold: (text: string) => string,
): void {
  const available = Math.max(4, width - number.length);
  const wrapped = wrapText(title, available);
  lines.push(`${number}${bold(wrapped[0] ?? "")}`);
  for (const extra of wrapped.slice(1)) {
    lines.push(" ".repeat(number.length) + bold(extra));
  }
}

/**
 * Render a walkthrough for the terminal. Every returned line fits `width`
 * (when the width is large enough to hold its indentation).
 */
export function renderWalkthrough(
  walkthrough: WalkthroughData,
  options: RenderWalkthroughOptions = {},
): string[] {
  const width = clampWidth(options.width);
  const styled = options.styled ?? (process.stdout.isTTY === true && colorEnabled());
  const bold = (text: string): string => (styled ? `\x1b[1m${text}\x1b[22m` : text);
  const lines: string[] = [bold("Summary")];
  for (const line of wrapText(walkthrough.summary, width - 2)) lines.push(`  ${line}`);
  lines.push("");

  if (walkthrough.steps.length === 0) {
    lines.push("No steps. The change has no file changes yet.");
    return lines;
  }

  const expandedDiffs = new Set(options.expandedDiffs ?? []);
  const collapsedDiffs = new Set(options.collapsedDiffs ?? []);
  let diffIndex = 0;
  walkthrough.steps.forEach((step, index) => {
    pushTitle(lines, `${index + 1}. `, step.title, width, bold);
    pushLabeled(lines, "   ", "Why:", step.why, width, bold);

    for (const file of step.files) {
      const suffix = file.lineRange ? `:${file.lineRange}` : "";
      let pathPart = `${file.path}${suffix}`;
      // Deep paths are truncated with an ellipsis so every rendered line
      // stays inside the requested width; the full path remains in --json.
      const maxPath = Math.max(8, width - 3);
      if (pathPart.length > maxPath) pathPart = `${pathPart.slice(0, maxPath - 1)}…`;
      // Notes go on their own indented line. Keeping them after the path
      // left a 1-column wrap when the path was long (unreadable in narrow
      // dev ui panes).
      lines.push(`   ${pathPart}`);
      pushWrapped(lines, "     ", file.notes, "     ", width);
      const diff = renderFileDiff(
        file.path,
        file.lineRange,
        options.patches ?? [],
        width,
        styled,
        options.diffMode ?? "full",
        diffIndex + 1,
        expandedDiffs,
        collapsedDiffs,
      );
      if (diff !== null) {
        diffIndex++;
        lines.push(...diff);
      }
    }
    if (step.files.length === 0) lines.push("   No files in this step.");

    if (step.riskCallout) {
      pushLabeled(lines, "   ", "Risk:", step.riskCallout, width, bold);
    }
    if (index < walkthrough.steps.length - 1) lines.push("");
  });

  return lines;
}

/** Clean prompt shown when there is no usable cached walkthrough. */
export function walkthroughPromptLines(
  state: WalkthroughPromptState,
  slug: string,
): string[] {
  switch (state) {
    case "missing":
      return [`No walkthrough yet for ${slug}.`, "Press w to generate one."];
    case "stale":
      return [
        "The cached walkthrough is stale.",
        "HEAD moved since it was generated.",
        "Press w to regenerate.",
      ];
    case "invalid":
      return ["The cached walkthrough is unreadable.", "Press w to regenerate."];
  }
}
