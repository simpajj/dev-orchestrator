import { bold, fitAnsi, padAnsi, truncateAnsi, visibleLength } from "./ansi.ts";

/**
 * Grouped `h` help overlay. Pure content + pure centered rendering; the TTY
 * layer only flips a boolean and redraws.
 */
export interface HelpEntry {
  keys: string;
  description: string;
}

export interface HelpSection {
  title: string;
  entries: HelpEntry[];
}

export const HELP_SECTIONS: HelpSection[] = [
  {
    title: "Navigation",
    entries: [
      { keys: "j/k, ↑/↓", description: "Move task selection" },
      { keys: "J/K, PgUp/PgDn", description: "Scroll the preview pane" },
      { keys: "1/2/3/4, Tab", description: "Switch preview tab" },
      { keys: "h, R", description: "Toggle help / force refresh" },
      { keys: "q, Ctrl-C", description: "Quit dev ui" },
    ],
  },
  {
    title: "Task Actions",
    entries: [
      { keys: "a", description: "Attach to the task session" },
      { keys: "m", description: "Merge the completed task" },
      { keys: "s", description: "Start the task, or stop it while running" },
      { keys: "r", description: "Retry a failed, stalled or interrupted run" },
      { keys: "c", description: "Clean the task, worktree and branch" },
    ],
  },
  {
    title: "Review & Walkthrough",
    entries: [
      { keys: "v", description: "Restart the review and open Review" },
      { keys: "f", description: "Fix blocking/minor review findings" },
      { keys: "w", description: "Generate or refresh the walkthrough" },
      { keys: "d, d<N>", description: "Toggle all / one numbered diff" },
      { keys: "?", description: "Ask a cited question about the task" },
    ],
  },
  {
    title: "Plan & Input",
    entries: [
      { keys: "p, P", description: "Edit / approve plan (awaiting approval)" },
      { keys: "A", description: "Answer a worker waiting for input" },
      { keys: "Esc", description: "Close help or cancel a checklist" },
    ],
  },
];

export interface HelpOverlayOptions {
  /** Maximum box width; defaults to the terminal width minus margins. */
  maxWidth?: number;
}

const BOX_PADDING = 2;

function keyColumnWidth(): number {
  return Math.max(...HELP_SECTIONS.flatMap((section) => section.entries.map((entry) => entry.keys.length)));
}

/** Body lines inside the overlay box (headings + key/description rows). */
export function helpBodyLines(): string[] {
  const keyWidth = keyColumnWidth();
  const lines: string[] = [];
  for (const section of HELP_SECTIONS) {
    lines.push(bold(section.title));
    for (const entry of section.entries) {
      lines.push(`  ${padAnsi(entry.keys, keyWidth)}  ${entry.description}`);
    }
  }
  return lines;
}

/**
 * Render the complete overlay as full-width terminal rows. Rows outside the
 * box are left alone by applyHelpOverlay; rows covered by the modal become
 * opaque spaces plus the centered box so underlying content cannot bleed
 * through.
 */
export function helpOverlayLines(
  columns: number,
  rows: number,
  opts: HelpOverlayOptions = {},
): { top: number; lines: string[] } {
  const cols = Math.max(1, Math.floor(columns));
  const availableRows = Math.max(0, Math.floor(rows));
  const body = helpBodyLines();
  const widestBody = Math.max(0, ...body.map((line) => visibleLength(line)));
  const wantedWidth = Math.max(44, widestBody + BOX_PADDING * 2 + 2);
  const boxWidth = Math.max(1, Math.min(opts.maxWidth ?? cols - 2, cols, wantedWidth));
  const maxBodyLines = Math.max(0, availableRows - 2);
  const shownBody = body.slice(0, maxBodyLines);
  if (shownBody.length < body.length && shownBody.length > 0) {
    shownBody[shownBody.length - 1] = truncateAnsi("… more keybindings", boxWidth - BOX_PADDING * 2);
  }
  const boxHeight = shownBody.length + 2;
  const top = Math.max(0, Math.floor((availableRows - boxHeight) / 2));
  const left = Math.max(0, Math.floor((cols - boxWidth) / 2));

  const title = " Help ";
  const titleVisible = Math.min(visibleLength(title), Math.max(0, boxWidth - 3));
  const topLabel = truncateAnsi(title, titleVisible);
  const fill = Math.max(0, boxWidth - 3 - visibleLength(topLabel));
  const innerWidth = Math.max(0, boxWidth - 4);

  const box: string[] = [
    `╭─${topLabel}${"─".repeat(fill)}╮`,
    ...shownBody.map((line) => `│ ${fitAnsi(line, innerWidth)} │`),
    `╰${"─".repeat(Math.max(0, boxWidth - 2))}╯`,
  ].map((line) => padAnsi(truncateAnsi(line, boxWidth), boxWidth));

  const lines = box.map((line) => {
    const right = Math.max(0, cols - left - visibleLength(line));
    return fitAnsi(" ".repeat(left) + line + " ".repeat(right), cols);
  });
  return { top, lines };
}

/**
 * Compose the overlay over rendered dashboard rows. Every returned row keeps
 * exactly `columns` visible cells.
 */
export function applyHelpOverlay(
  frame: readonly string[],
  columns: number,
  rows: number,
  opts: HelpOverlayOptions = {},
): string[] {
  const overlay = helpOverlayLines(columns, rows, opts);
  const out = frame.slice(0, rows);
  while (out.length < rows) out.push(fitAnsi("", columns));
  for (let index = 0; index < overlay.lines.length; index++) {
    const row = overlay.top + index;
    if (row < 0 || row >= rows) continue;
    out[row] = overlay.lines[index]!;
  }
  return out;
}
