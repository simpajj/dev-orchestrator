import type { DashboardKey } from "./input.ts";
import {
  validateLauncherAnswers,
  type LauncherAnswers,
  type LauncherMode,
  type LauncherProfileOption,
} from "./launcher.ts";

/**
 * Pure in-dashboard state machine for the `n` guided launcher.
 *
 * The TUI only feeds keypresses into `launcherFormKey` and renders the
 * returned state. All flow transitions, validation and answer assembly live
 * here so the wizard never has to leave the alternate screen.
 */
export type LauncherStep =
  | "mode"
  | "issue"
  | "slug"
  | "profile"
  | "param"
  | "prompt"
  | "options"
  | "confirm";

export interface LauncherFormState {
  step: LauncherStep;
  mode: LauncherMode;
  issue: string;
  slug: string;
  profiles: readonly LauncherProfileOption[];
  /** 0 = none, 1..n = index into profiles. */
  profileIndex: number;
  params: Record<string, string>;
  paramIndex: number;
  prompt: string;
  plan: boolean;
  review: boolean;
  adversarial: boolean;
  /** Current single-line input for the active text step. */
  buffer: string;
  error: string | null;
}

export interface LauncherFormUpdate {
  state: LauncherFormState;
  /** Present when the user confirmed the launch. */
  submit?: LauncherAnswers;
  /** True when Esc / Ctrl-C closed the wizard. */
  cancel?: boolean;
}

export function startLauncher(
  profiles: readonly LauncherProfileOption[],
): LauncherFormState {
  return {
    step: "mode",
    mode: "headless",
    issue: "",
    slug: "",
    profiles: [...profiles],
    profileIndex: 0,
    params: {},
    paramIndex: 0,
    prompt: "",
    plan: false,
    review: false,
    adversarial: false,
    buffer: "",
    error: null,
  };
}

export function selectedProfile(
  state: LauncherFormState,
): LauncherProfileOption | null {
  if (state.profileIndex <= 0) return null;
  return state.profiles[state.profileIndex - 1] ?? null;
}

/** Exact answers the wizard would submit for the current state. */
export function launcherAnswers(state: LauncherFormState): LauncherAnswers {
  if (state.mode === "interactive") {
    return { mode: "interactive", slug: state.slug.trim() };
  }
  const profile = selectedProfile(state);
  return {
    mode: "headless",
    ...(state.issue.trim() !== "" ? { issue: state.issue.trim() } : {}),
    ...(state.slug.trim() !== "" ? { slug: state.slug.trim() } : {}),
    ...(profile !== null
      ? { profile: profile.name, params: { ...state.params } }
      : {}),
    ...(state.prompt.trim() !== "" ? { prompt: state.prompt } : {}),
    plan: state.plan,
    review: state.review,
    adversarial: state.adversarial,
  };
}

function isEnter(key: DashboardKey): boolean {
  const sequence = key.sequence ?? "";
  const name = key.name ?? "";
  return sequence === "\r" || sequence === "\n" || name === "return" || name === "enter";
}


/** Text editing shared by issue/slug/prompt/param steps. */
function textKey(buffer: string, key: DashboardKey): string | null {
  const sequence = key.sequence ?? "";
  const name = key.name ?? "";
  if (name === "backspace" || sequence === "\u007f" || sequence === "\b") {
    return Array.from(buffer).slice(0, -1).join("");
  }
  if (sequence === "\t" || name === "tab") return null;
  if (key.ctrl === true || key.meta === true) return null;
  if (sequence === "" || sequence.startsWith("\u001b")) return null;
  if (name === "escape") return null;
  return `${buffer}${sequence}`;
}

function withBuffer(
  state: LauncherFormState,
  key: DashboardKey,
): LauncherFormUpdate | null {
  const next = textKey(state.buffer, key);
  if (next === null) return null;
  return { state: { ...state, buffer: next, error: null } };
}

function afterSlug(state: LauncherFormState): LauncherFormState {
  if (state.mode === "interactive") {
    return { ...state, step: "confirm", buffer: "", error: null };
  }
  if (state.profiles.length > 0) {
    return {
      ...state,
      step: "profile",
      profileIndex: 0,
      buffer: "",
      error: null,
    };
  }
  return { ...state, step: "prompt", buffer: "", error: null };
}

function afterProfile(state: LauncherFormState): LauncherFormState {
  const profile = selectedProfile(state);
  if (profile?.promptSupplied === true) {
    return { ...state, step: "options", buffer: "", error: null };
  }
  return { ...state, step: "prompt", buffer: "", error: null };
}


/**
 * Apply one keypress. Esc or Ctrl-C cancels the wizard; Enter advances or
 * submits. Text steps accept printable input and Backspace.
 */
