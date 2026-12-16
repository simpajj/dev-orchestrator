import type { DashboardKey } from "./input.ts";
import { modalInputLine, type ModalContent } from "./modal.ts";

/**
 * Pure one-line text prompt used by `?` (reviewer question) and `A`
 * (answer a waiting worker). Keeping it in a modal means the dashboard never
 * hands the terminal over for a simple input.
 */
export interface TextPromptState {
  title: string;
  label: string;
  /** Extra context shown above the input (question, numbered options, …). */
  detail: string[];
  buffer: string;
  error: string | null;
}

export interface TextPromptUpdate {
  state: TextPromptState;
  /** Present when Enter submitted a non-empty value. */
  submit?: string;
  cancel?: boolean;
}

export function startTextPrompt(
  title: string,
  label: string,
  detail: string[] = [],
): TextPromptState {
  return { title, detail: [...detail], label, buffer: "", error: null };
}

function enter(key: DashboardKey): boolean {
  const sequence = key.sequence ?? "";
  const name = key.name ?? "";
  return sequence === "\r" || sequence === "\n" || name === "return" || name === "enter";
}

export function textPromptKey(
  state: TextPromptState,
  key: DashboardKey,
): TextPromptUpdate {
  const sequence = key.sequence ?? "";
  const name = key.name ?? "";
  if (
    sequence === "\u0003" ||
    (key.ctrl === true && name === "c") ||
    sequence === "\u001b" ||
    name === "escape"
  ) {
    return { state, cancel: true };
  }
  if (enter(key)) {
    const value = state.buffer.trim();
    if (value === "") {
      return { state: { ...state, error: "Enter a value before continuing." } };
    }
    return { state: { ...state, buffer: value, error: null }, submit: value };
  }
  if (name === "backspace" || sequence === "\u007f" || sequence === "\b") {
    return {
      state: {
        ...state,
        buffer: Array.from(state.buffer).slice(0, -1).join(""),
        error: null,
      },
    };
  }
  if (sequence === "\t" || name === "tab") return { state };
  if (key.ctrl === true || key.meta === true) return { state };
  if (sequence === "" || sequence.startsWith("\u001b")) return { state };
  return { state: { ...state, buffer: `${state.buffer}${sequence}`, error: null } };
}

export function textPromptContent(
  state: TextPromptState,
  width = 60,
): ModalContent {
  const body = [
    ...state.detail,
    ...(state.detail.length > 0 ? [""] : []),
    state.label,
    "",
    modalInputLine(state.buffer, "Type here…", Math.max(1, width)),
  ];
  if (state.error !== null) body.push("", `! ${state.error}`);
  return {
    title: state.title,
    body,
    hint: "Enter submit · Esc cancel",
    badge: "INPUT",
    tone: "cyan",
  };
}
