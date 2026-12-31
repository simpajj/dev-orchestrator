import { tabForKey, type PreviewTab } from "./view.ts";

/** Commands the dashboard dispatches through the existing CLI. */
export type DashboardCommand =
  | "attach"
  | "merge"
  | "start"
  | "stop"
  | "retry"
  | "clean"
  | "answer"
  | "walkthrough"
  | "plan"
  | "approve"
  | "challenge"
  | "sync-pr";

export interface DashboardKey {
  sequence?: string | undefined;
  name?: string | undefined;
  ctrl?: boolean | undefined;
  shift?: boolean | undefined;
  meta?: boolean | undefined;
}

export type DashboardAction =
  | { type: "quit" }
  | { type: "refresh" }
  | { type: "select"; delta: number }
  | { type: "scroll"; delta: number }
  | { type: "tab"; tab: PreviewTab }
  | { type: "command"; command: DashboardCommand }
  | { type: "review" }
  | { type: "fix"; interactive: boolean }
  | { type: "fix-move"; delta: number }
  | { type: "fix-scroll"; delta: number }
  | { type: "fix-toggle" }
  | { type: "fix-toggle-all" }
  | { type: "fix-commit" }
  | { type: "fix-cancel" }
  | { type: "challenge-fix" }
  | { type: "launcher" }
  | { type: "filter-start" }
  | { type: "filter-input"; text: string }
  | { type: "filter-backspace" }
  | { type: "filter-commit" }
  | { type: "filter-clear" }
  | { type: "notice"; message: string }
  | { type: "ask" }
  | { type: "diff-prefix" }
  | { type: "diff-digit"; digit: number }
  | { type: "diff-commit" }
  | { type: "diff-cancel" }
  | { type: "help-toggle" }
  | { type: "help-close" }
  | { type: "none" };

/** J/K and PageUp/PageDown move a screenful at a time. */
export const PLAN_NOT_READY_NOTICE =
  "Plan actions are available when the selected task is awaiting approval.";
export const APPROVE_NOT_READY_NOTICE =
  "Plan approval is available when the selected task is awaiting approval.";

export const PAGE_SCROLL_LINES = 10;
/** Mouse wheel events are finer-grained than a page. */
export const WHEEL_SCROLL_LINES = 3;

const COMMANDS: Record<string, DashboardCommand> = {
  a: "attach",
  m: "merge",
  r: "retry",
  c: "clean",
  w: "walkthrough",
};

export interface DashboardKeyContext {
  /** Selected task is running/starting, so `s` means stop. */
  taskActive?: boolean;
  /** Selected task is blocked on ask_human, so `A` means answer. */
  taskNeedsInput?: boolean;
  /** Selected task is awaiting plan approval, so `p`/`P` dispatch plan actions. */
  taskAwaitingApproval?: boolean;
  /** The `h` help overlay is open: h/Esc/q dismiss it without quitting. */
  helpOpen?: boolean;
  /** Selected task's latest implementation run is an interactive session. */
  taskInteractive?: boolean;
  /** Latest review produced blocking findings, so `f` can dispatch a fix. */
  taskHasBlockingFindings?: boolean;
  /** Latest challenge verdict is broken/weak_tests, so `f` can fix it. */
  taskChallengeFixable?: boolean;
  /** The review-fix checklist is open; movement/toggle keys belong to it. */
  fixPicker?: boolean;
  /** A `d` prefix is active: digits select a diff, Enter commits. */
  diffPrefix?: boolean;
  /** `/` owns the keyboard: printable keys edit the live filter. */
  filterEditing?: boolean;
  /** A filter is applied; Esc clears it from the normal view. */
  filterActive?: boolean;
}

/**
 * Map a readline keypress to a pure dashboard action. The TTY layer only
 * applies the action; all key semantics live here so they are unit-testable.
 * `s` is context-sensitive: it starts an inactive task and stops an active one.
 */
