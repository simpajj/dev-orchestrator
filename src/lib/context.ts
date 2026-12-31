import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expandTilde } from "./git.ts";

/**
 * Read-only context directories. Injected into agent launches as a
 * system-prompt appendix (reference material the agent may read but never
 * modify). Managed via `fader start/spawn --context a:b` and
 * `fader edit --add-context/--rm-context`; persisted on the task and applied
 * at every (re)launch.
 */

/** Parse a colon-separated context list into absolute, tilde-expanded paths. */
export function parseContextList(value: string): string[] {
  return value
    .split(":")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => resolve(expandTilde(p)));
}

/** Normalize one dir for storage/dedupe: absolute, tilde-expanded, no trailing slash. */
function normalizeDir(p: string): string {
  return resolve(expandTilde(p)).replace(/\/+$/, "") || "/";
}

/** Throws listing every dir that does not exist (fail loud, never silent). */
export function validateContextDirs(dirs: string[]): void {
  const missing = dirs.filter((d) => !existsSync(d));
  if (missing.length > 0) {
    throw new Error(`context path(s) do not exist: ${missing.join(", ")}`);
  }
}

/** Union of existing + added, deduped, order-stable (existing first). */
export function addContextDirs(existing: string[] | undefined, added: string[]): string[] {
  const out = [...(existing ?? [])];
  for (const d of added.map(normalizeDir)) {
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

/** Remove by normalized match; missing entries are ignored (idempotent). */
export function removeContextDirs(existing: string[] | undefined, removed: string[]): string[] {
  const rm = new Set(removed.map(normalizeDir));
  return (existing ?? []).filter((d) => !rm.has(normalizeDir(d)));
}

/**
 * The agent-facing appendix describing context dirs. Same contract as the
 * single-dir note `fader spawn` has always injected: read-only reference;
 * changes there are owned by another task.
 */
export function contextDocument(dirs: string[]): string {
  if (dirs.length === 0) return "";
  const list = dirs.map((d) => `- ${d}`).join("\n");
  const plural = dirs.length > 1 ? "directories" : "directory";
  return (

    `---\n\nRelated work in progress (context only): the ${plural} below ` +
    `contain sibling changes this task depends on. You may READ files there ` +
    `to understand interfaces and behavior, but you must NOT modify anything ` +
    `under them — changes there are owned by another task.\n\n${list}\n`
  );
}

/** Write the context doc into a run dir; returns its path (undefined when no dirs). */
export function writeContextDoc(runDir: string, dirs: string[] | undefined): string | undefined {
  const doc = contextDocument(dirs ?? []);
  if (!doc) return undefined;
  const path = join(runDir, "context.md");
  writeFileSync(path, doc);
  return path;
}
