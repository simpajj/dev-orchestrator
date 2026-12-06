/**
 * Pure unified-diff helpers for walkthrough code context.
 *
 * The walkthrough cache stores one patch per changed file; the renderer
 * selects the hunks that overlap the file's cited line range so the reviewer
 * sees the relevant code next to the explanation.
 */

export interface DiffPatch {
  path: string;
  patch: string;
}

function patchPath(section: string[]): string | null {
  for (const line of section) {
    if (line.startsWith("+++ b/")) return line.slice("+++ b/".length).replace(/\t.*$/, "");
  }
  for (const line of section) {
    if (line.startsWith("--- a/")) return line.slice("--- a/".length).replace(/\t.*$/, "");
  }
  const first = section[0] ?? "";
  const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(first);
  return m?.[2] ?? null;
}

/** Split a multi-file `git diff` into per-file patches. */
export function splitDiffPatches(diff: string): DiffPatch[] {
  const out: DiffPatch[] = [];
  let section: string[] | null = null;
  const flush = (): void => {
    if (section === null) return;
    const path = patchPath(section);
    if (path !== null) out.push({ path, patch: section.join("\n") });
    section = null;
  };
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      section = [line];
    } else if (section !== null) {
      section.push(line);
    }
  }
  flush();
  return out;
}

function parseRange(value: string | undefined): { start: number; end: number } | null {
  if (value === undefined) return null;
  const m = /^(\d+)(?:-(\d+))?/.exec(value.trim());
  if (!m) return null;
  const start = Number.parseInt(m[1]!, 10);
  const end = Number.parseInt(m[2] ?? m[1]!, 10);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return start <= end ? { start, end } : { start: end, end: start };
}

interface Hunk {
  header: string;
  lines: string[];
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function parseHunks(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  for (const line of patch.split("\n")) {
    const m = HUNK_RE.exec(line);
    if (m) {
      if (current) hunks.push(current);
      const oldStart = Number.parseInt(m[1]!, 10);
      const oldCount = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
      const newStart = Number.parseInt(m[3]!, 10);
      const newCount = m[4] !== undefined ? Number.parseInt(m[4], 10) : 1;
      current = {
        header: line,
        lines: [line],
        oldStart,
        oldEnd: oldCount > 0 ? oldStart + oldCount - 1 : oldStart,
        newStart,
        newEnd: newCount > 0 ? newStart + newCount - 1 : newStart,
      };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

/**
 * Select hunks overlapping `lineRange` (new-file line numbers). No range
 * selects every hunk. Returns [] when the patch has no hunks (e.g. binary
 * files), and `["(no changed lines in the cited range)"]` when a range was
 * given but no hunk overlaps it.
 */
export function hunksForLineRange(patch: string, lineRange?: string): string[] {
  const hunks = parseHunks(patch);
  if (hunks.length === 0) {
    return /^Binary files /m.test(patch) || /^GIT binary patch/m.test(patch)
      ? ["(binary file change)"]
      : [];
  }
  const range = parseRange(lineRange);
  const overlaps = (start: number, end: number): boolean =>
    start <= range!.end && end >= range!.start;
  const selected =
    range === null
      ? hunks
      : hunks.filter(
          (hunk) => overlaps(hunk.newStart, hunk.newEnd) || overlaps(hunk.oldStart, hunk.oldEnd),
        );
  if (range !== null && selected.length === 0) {
    return ["(no changed lines in the cited range)"];
  }
  return selected.flatMap((hunk) => hunk.lines);
}
