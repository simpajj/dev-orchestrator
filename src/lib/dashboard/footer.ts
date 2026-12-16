import {
  accentText,
  bold,
  colorEnabled,
  dim,
  fitAnsi,
  inverse,
  truncateAnsi,
  visibleLength,
} from "./ansi.ts";
import { primaryCtaKeys, type TaskCta } from "./cta.ts";

/**
 * Dynamic footer model + renderer. Pure: it consults the resolved CTA and the
 * selected task's state, then returns an ANSI-safe, exactly-width line.
 */
export type FooterKeyState = "normal" | "recommended" | "unavailable";

export interface FooterBinding {
  key: string;
  label?: string;
  state: FooterKeyState;
}

export interface FooterOptions {
  /** Contextual label for `s` (start vs stop). Defaults from the CTA. */
  actionLabel?: string;
}

export type FooterLayout = "full" | "medium" | "compact" | "minimal";

const CORE_NAV: FooterBinding[] = [
  { key: "j/k", label: "select", state: "normal" },
  { key: "1-4", label: "tab", state: "normal" },
];

/** Start/triage keys that work even with zero tasks on screen. */
const CREATE_NAV: FooterBinding[] = [
  { key: "n", label: "new", state: "normal" },
  { key: "/", label: "filter", state: "normal" },
];

/** PR feedback and adversarial verification live next to review actions. */
const REVIEW_TOOLS: FooterBinding[] = [
  { key: "x", label: "challenge", state: "normal" },
  { key: "S", label: "sync", state: "normal" },
];

/**
 * Availability is intentionally conservative: a dimmed key means the action
 * is not a sensible next step for the selected state, not that the CLI would
 * necessarily refuse it. CTA recommendations always remain available.
 */
function availability(
  key: string,
  cta: TaskCta | null,
): FooterKeyState {
  if (cta === null) return "normal";
  switch (key) {
    case "a":
      return cta.id === "merged" ? "unavailable" : "normal";
    case "m":
      return cta.id === "completed" ? "normal" : "unavailable";
    case "s":
      return cta.id === "running" || cta.id === "idle" ? "normal" : "unavailable";
    case "r":
      return cta.id === "recover" || cta.id === "idle" || cta.id === "blocking_findings"
        ? "normal"
        : "unavailable";
    case "f":
      return cta.blockingFindings > 0 || cta.id === "challenge_fix"
        ? "normal"
        : "unavailable";
    case "x":
      return cta.id === "merged" ? "unavailable" : "normal";
    case "c":
      return "normal";
    default:
      return "normal";
  }
}

const BASE_ACTION_KEYS = new Set(["a", "m", "s", "r", "f", "c", "h", "q"]);

function extraLabel(action: { key: string; label: string }): string {
  switch (action.key) {
    case "p":
      return "edit";
    case "P":
      return "approve";
    case "3":
      return "review";
    case "w":
      return "walk";
    default:
      return action.label.toLowerCase();
  }
}

/**
 * CTA recommendations that are not already one of the fixed footer actions
 * (A for input, p/P for plans, 3 for review, w for walkthrough). Keeping
 * them in the bar is what makes the accent-highlight promise visible for
 * every task state.
 */
function ctaExtras(layout: FooterLayout, cta: TaskCta | null): FooterBinding[] {
  if (cta === null) return [];
  const primary = new Set(primaryCtaKeys(cta));
  const withLabels = layout === "full" || layout === "medium";
  return cta.actions
    .filter((action) => primary.has(action.key) && !BASE_ACTION_KEYS.has(action.key))
    .map((action) => ({
      key: action.key,
      ...(withLabels ? { label: extraLabel(action) } : {}),
      state: "normal" as const,
    }));
}