export function keyToAction(
  key: DashboardKey,
  currentTab: PreviewTab,
  context: DashboardKeyContext = {},
): DashboardAction {
  const sequence = key.sequence ?? "";
  const name = key.name ?? "";

  if (sequence === "\u0003" || (key.ctrl === true && name === "c")) return { type: "quit" };

  // `/` owns the keyboard until Enter (keep) or Esc (clear). Printable keys
  // edit the query live; the TTY layer re-filters on every action.
  if (context.filterEditing === true) {
    if (sequence === "\u001b" || name === "escape") return { type: "filter-clear" };
    if (sequence === "\r" || sequence === "\n" || name === "return" || name === "enter") {
      return { type: "filter-commit" };
    }
    if (name === "backspace" || sequence === "\u007f" || sequence === "\b") {
      return { type: "filter-backspace" };
    }
    if (sequence === "\t" || name === "tab") return { type: "none" };
    if (key.ctrl === true || key.meta === true) return { type: "none" };
    if (sequence !== "" && !sequence.startsWith("\u001b") && name !== "escape") {
      return { type: "filter-input", text: sequence };
    }
    return { type: "none" };
  }

  // The help overlay owns the keyboard until dismissed. `q` closes the
  // overlay instead of quitting fader ui; Ctrl-C above still exits.
  if (context.helpOpen === true) {
    const dismiss =
      sequence === "\u001b" ||
      name === "escape" ||
      sequence === "h" ||
      (name === "h" && !key.ctrl && !key.meta) ||
      sequence === "q" ||
      (name === "q" && !key.ctrl && !key.meta);
    return dismiss ? { type: "help-close" } : { type: "none" };
  }

  // Review-fix checklist: movement and toggles belong to the picker until
  // Enter (dispatch) or Escape/q (cancel).
  if (context.fixPicker === true) {
    if (
      sequence === "\u001b" ||
      name === "escape" ||
      sequence === "q" ||
      (name === "q" && !key.ctrl && !key.meta)
    ) {
      return { type: "fix-cancel" };
    }
    if (sequence === "\r" || sequence === "\n" || name === "return" || name === "enter") {
      return { type: "fix-commit" };
    }
    if (sequence === " " || name === "space") return { type: "fix-toggle" };
    if (sequence === "j" || name === "down") return { type: "fix-move", delta: 1 };
    if (sequence === "k" || name === "up") return { type: "fix-move", delta: -1 };
    if (sequence === "J" || name === "pagedown") {
      return { type: "fix-scroll", delta: PAGE_SCROLL_LINES };
    }
    if (sequence === "K" || name === "pageup") {
      return { type: "fix-scroll", delta: -PAGE_SCROLL_LINES };
    }
    if (!key.ctrl && !key.meta && (sequence === "a" || name === "a")) {
      return { type: "fix-toggle-all" };
    }
    return { type: "none" };
  }

  // `/` starts/focuses the live filter. Esc clears an applied filter once
  // editing has been committed with Enter.
  if (!key.ctrl && !key.meta && (sequence === "/" || name === "/")) {
    return { type: "filter-start" };
  }

  if (sequence === "q" || (name === "q" && !key.ctrl && !key.meta)) return { type: "quit" };
  if (sequence === "h" || (name === "h" && !key.ctrl && !key.meta)) {
    return { type: "help-toggle" };
  }
  if (!key.ctrl && !key.meta && (sequence === "n" || (name === "n" && !key.shift))) {
    return { type: "launcher" };
  }
  if (sequence === "R" || (name === "r" && key.shift === true && !key.ctrl && !key.meta)) {
    return { type: "refresh" };
  }
  if (sequence === "?" || name === "?") return { type: "ask" };
  // `d` prefix: `d1`, `d12`, … toggle one numbered diff; `d` then Enter (or
  // the UI timeout) toggles all. Escape cancels.
  if (context.diffPrefix === true) {
    if (/^[0-9]$/.test(sequence) || /^[0-9]$/.test(name)) {
      return { type: "diff-digit", digit: Number.parseInt(sequence || name, 10) };
    }
    if (sequence === "\r" || sequence === "\n" || name === "return" || name === "enter") {
      return { type: "diff-commit" };
    }
    return { type: "diff-cancel" };
  }
  if ((sequence === "\u001b" || name === "escape") && context.filterActive === true) {
    return { type: "filter-clear" };
  }
  if (!key.ctrl && !key.meta && (sequence === "d" || (name === "d" && !key.shift))) {
    return { type: "diff-prefix" };
  }

  if (sequence === "j" || name === "down") return { type: "select", delta: 1 };
  if (sequence === "k" || name === "up") return { type: "select", delta: -1 };
  if (sequence === "J" || name === "pagedown") return { type: "scroll", delta: PAGE_SCROLL_LINES };
  if (sequence === "K" || name === "pageup") return { type: "scroll", delta: -PAGE_SCROLL_LINES };

  const tabKey = sequence === "\t" || name === "tab" ? "tab" : sequence || name;
  const tab = tabForKey(tabKey, currentTab);
  if (tab) return { type: "tab", tab };

  const char = sequence.length === 1 ? sequence : name.length === 1 ? name : "";
  // Uppercase S pulls PR feedback; lowercase s starts/stops the task.
  if (!key.ctrl && !key.meta && (sequence === "S" || (name === "s" && key.shift === true))) {
    return { type: "command", command: "sync-pr" };
  }
  if (!key.ctrl && !key.meta && char === "s") {
    return { type: "command", command: context.taskActive === true ? "stop" : "start" };
  }
  if (!key.ctrl && !key.meta && char === "p" && key.shift !== true) {
    return context.taskAwaitingApproval === true
      ? { type: "command", command: "plan" }
      : { type: "notice", message: PLAN_NOT_READY_NOTICE };
  }
  if (!key.ctrl && !key.meta && (sequence === "P" || (name === "p" && key.shift === true))) {
    return context.taskAwaitingApproval === true
      ? { type: "command", command: "approve" }
      : { type: "notice", message: APPROVE_NOT_READY_NOTICE };
  }
  if (!key.ctrl && !key.meta && char === "v") {
    return { type: "review" };
  }
  if (!key.ctrl && !key.meta && char === "f") {
    if (context.taskHasBlockingFindings === true) {
      return { type: "fix", interactive: context.taskInteractive === true };
    }
    if (context.taskChallengeFixable === true) return { type: "challenge-fix" };
    return { type: "notice", message: "No blocking review findings — nothing to fix." };
  }
  if (!key.ctrl && !key.meta && char === "x") {
    return { type: "command", command: "challenge" };
  }
  if (!key.ctrl && !key.meta && (sequence === "A" || (name === "a" && key.shift === true))) {
    return context.taskNeedsInput === true
      ? { type: "command", command: "answer" }
      : { type: "none" };
  }
  if (!key.ctrl && !key.meta && char !== "" && COMMANDS[char] !== undefined) {
    return { type: "command", command: COMMANDS[char]! };
  }
  return { type: "none" };
}

