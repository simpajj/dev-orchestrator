import {
  accentText,
  bold,
  dim,
  fitAnsi,
  inverse,
  padAnsi,
  truncateAnsi,
  visibleLength,
} from "./ansi.ts";
import {
  launcherAnswers,
  launcherStepLabel,
  selectedProfile,
  type LauncherFormState,
} from "./launcher-form.ts";
import {
  buildLauncherCommands,
  type LauncherProfileOption,
} from "./launcher.ts";

/**
 * Pure in-dashboard rendering for the `n` launcher wizard. The wizard lives
 * entirely in the alternate screen; nothing here reads or writes the TTY.
 */
function field(buffer: string, placeholder: string, width: number): string {
  const max = Math.max(1, width - 4);
  let shown: string;
  if (buffer === "") {
    shown = dim(truncateAnsi(placeholder, Math.max(1, max - 1)));
  } else {
    const chars = Array.from(buffer);
    shown =
      chars.length > max
        ? `…${chars.slice(-(max - 1)).join("")}`
        : buffer;
  }
  return `  ${bold("›")} ${shown}${inverse(" ")}`;
}

function checkbox(on: boolean): string {
  return on ? accentText("[x]", "green") : dim("[ ]");
}

function hint(text: string): string {
  return dim(text);
}

function profileLine(
  profile: LauncherProfileOption,
  index: number,
  selected: boolean,
): string {
  const details = [
    profile.promptSupplied ? "prompt" : "",
    profile.plan ? "plan" : "",
    profile.readOnly ? "read-only" : "",
    profile.params.length > 0
      ? `params: ${profile.params.map((param) => param.name).join(", ")}`
      : "",
  ]
    .filter((part) => part !== "")
    .join(" · ");
  const marker = selected ? "▸" : " ";
  return `${marker} ${index}) ${profile.name}${details === "" ? "" : ` — ${details}`}`;
}

function profileWindow(
  profiles: readonly LauncherProfileOption[],
  selectedIndex: number,
  max: number,
): Array<{ index: number; profile: LauncherProfileOption | null }> {
  const total = profiles.length + 1; // includes none at index 0
  const visible = Math.max(1, max);
  let start = Math.max(0, selectedIndex - Math.floor(visible / 2));
  if (start + visible > total) start = Math.max(0, total - visible);
  const rows: Array<{ index: number; profile: LauncherProfileOption | null }> = [];
  for (let index = start; index < Math.min(total, start + visible); index++) {
    rows.push({ index, profile: index === 0 ? null : profiles[index - 1] ?? null });
  }
  return rows;
}

function confirmLines(state: LauncherFormState): string[] {
  const answers = launcherAnswers(state);
  const profile = selectedProfile(state);
  const lines = [bold("Ready to launch")];
  lines.push(`${dim("mode")}     ${state.mode}`);
  if (answers.issue) lines.push(`${dim("issue")}    ${answers.issue}`);
  if (answers.slug) lines.push(`${dim("slug")}     ${answers.slug}`);
  if (profile) {
    lines.push(`${dim("profile")}  ${profile.name}`);
    const params = Object.entries(state.params);
    if (params.length > 0) {
      lines.push(
        `${dim("params")}   ${params.map(([key, value]) => `${key}=${value}`).join(" ")}`,
      );
    }
  }
  const toggles = [
    answers.plan ? "--plan" : "",
    answers.review ? "--review" : "",
    answers.adversarial ? "--adversarial" : "",
  ].filter((value) => value !== "");
  if (toggles.length > 0) lines.push(`${dim("options")}  ${toggles.join(" ")}`);
  if (answers.prompt && answers.prompt.trim() !== "") {
    lines.push(`${dim("prompt")}   ${answers.prompt.trim()}`);
  }
  lines.push("");
  lines.push(bold("Command"));
  for (const args of buildLauncherCommands(answers)) {
    lines.push(dim(`$ fader ${args.join(" ")}`));
  }
  return lines;
}

