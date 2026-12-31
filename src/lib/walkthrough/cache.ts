import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { projectDir } from "../state.ts";
import type { WalkthroughCacheEntry } from "./types.ts";
import { validatePatches, validateWalkthrough } from "./validate.ts";

export const WALKTHROUGH_CACHE_VERSION = 1;

/** Per-project walkthrough cache (~/.fader/projects/<repo-key>/walkthroughs). */
export function walkthroughsDir(repoRoot: string): string {
  return join(projectDir(repoRoot), "walkthroughs");
}

/** Cached walkthrough for one task. */
export function walkthroughCachePath(repoRoot: string, taskId: string): string {
  return join(walkthroughsDir(repoRoot), `${taskId}.json`);
}

/**
 * Cache key for the current commits. One repo uses its HEAD SHA directly;
 * multi-repo tasks combine every repo's SHA, so a commit in any repo
 * invalidates the walkthrough.
 */
export function walkthroughHeadKey(
  heads: ReadonlyArray<{ repoRoot: string; sha: string | null }>,
): string {
  const entries = [...heads]
    .map((h) => ({ repoRoot: h.repoRoot, sha: h.sha ?? "unborn" }))
    .sort((a, b) => a.repoRoot.localeCompare(b.repoRoot));
  if (entries.length === 0) return "unborn";
  if (entries.length === 1) return entries[0]!.sha;
  return entries.map((h) => `${h.repoRoot}=${h.sha}`).join("|");
}

/** Human-friendly short form of a composite head key. */
export function shortHeadKey(head: string): string {
  if (/^[0-9a-f]{40}$/i.test(head)) return head.slice(0, 12);
  // Multi-repo keys are "<repoRoot>=<sha>|<repoRoot>=<sha>". Show the SHAs,
  // never the absolute paths (the old truncation looked like a path).
  const shas = head
    .split("|")
    .map((part) => (part.includes("=") ? part.slice(part.lastIndexOf("=") + 1) : part));
  if (shas.length > 0 && shas.every((sha) => /^[0-9a-f]{40}$/i.test(sha))) {
    return shas.map((sha) => sha.slice(0, 12)).join("+");
  }
  if (head.length <= 24) return head;
  return `${head.slice(0, 21)}…`;
}

export type WalkthroughCacheRead =
  | { status: "missing" }
  | { status: "invalid"; reason: string }
  | { status: "stale"; entry: WalkthroughCacheEntry }
  | { status: "hit"; entry: WalkthroughCacheEntry };

function parseCacheEntry(value: unknown): WalkthroughCacheEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj["version"] !== WALKTHROUGH_CACHE_VERSION) return null;
  if (typeof obj["taskId"] !== "string" || obj["taskId"] === "") return null;
  if (typeof obj["head"] !== "string" || obj["head"] === "") return null;
  if (typeof obj["generatedAt"] !== "string" || obj["generatedAt"] === "") return null;
  const parsed = validateWalkthrough(value);
  if (!parsed.ok) return null;
  const model = typeof obj["model"] === "string" && obj["model"] !== "" ? obj["model"] : undefined;
  const patches = validatePatches(obj["patches"]);
  return {
    version: WALKTHROUGH_CACHE_VERSION,
    taskId: obj["taskId"],
    head: obj["head"],
    generatedAt: obj["generatedAt"],
    summary: parsed.walkthrough.summary,
    steps: parsed.walkthrough.steps,
    ...(model !== undefined ? { model } : {}),
    ...(patches !== null ? { patches } : {}),
  };
}

/**
 * Read a cached walkthrough and compare it with the current HEAD key.
 * Corrupt or schema-invalid files are reported, never thrown.
 */
export function readWalkthroughCache(
  file: string,
  currentHead: string,
  expectedTaskId?: string,
): WalkthroughCacheRead {
  if (!existsSync(file)) return { status: "missing" };
  let parsed: WalkthroughCacheEntry | null;
  try {
    parsed = parseCacheEntry(JSON.parse(readFileSync(file, "utf8")) as unknown);
  } catch {
    return { status: "invalid", reason: "cached walkthrough is not valid JSON" };
  }
  if (parsed === null) {
    return { status: "invalid", reason: "cached walkthrough does not match the schema" };
  }
  if (expectedTaskId !== undefined && parsed.taskId !== expectedTaskId) {
    return { status: "invalid", reason: "cached walkthrough belongs to another task" };
  }
  if (parsed.head !== currentHead) return { status: "stale", entry: parsed };
  return { status: "hit", entry: parsed };
}

/** Persist a walkthrough atomically (write-temp then rename). */
export function writeWalkthroughCache(file: string, entry: WalkthroughCacheEntry): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(entry, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}