/** All bindings for a layout, before recommended-key emphasis is applied. */
function baseBindings(layout: FooterLayout, cta: TaskCta | null, opts: FooterOptions): FooterBinding[] {
  const action = opts.actionLabel ?? (cta?.id === "running" ? "stop" : "start");
  const actions: FooterBinding[] = [
    { key: "a", label: "attach", state: availability("a", cta) },
    { key: "m", label: "merge", state: availability("m", cta) },
    { key: "s", label: action, state: availability("s", cta) },
    { key: "r", label: "retry", state: availability("r", cta) },
    { key: "f", label: "fix", state: availability("f", cta) },
    { key: "c", label: "clean", state: availability("c", cta) },
  ];
  const tail: FooterBinding[] = [
    { key: "h", label: "help", state: "normal" },
    { key: "q", label: "quit", state: "normal" },
  ];
  const extras = ctaExtras(layout, cta);

  if (layout === "full") {
    return [
      ...CORE_NAV.map((binding) => ({ ...binding })),
      ...CREATE_NAV.map((binding) => ({ ...binding })),
      ...extras,
      ...actions,
      ...REVIEW_TOOLS.map((binding) => ({
        ...binding,
        state: availability(binding.key, cta),
      })),
      ...tail,
    ];
  }
  const nav = CORE_NAV.map((binding) => ({ key: binding.key, state: binding.state }));
  const create = CREATE_NAV.map((binding) => ({ key: binding.key, state: binding.state }));
  const tools = REVIEW_TOOLS.map((binding) => ({
    key: binding.key,
    state: availability(binding.key, cta),
  }));
  if (layout === "medium") {
    return [
      ...nav,
      ...CREATE_NAV.map((binding) => ({ ...binding })),
      ...extras,
      ...actions,
      ...REVIEW_TOOLS.map((binding) => ({ ...binding, state: availability(binding.key, cta) })),
      ...tail,
    ];
  }
  if (layout === "compact") {
    return [
      ...nav,
      ...create,
      ...extras,
      ...actions.map((binding) => ({ key: binding.key, state: binding.state })),
      ...tools,
      ...tail,
    ];
  }
  return [
    ...nav,
    ...create,
    ...extras.map((binding) => ({ key: binding.key, state: binding.state })),
    ...actions.map((binding) => ({ key: binding.key, state: binding.state })),
    ...tools,
    // Keep help/quit readable even when every action is reduced to its key.
    ...tail,
  ];
}

/** Apply the CTA's 1-2 primary recommendations to a layout. */
function emphasize(bindings: FooterBinding[], cta: TaskCta | null): FooterBinding[] {
  if (cta === null) return bindings;
  const keys = new Set(primaryCtaKeys(cta));
  return bindings.map((binding) =>
    keys.has(binding.key) && binding.state !== "unavailable"
      ? { ...binding, state: "recommended" }
      : binding,
  );
}

export interface FooterLayoutCandidate {
  layout: FooterLayout;
  separator: string;
  bindings: FooterBinding[];
}

/** Responsive candidates from richest to most compact. */
export function footerCandidates(
  cta: TaskCta | null,
  opts: FooterOptions = {},
): FooterLayoutCandidate[] {
  return [
    { layout: "full", separator: "  ", bindings: emphasize(baseBindings("full", cta, opts), cta) },
    { layout: "medium", separator: "  ", bindings: emphasize(baseBindings("medium", cta, opts), cta) },
    { layout: "compact", separator: "  ", bindings: emphasize(baseBindings("compact", cta, opts), cta) },
    { layout: "minimal", separator: " ", bindings: emphasize(baseBindings("minimal", cta, opts), cta) },
  ];
}

/** The dynamic bindings used by the selected layout (test-friendly). */
export function footerBindings(cta: TaskCta | null, opts: FooterOptions = {}): FooterBinding[] {
  return footerCandidates(cta, opts)[0]!.bindings;
}

function keyText(binding: FooterBinding, cta: TaskCta | null): string {
  if (binding.state === "unavailable") return dim(binding.key);
  if (binding.state === "recommended") {
    if (!colorEnabled()) return inverse(bold(binding.key));
    const tone = cta?.accent ?? "cyan";
    return accentText(bold(binding.key), tone);
  }
  return bold(binding.key);
}

function bindingText(binding: FooterBinding, cta: TaskCta | null): string {
  const key = keyText(binding, cta);
  if (binding.label === undefined) return key;
  return `${key} ${dim(binding.label)}`;
}

/** Visible width of a candidate, ignoring ANSI sequences. */
export function footerPlainWidth(candidate: FooterLayoutCandidate): number {
  return (
    candidate.bindings.reduce(
      (sum, binding) =>
        sum +
        visibleLength(binding.key) +
        (binding.label === undefined ? 0 : 1 + visibleLength(binding.label)),
      0,
    ) +
    candidate.separator.length * Math.max(0, candidate.bindings.length - 1)
  );
}

/** Local HH:MM:SS timestamp for the footer. */
export function formatTimestamp(value: Date | string | null): string {
  if (value === null) return "--:--:--";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return date.toTimeString().slice(0, 8);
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

/**
 * Footer bar: scannable navigation, primary actions, help, quit, and a dim
 * updated timestamp on the right. Recommended keys are accent-highlighted
 * and unavailable ones are dimmed.
 */
export function renderFooterBar(
  width: number,
  lastRefreshed: Date | string | null,
  cta: TaskCta | null,
  opts: FooterOptions = {},
): string {
  if (width <= 0) return "";
  const right = dim(`updated ${formatTimestamp(lastRefreshed)}`);
  const candidates = footerCandidates(cta, opts);
  const chosen =
    candidates.find((candidate) => footerPlainWidth(candidate) + visibleLength(right) + 1 <= width) ??
    candidates[candidates.length - 1]!;
  const left = chosen.bindings
    .map((binding) => bindingText(binding, cta))
    .join(chosen.separator);
  return joinSides(left, right, width);
}