/** Styled body lines for the active step; width is the inner box width. */
export function launcherFormBody(state: LauncherFormState, width: number): string[] {
  const inner = Math.max(1, width);
  const lines: string[] = [];
  switch (state.step) {
    case "mode":
      lines.push(bold("How should this task run?"));
      lines.push("");
      lines.push(
        `${accentText("[1]", "cyan")} ${bold("Headless worker")} ${dim("· fader spawn (default)")}`,
      );
      lines.push(
        `${accentText("[2]", "cyan")} ${bold("Interactive session")} ${dim("· fader new + fader start")}`,
      );
      lines.push("");
      lines.push(hint("1/2 or Enter · Esc cancel"));
      break;
    case "issue":
      lines.push(bold("Linear issue ID/URL"));
      lines.push(dim("Optional. Press Enter to use a task slug instead."));
      lines.push("");
      lines.push(field(state.buffer, "ENG-123 or https://linear.app/…", inner));
      lines.push(hint("Enter next · Esc cancel"));
      break;
    case "slug":
      lines.push(bold("Task slug"));
      lines.push(
        dim(
          state.mode === "interactive"
            ? "Required for an interactive session."
            : "Optional when a Linear issue is provided.",
        ),
      );
      lines.push("");
      lines.push(field(state.buffer, "my-task", inner));
      lines.push(hint("Enter next · Esc cancel"));
      break;
    case "profile": {
      lines.push(bold("Workflow profile"));
      lines.push(dim("From ~/.fader/config.json. Choose 0 for none."));
      lines.push("");
      const maxRows = 8;
      const rows = profileWindow(state.profiles, state.profileIndex, maxRows);
      for (const row of rows) {
        const selected = row.index === state.profileIndex;
        if (row.profile === null) {
          lines.push(`${selected ? "▸" : " "} 0) none`);
        } else {
          lines.push(profileLine(row.profile, row.index, selected));
        }
      }
      lines.push("");
      lines.push(hint("j/k move · Enter select · Esc cancel"));
      break;
    }
    case "param": {
      const profile = selectedProfile(state);
      const param = profile?.params[state.paramIndex];
      if (!param) {
        lines.push(bold("Profile parameter"));
        lines.push(dim("This profile has no more parameters."));
        lines.push(hint("Enter continue · Esc cancel"));
        break;
      }
      lines.push(bold(`Param: ${param.name}`));
      if (param.description) lines.push(dim(param.description));
      const detail = [
        param.default !== undefined ? `default: ${param.default}` : "",
        param.required ? "required" : "optional",
      ]
        .filter((part) => part !== "")
        .join(" · ");
      if (detail !== "") lines.push(dim(detail));
      lines.push("");
      lines.push(field(state.buffer, param.default ?? "", inner));
      lines.push(hint("Enter next · Esc cancel"));
      break;
    }
    case "prompt":
      lines.push(bold("Task instructions"));
      lines.push(dim("One line; the worker receives this as its task prompt."));
      lines.push("");
      lines.push(field(state.buffer, "Describe the work…", inner));
      lines.push(hint("Enter next · Esc cancel"));
      break;
    case "options": {
      const profile = selectedProfile(state);
      lines.push(bold("Options"));
      lines.push("");
      lines.push(
        `${checkbox(state.plan)} ${bold("Plan first")} ${dim("--plan")}` +
          (profile?.readOnly ? dim("  (unavailable: read-only profile)") : ""),
      );
      lines.push(`${checkbox(state.review)} ${bold("Run review")} ${dim("--review")}`);
      lines.push(
        `${checkbox(state.adversarial)} ${bold("Adversarial challenge")} ${dim("--adversarial")}`,
      );
      if (profile?.plan) lines.push(dim("  plan is already enabled by this profile"));
      if (profile?.readOnly) lines.push(dim("  adversarial is unavailable for read-only profiles"));
      lines.push("");
      lines.push(hint("1/2/3 toggle · Enter continue · Esc cancel"));
      break;
    }
    case "confirm":
      lines.push(...confirmLines(state));
      lines.push("");
      lines.push(hint("Enter launch · Esc cancel"));
      break;
  }
  if (state.error) {
    lines.push("");
    lines.push(`${accentText(bold("!"), "red")} ${state.error}`);
  }
  return lines;
}

function boxWidthFor(columns: number): number {
  return Math.max(1, Math.min(columns, Math.max(48, Math.floor(columns * 0.8))));
}

/**
 * Centered wizard modal rows. Every returned line is exactly `columns`
 * visible cells, matching the help and activity overlays.
 */
export function launcherOverlayLines(
  state: LauncherFormState,
  columns: number,
  rows: number,
): { top: number; lines: string[] } {
  const cols = Math.max(1, Math.floor(columns));
  const availableRows = Math.max(0, Math.floor(rows));
  if (availableRows === 0) return { top: 0, lines: [] };
  const boxWidth = boxWidthFor(cols);
  const innerWidth = Math.max(0, boxWidth - 4);
  const maxBody = Math.max(0, availableRows - 2);
  const body = launcherFormBody(state, innerWidth);
  const shown = body.slice(0, maxBody);
  if (shown.length < body.length && shown.length > 0) {
    shown[shown.length - 1] = truncateAnsi("… continue", innerWidth);
  }
  const boxHeight = shown.length + 2;
  const top = Math.max(0, Math.floor((availableRows - boxHeight) / 2));
  const left = Math.max(0, Math.floor((cols - boxWidth) / 2));
  const titleLabel = ` New task · ${launcherStepLabel(state.step)} `;
  const title = truncateAnsi(titleLabel, Math.max(0, boxWidth - 3));
  const fill = Math.max(0, boxWidth - 3 - visibleLength(title));
  const box: string[] = [
    `╭─${title}${"─".repeat(fill)}╮`,
    ...shown.map((line) => `│ ${fitAnsi(line, innerWidth)} │`),
    `╰${"─".repeat(Math.max(0, boxWidth - 2))}╯`,
  ].map((line) => padAnsi(truncateAnsi(line, boxWidth), boxWidth));

  const lines = box.map((line) => {
    const right = Math.max(0, cols - left - visibleLength(line));
    return fitAnsi(" ".repeat(left) + line + " ".repeat(right), cols);
  });
  return { top, lines };
}

/** Compose the launcher modal over rendered dashboard rows. */
export function applyLauncherOverlay(
  frame: readonly string[],
  columns: number,
  rows: number,
  state: LauncherFormState,
): string[] {
  const overlay = launcherOverlayLines(state, columns, rows);
  const out = frame.slice(0, rows);
  while (out.length < rows) out.push(fitAnsi("", columns));
  for (let index = 0; index < overlay.lines.length; index++) {
    const row = overlay.top + index;
    if (row < 0 || row >= rows) continue;
    out[row] = overlay.lines[index]!;
  }
  return out;
}
