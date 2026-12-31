/**
 * Pure presentation helpers for the fader ui Walkthrough tab. Generation runs
 * inside the dashboard, so the TTY layer only applies these results.
 */

import { colorEnabled } from "./ansi.ts";
import { renderWalkthrough } from "../walkthrough/render.ts";
import { validatePatches, validateWalkthrough } from "../walkthrough/validate.ts";
import type { WalkthroughData, WalkthroughPatch } from "../walkthrough/types.ts";

export type WalkthroughJsonParse =
  | { ok: true; walkthrough: WalkthroughData; patches: WalkthroughPatch[] }
  | { ok: false; reason: string };

/** Parse the `walkthrough --json` public shape (summary + steps). */
export function parseWalkthroughJson(text: string): WalkthroughJsonParse {
  try {
    const raw = JSON.parse(text) as unknown;
    const parsed = validateWalkthrough(raw);
    if (!parsed.ok) {
      return { ok: false, reason: `invalid walkthrough JSON: ${parsed.reason}` };
    }
    const patches =
      typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? (validatePatches((raw as Record<string, unknown>)["patches"]) ?? [])
        : [];
    return { ok: true, walkthrough: parsed.walkthrough, patches };
  } catch {
    return { ok: false, reason: "invalid walkthrough JSON" };
  }
}

/** Immediate feedback when `w` starts a model pass. */
export function walkthroughProgressLines(slug: string): string[] {
  return [
    `Generating walkthrough for ${slug}…`,
    "",
    "Read-only Pi pass. This can take a minute or more.",
    "The dashboard stays responsive.",
  ];
}

export interface WalkthroughRunPresentation {
  lines: string[];
  error: string | null;
  /** Keep this result on screen while the periodic task refresh runs. */
  hold: boolean;
}

/**
 * Turn a captured `walkthrough --refresh --json` run into preview content.
 * Warnings (fallback output, config diagnostics) are appended and held, so a
 * reviewer can always tell whether the walkthrough came from the model or
 * from the deterministic file-order fallback.
 */
export function walkthroughRunPresentation(
  run: { stdout: string; stderr: string; error: string | null },
  width: number,
  diffMode: "full" | "summary" = "full",
  expandedDiffs: readonly number[] = [],
  collapsedDiffs: readonly number[] = [],
): WalkthroughRunPresentation {
  if (run.error !== null) {
    return { lines: [], error: `fader walkthrough: ${run.error}`, hold: true };
  }

  const parsed = parseWalkthroughJson(run.stdout);
  if (!parsed.ok) {
    const raw = run.stdout
      .replace(/\s+$/, "")
      .split("\n")
      .filter((line) => line !== "");
    return {
      lines: raw,
      error: `fader walkthrough: ${parsed.reason}`,
      hold: true,
    };
  }

  const lines = renderWalkthrough(parsed.walkthrough, {
    width,
    styled: colorEnabled(),
    ...(parsed.patches.length > 0 ? { patches: parsed.patches } : {}),
    diffMode,
    ...(expandedDiffs.length > 0 ? { expandedDiffs } : {}),
    ...(collapsedDiffs.length > 0 ? { collapsedDiffs } : {}),
  });
  const diagnostics = run.stderr
    .replace(/\s+$/, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (diagnostics.length === 0) return { lines, error: null, hold: false };

  if (lines.length > 0) lines.push("");
  for (const line of diagnostics) lines.push(`! ${line}`);
  return { lines, error: null, hold: true };
}
