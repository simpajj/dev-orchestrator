import type {
  WalkthroughData,
  WalkthroughFile,
  WalkthroughPatch,
  WalkthroughStep,
} from "./types.ts";

/** Validation outcomes never throw; callers choose their fallback. */
export type WalkthroughParse =
  | { ok: true; walkthrough: WalkthroughData }
  | { ok: false; reason: string };

/** Limits keep a model response from flooding the terminal or the cache. */
export const WALKTHROUGH_LIMITS = {
  summary: 1_500,
  steps: 40,
  title: 200,
  why: 1_500,
  filesPerStep: 100,
  path: 500,
  lineRange: 80,
  notes: 800,
  riskCallout: 600,
  patches: 1_000,
  patchPath: 1_000,
  patchChars: 500_000,
} as const;

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function limitedString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = oneLine(value);
  return text.length > 0 && text.length <= max ? text : null;
}

/** Extract one JSON object, tolerating fences and surrounding prose. */
export function extractJsonObject(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced?.[1] ?? text).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(body.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

/** Validate the walkthrough schema. Unknown fields are ignored. */
export function validateWalkthrough(value: unknown): WalkthroughParse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "expected one JSON object" };
  }
  const obj = value as Record<string, unknown>;
  const summary = limitedString(obj["summary"], WALKTHROUGH_LIMITS.summary);
  if (!summary) return { ok: false, reason: "summary must be a non-empty string" };

  const stepsRaw = obj["steps"];
  if (!Array.isArray(stepsRaw) || stepsRaw.length > WALKTHROUGH_LIMITS.steps) {
    return {
      ok: false,
      reason: `steps must be an array (max ${WALKTHROUGH_LIMITS.steps})`,
    };
  }

  const steps: WalkthroughStep[] = [];
  for (const item of stepsRaw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { ok: false, reason: "invalid step entry" };
    }
    const step = item as Record<string, unknown>;
    const title = limitedString(step["title"], WALKTHROUGH_LIMITS.title);
    const why = limitedString(step["why"], WALKTHROUGH_LIMITS.why);
    if (!title || !why) {
      return { ok: false, reason: "step is missing a valid title or why" };
    }
    const filesRaw = step["files"];
    if (
      !Array.isArray(filesRaw) ||
      filesRaw.length === 0 ||
      filesRaw.length > WALKTHROUGH_LIMITS.filesPerStep
    ) {
      return { ok: false, reason: "step files must be a non-empty array" };
    }
    const files: WalkthroughFile[] = [];
    for (const fileItem of filesRaw) {
      if (typeof fileItem !== "object" || fileItem === null || Array.isArray(fileItem)) {
        return { ok: false, reason: "invalid file entry" };
      }
      const file = fileItem as Record<string, unknown>;
      const path = limitedString(file["path"], WALKTHROUGH_LIMITS.path);
      const notes = limitedString(file["notes"], WALKTHROUGH_LIMITS.notes);
      if (!path || !notes) {
        return { ok: false, reason: "file is missing a valid path or notes" };
      }
      const rawRange = file["lineRange"];
      let lineRange: string | undefined;
      if (rawRange !== undefined) {
        const range = limitedString(rawRange, WALKTHROUGH_LIMITS.lineRange);
        if (!range) return { ok: false, reason: "invalid file lineRange" };
        lineRange = range;
      }
      files.push({
        path,
        ...(lineRange !== undefined ? { lineRange } : {}),
        notes,
      });
    }

    const rawRisk = step["riskCallout"];
    let riskCallout: string | undefined;
    if (rawRisk !== undefined) {
      const risk = limitedString(rawRisk, WALKTHROUGH_LIMITS.riskCallout);
      if (!risk) return { ok: false, reason: "invalid riskCallout" };
      riskCallout = risk;
    }
    steps.push({
      title,
      why,
      files,
      ...(riskCallout !== undefined ? { riskCallout } : {}),
    });
  }

  return { ok: true, walkthrough: { summary, steps } };
}

/**
 * Validate cached/captured diff patches. Invalid patches are ignored (the
 * walkthrough itself remains usable) — never thrown.
 */
export function validatePatches(value: unknown): WalkthroughPatch[] | null {
  if (!Array.isArray(value) || value.length > WALKTHROUGH_LIMITS.patches) return null;
  const out: WalkthroughPatch[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    const path = limitedString(obj["path"], WALKTHROUGH_LIMITS.patchPath);
    const patch = typeof obj["patch"] === "string" ? obj["patch"] : null;
    if (!path || patch === null || patch === "" || patch.length > WALKTHROUGH_LIMITS.patchChars) {
      return null;
    }
    out.push({ path, patch });
  }
  return out;
}

/** Parse model output into the walkthrough shape. */
export function parseWalkthroughOutput(text: string): WalkthroughParse {
  const raw = extractJsonObject(text);
  if (raw === undefined) return { ok: false, reason: "no JSON object found" };
  return validateWalkthrough(raw);
}

/**
 * Deterministic fallback: list changed files in path order. Used when the
 * model pass fails or its output does not satisfy the schema. The result is
 * still structured, so the terminal renderer and --json stay identical.
 */
export function fallbackWalkthrough(files: readonly string[], reason?: string): WalkthroughData {
  const unique = [...new Set(files.map((f) => f.trim()).filter((f) => f !== ""))].sort();
  if (unique.length === 0) return emptyWalkthrough();
  const detail = reason
    ? `Semantic grouping failed: ${oneLine(reason).slice(0, 300)}.`
    : "Semantic grouping was unavailable.";
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += WALKTHROUGH_LIMITS.filesPerStep) {
    chunks.push(unique.slice(i, i + WALKTHROUGH_LIMITS.filesPerStep));
  }
  return {
    summary: `${detail} This walkthrough lists the changed files in path order.`,
    steps: chunks.map((chunk, index) => ({
      title: chunks.length > 1 ? `Changed files (${index + 1}/${chunks.length})` : "Changed files",
      why: "Read each diff before the semantic review. File order is mechanical, not logical.",
      files: chunk.map((path) => ({ path, notes: "Changed in this task." })),
    })),
  };
}

/** No changes against the base: a valid walkthrough with no steps. */
export function emptyWalkthrough(): WalkthroughData {
  return { summary: "No changes against the task base yet.", steps: [] };
}
