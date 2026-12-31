import type { DashboardCommand } from "./input.ts";
import type { PreviewTab } from "./view.ts";

/**
 * Arguments for the CLI command backing each preview tab. `width` lets the
 * Walkthrough tab wrap its content to the preview pane instead of the
 * terminal width. `diffs` controls collapsed vs expanded diff context.
 */
export function previewArgs(
  tab: PreviewTab,
  slug: string,
  width?: number,
  diffs: "full" | "summary" = "full",
  expandedDiffs: readonly number[] = [],
  collapsedDiffs: readonly number[] = [],
): string[] {
  switch (tab) {
    case "logs":
      return ["logs", slug];
    case "diff":
      return ["diff", slug, "--stat"];
    case "review":
      return ["review", slug];
    case "walkthrough":
      return [
        "walkthrough",
        slug,
        "--cached",
        // The preview captures a pipe, so the child cannot infer a TTY.
        // --color still respects NO_COLOR; it only enables diff/title ANSI.
        "--color",
        "--diffs",
        diffs,
        ...(expandedDiffs.length > 0 ? ["--expand-diffs", expandedDiffs.join(",")] : []),
        ...(collapsedDiffs.length > 0 ? ["--collapse-diffs", collapsedDiffs.join(",")] : []),
        ...(width !== undefined && Number.isFinite(width) && width > 0
          ? ["--width", String(Math.floor(width))]
          : []),
      ];
  }
}

/** Arguments for an action key: always an existing `fader` command + slug. */
export function actionArgs(command: DashboardCommand, slug: string): string[] {
  // `w` is the explicit generate/refresh action for the Walkthrough tab;
  // preview fetches use `--cached` and never launch a model.
  if (command === "walkthrough") return ["walkthrough", slug, "--refresh"];
  if (command === "plan") return ["plan", slug, "--edit"];
  if (command === "challenge") return ["challenge", slug];
  if (command === "sync-pr") return ["sync-pr", slug];
  return [command, slug];
}

/**
 * Arguments for `v`: replace any current/stuck review with a fresh one. This
 * also launches a review for tasks without one, so it works from any state.
 */
export function reviewArgs(slug: string): string[] {
  return ["review", slug, "--restart"];
}

/**
 * Arguments for `f`: dispatch a review-fix pass. Interactive sessions
 * restart the live conversation (`--from-review` seeds the findings);
 * headless tasks re-enter the worker through `fader retry`.
 */
export function fixArgs(
  slug: string,
  interactive: boolean,
  ignore: readonly number[] = [],
): string[] {
  const args = interactive
    ? ["restart", slug, "--from-review"]
    : ["retry", slug, "--from-review"];
  if (ignore.length > 0) args.push("--ignore", ignore.join(","));
  return args;
}

/**
 * Arguments for `f` when the latest challenge verdict is broken/weak_tests
 * and no blocking review findings take precedence.
 */
export function challengeFixArgs(slug: string): string[] {
  return ["retry", slug, "--from-challenge"];
}

/** Arguments for the `?` reviewer-question key. */
export function askArgs(slug: string, question: string): string[] {
  return ["walkthrough", slug, "--ask", question];
}
