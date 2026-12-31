import { formatTimestamp } from "./footer.ts";
import {
  accentText,
  bold,
  dim,
  fitAnsi,
  truncateAnsi,
  visibleLength,
} from "./ansi.ts";

/**
 * Pure first-run and no-match empty states.
 *
 * A team opening `fader ui` for the first time should see a home screen, not
 * two blank panes. The same module renders the no-results state while a `/`
 * filter is active. The TTY layer only supplies dimensions and the query.
 */
export type EmptyStateKind = "home" | "filter";

export interface EmptyStateInput {
  width: number;
  height: number;
  totalTasks: number;
  filter?: string | null;
}

/** Which empty state applies, or null when the normal dashboard should render. */
export function emptyStateKind(input: Pick<EmptyStateInput, "totalTasks" | "filter">): EmptyStateKind | null {
  if (input.totalTasks === 0) return "home";
  return (input.filter ?? "").trim() === "" ? null : "filter";
}

function cta(key: string, label: string, detail?: string): string {
  return (
    `${accentText(bold(`[${key}]`), "cyan")} ${bold(label)}` +
    (detail === undefined || detail === "" ? "" : ` ${dim(detail)}`)
  );
}

function homeLines(): string[] {
  return [
    bold("Welcome to fader ui"),
    dim("Your daily homebase for Linear-first work."),
    "",
    cta("n", "Start a new task", "(Linear issue or prompt)"),
    cta("h", "View all shortcuts"),
    "",
    dim("Press n to choose a profile, params and options without memorizing flags."),
  ];
}

function filterLines(filter: string): string[] {
  return [
    bold(`No tasks matching "${filter}"`),
    "",
    cta("Esc", "Clear filter"),
    dim("The filter matches task slugs and repo names. n starts something new."),
  ];
}

/** Enough of the block to fit without dropping the calls to action. */
function fitBlock(lines: string[], height: number, kind: EmptyStateKind): string[] {
  if (lines.length <= height) return lines;
  if (height <= 0) return [];
  if (kind === "home") {
    // Keep the title, [n] and [h] when the terminal is short.
    const title = lines[0]!;
    const start = lines[3]!;
    const help = lines[4]!;
    if (height === 1) return [start];
    if (height === 2) return [start, help];
    return [title, ...Array.from({ length: height - 3 }, () => ""), start, help].slice(-height);
  }
  // Filter: keep the message and the clear-filter CTA.
  const message = lines[0]!;
  const clear = lines[2]!;
  if (height === 1) return [message];
  return [message, ...Array.from({ length: Math.max(0, height - 2) }, () => ""), clear].slice(-height);
}

function centered(line: string, width: number): string {
  if (width <= 0) return "";
  const clipped = truncateAnsi(line, width);
  const left = Math.max(0, Math.floor((width - visibleLength(clipped)) / 2));
  return fitAnsi(" ".repeat(left) + clipped, width);
}

/**
 * The content area of the empty state: exactly `height` lines of exactly
 * `width` visible columns, with the block centered both ways.
 */
export function emptyStateContent(input: EmptyStateInput): string[] {
  const width = Math.max(0, Math.floor(input.width));
  const height = Math.max(0, Math.floor(input.height));
  if (width === 0 || height === 0) return [];
  const kind = emptyStateKind(input);
  if (kind === null) return Array.from({ length: height }, () => fitAnsi("", width));

  const body =
    kind === "home"
      ? fitBlock(homeLines(), height, kind)
      : fitBlock(filterLines((input.filter ?? "").trim()), height, kind);
  const top = Math.max(0, Math.floor((height - body.length) / 2));
  const out = Array.from({ length: height }, () => fitAnsi("", width));
  for (let index = 0; index < body.length; index++) {
    const row = top + index;
    if (row < 0 || row >= height) continue;
    out[row] = centered(body[index]!, width);
  }
  return out;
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

/** Footer for empty frames: only keys that work without a selected task. */
export function emptyStateFooter(
  width: number,
  lastRefreshed: Date | string | null,
  kind: EmptyStateKind,
): string {
  const key = (name: string, label: string): string => `${bold(name)} ${dim(label)}`;
  const left =
    kind === "home"
      ? [key("n", "new"), key("/", "filter"), key("h", "help"), key("q", "quit")].join("  ")
      : [key("esc", "clear filter"), key("n", "new"), key("h", "help"), key("q", "quit")].join("  ");
  return joinSides(left, dim(`updated ${formatTimestamp(lastRefreshed)}`), width);
}