export interface SgrMouseEvent {
  type: "wheel-up" | "wheel-down" | "click";
  x: number;
  y: number;
}

const SGR_MOUSE_RE = /^\x1b\[<\d*(?:;\d*(?:;\d*)?)?[Mm]$/;

/**
 * readline's keypress parser splits a mouse report into individual
 * characters: `\x1b[<0;10;5m` arrives as ESC[<, 0, ;, 1, 0, ;, 5, m. The
 * final `m` would dispatch the dashboard's merge binding, and coordinate
 * digits can be any action letter. This filter swallows every keypress that
 * belongs to an SGR or X10 mouse report; the complete report is handled by
 * parseSgrMouseEvents/onMouseData instead.
 */
export class MouseKeypressFilter {
  private sgrBuffer = "";
  private x10Bytes = 0;

  /** True when this keypress is part of a mouse report and must be ignored. */
  shouldIgnore(sequence: string): boolean {
    if (this.x10Bytes > 0) {
      this.x10Bytes--;
      return true;
    }
    if (this.sgrBuffer !== "") {
      this.sgrBuffer += sequence;
      if (SGR_MOUSE_RE.test(this.sgrBuffer) || this.sgrBuffer.length > 32) {
        this.sgrBuffer = "";
      }
      return true;
    }
    // X10 reports are ESC[M followed by exactly three bytes.
    if (sequence.startsWith("\x1b[M")) {
      this.x10Bytes = Math.max(0, 3 - (sequence.length - 3));
      return true;
    }
    if (sequence.startsWith("\x1b[<")) {
      if (!SGR_MOUSE_RE.test(sequence)) this.sgrBuffer = sequence;
      return true;
    }
    return false;
  }
}

export interface SgrMouseParseResult {
  events: SgrMouseEvent[];
  /** Incomplete trailing mouse sequence to prepend to the next chunk. */
  rest: string;
}

const MOUSE_START = "\x1b[<";
const COMPLETE_SGR = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;

function incompleteMousePrefix(input: string): string {
  const start = input.lastIndexOf("\x1b");
  if (start < 0) return "";
  const tail = input.slice(start);
  return /^\x1b(?:\[(?:<(?:\d*(?:;\d*(?:;\d*)?)?)?)?)?$/.test(tail) ? tail : "";
}

/**
 * Parse SGR mouse reports (`\x1b[<b;x;yM`). Wheel up/down and left clicks are
 * exposed; drags and other buttons are ignored. Clicks are used only to
 * select a task row — never to dispatch an action. Incomplete sequences are
 * returned as `rest` so a sequence split across stdin chunks is never
 * dropped.
 */
export function parseSgrMouseEvents(input: string): SgrMouseParseResult {
  const events: SgrMouseEvent[] = [];
  let index = 0;

  while (index < input.length) {
    const start = input.indexOf(MOUSE_START, index);
    if (start < 0) return { events, rest: incompleteMousePrefix(input) };

    const match = COMPLETE_SGR.exec(input.slice(start));
    if (!match) {
      const tail = input.slice(start);
      if (/^\x1b\[<\d*(?:;\d*(?:;\d*)?)?$/.test(tail)) return { events, rest: tail };
      index = start + MOUSE_START.length;
      continue;
    }

    const button = Number.parseInt(match[1]!, 10);
    const x = Number.parseInt(match[2]!, 10);
    const y = Number.parseInt(match[3]!, 10);
    const press = match[4] === "M";
    if (press && (button & 64) !== 0) {
      const wheel = button & 3;
      if (wheel === 0) events.push({ type: "wheel-up", x, y });
      else if (wheel === 1) events.push({ type: "wheel-down", x, y });
    } else if (press && (button & 32) === 0 && (button & 3) === 0) {
      // Left press only (no drag/motion bit); releases (lowercase m) are not
      // actionable. Clicks are harmless selections — never destructive.
      events.push({ type: "click", x, y });
    }
    index = start + match[0].length;
  }

  return { events, rest: "" };
}