export function launcherFormKey(
  state: LauncherFormState,
  key: DashboardKey,
): LauncherFormUpdate {
  const sequence = key.sequence ?? "";
  const name = key.name ?? "";
  if (sequence === "\u0003" || (key.ctrl === true && name === "c")) {
    return { state, cancel: true };
  }
  if (sequence === "\u001b" || name === "escape") {
    return { state, cancel: true };
  }

  switch (state.step) {
    case "mode": {
      if (sequence === "2" || sequence === "i" || sequence === "I") {
        return {
          state: { ...state, mode: "interactive", step: "slug", buffer: "", error: null },
        };
      }
      if (isEnter(key) || sequence === "1" || sequence === "h" || sequence === "H") {
        return {
          state: { ...state, mode: "headless", step: "issue", buffer: "", error: null },
        };
      }
      return { state };
    }
    case "issue": {
      if (isEnter(key)) {
        return {
          state: {
            ...state,
            issue: state.buffer.trim(),
            step: "slug",
            buffer: "",
            error: null,
          },
        };
      }
      return withBuffer(state, key) ?? { state };
    }
    case "slug": {
      if (isEnter(key)) {
        const slug = state.buffer.trim();
        if (state.mode === "interactive" && slug === "") {
          return {
            state: { ...state, error: "A task slug is required for an interactive session." },
          };
        }
        if (state.mode === "headless" && state.issue === "" && slug === "") {
          return {
            state: { ...state, error: "Enter a Linear issue ID/URL or a task slug." },
          };
        }
        return { state: afterSlug({ ...state, slug, error: null }) };
      }
      return withBuffer(state, key) ?? { state };
    }
    case "profile": {
      const last = state.profiles.length;
      if (sequence === "j" || name === "down") {
        return {
          state: { ...state, profileIndex: Math.min(last, state.profileIndex + 1), error: null },
        };
      }
      if (sequence === "k" || name === "up") {
        return {
          state: { ...state, profileIndex: Math.max(0, state.profileIndex - 1), error: null },
        };
      }
      if (/^[0-9]$/.test(sequence)) {
        const index = Number.parseInt(sequence, 10);
        if (index <= last) {
          return { state: { ...state, profileIndex: index, error: null } };
        }
        return { state };
      }
      if (isEnter(key)) {
        const profile = selectedProfile(state);
        if (profile && profile.params.length > 0) {
          return {
            state: {
              ...state,
              step: "param",
              paramIndex: 0,
              buffer: "",
              params: {},
              error: null,
            },
          };
        }
        return { state: afterProfile(state) };
      }
      return { state };
    }
    case "param": {
      const profile = selectedProfile(state);
      const param = profile?.params[state.paramIndex];
      if (!profile || !param) return { state: afterProfile(state) };
      if (!isEnter(key)) return withBuffer(state, key) ?? { state };
      let value = state.buffer.trim();
      if (value === "" && param.default !== undefined) value = param.default;
      if (value === "" && param.required) {
        return {
          state: {
            ...state,
            error: `${param.name} is required — ${param.description ?? "enter a value"}.`,
          },
        };
      }
      const params = { ...state.params, [param.name]: value };
      const nextIndex = state.paramIndex + 1;
      if (nextIndex < profile.params.length) {
        return {
          state: {
            ...state,
            params,
            paramIndex: nextIndex,
            buffer: "",
            error: null,
          },
        };
      }
      return { state: afterProfile({ ...state, params, paramIndex: nextIndex, buffer: "", error: null }) };
    }
    case "prompt": {
      if (isEnter(key)) {
        if (state.buffer.trim() === "") {
          return {
            state: {
              ...state,
              error: "Task instructions are required unless the profile supplies a prompt.",
            },
          };
        }
        return {
          state: {
            ...state,
            prompt: state.buffer,
            step: "options",
            buffer: "",
            error: null,
          },
        };
      }
      return withBuffer(state, key) ?? { state };
    }
    case "options": {
      const profile = selectedProfile(state);
      const readOnly = profile?.readOnly === true;
      const planUnavailable = readOnly;
      const adversarialUnavailable = state.plan || profile?.plan === true || readOnly;
      if (sequence === "1" && !planUnavailable) {
        const plan = !state.plan;
        return {
          state: {
            ...state,
            plan,
            adversarial: plan ? false : state.adversarial,
            error: null,
          },
        };
      }
      if (sequence === "2") {
        return { state: { ...state, review: !state.review, error: null } };
      }
      if (sequence === "3" && !adversarialUnavailable) {
        return { state: { ...state, adversarial: !state.adversarial, error: null } };
      }
      if (sequence === "1" && planUnavailable) {
        return { state: { ...state, error: "This profile is read-only; --plan is unavailable." } };
      }
      if (sequence === "3" && adversarialUnavailable) {
        return {
          state: {
            ...state,
            error: "--adversarial requires an implementation run and cannot be combined with plan/read-only.",
          },
        };
      }
      if (isEnter(key)) {
        const answers = launcherAnswers(state);
        const error = validateLauncherAnswers(answers);
        if (error !== null) return { state: { ...state, error } };
        return { state: { ...state, step: "confirm", error: null } };
      }
      return { state };
    }
    case "confirm": {
      if (!isEnter(key)) return { state };
      const answers = launcherAnswers(state);
      const error = validateLauncherAnswers(answers);
      if (error !== null) return { state: { ...state, error } };
      return { state, submit: answers };
    }
  }
}

/** Human label for the current wizard step. */
export function launcherStepLabel(step: LauncherStep): string {
  switch (step) {
    case "mode":
      return "Mode";
    case "issue":
      return "Linear issue";
    case "slug":
      return "Task slug";
    case "profile":
      return "Profile";
    case "param":
      return "Profile param";
    case "prompt":
      return "Instructions";
    case "options":
      return "Options";
    case "confirm":
      return "Confirm";
  }
}
