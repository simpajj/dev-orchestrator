/**
 * Diff-scoped mutation generation.
 *
 * Everything here is pure text processing so the risky part of challenge
 * mode — what gets mutated and in what order — is unit-testable without a
 * repository. The runner applies one mutant at a time in an ephemeral
 * worktree and restores the original line afterwards.
 */

export interface DiffLine {
  file: string;
  /** 1-based line number in the new (post-change) file. */
  line: number;
  text: string;
}

export interface DiffHunkLine {
  kind: "add" | "del" | "context";
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffHunk {
  file: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffHunkLine[];
}

/** One deterministic single-line mutation. */
export interface Mutant {
  id: string;
  file: string;
  /** Repo display name for multi-repo tasks (absent on single-repo). */
  repo?: string;
  /** 1-based line number in the new file. */
  line: number;
  original: string;
  replacement: string;
  description: string;
  /** Higher runs first (security/branching hotspots). */
  priority: number;
}

const TEST_DIR_RE = /(^|\/)(test|tests|testing|__tests__|spec|specs|e2e)(\/|$)/i;
const TEST_FILE_RE =
  /(\.(test|spec|e2e)\.[^/]+$)|((^|\/)(test_|.*_test\.)|(^|\/)test[^/]*\.[^/]+$)/i;

/** True when a repo-relative path is a test file (never mutate test code). */
export function isTestFile(file: string): boolean {
  const normalized = file.replace(/\\/g, "/");
  return TEST_DIR_RE.test(normalized) || TEST_FILE_RE.test(normalized);
}

function stripDiffPrefix(path: string): string {
  const trimmed = path.trim().split("\t")[0] ?? "";
  if (trimmed === "/dev/null") return "";
  if (trimmed.startsWith("b/") || trimmed.startsWith("a/")) return trimmed.slice(2);
  return trimmed;
}

/** Parse a unified diff into hunks. Tolerant of missing `diff --git` lines. */
export function parseDiffHunks(diff: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let file = "";
  let current: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      current = null;
      file = "";
      continue;
    }
    if (raw.startsWith("+++ ")) {
      file = stripDiffPrefix(raw.slice(4));
      current = null;
      continue;
    }
    if (raw.startsWith("--- ")) {
      current = null;
      continue;
    }
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (header) {
      if (!file) {
        current = null;
        continue;
      }
      oldLine = Number.parseInt(header[1]!, 10);
      newLine = Number.parseInt(header[3]!, 10);
      current = {
        file,
        oldStart: oldLine,
        oldCount: header[2] !== undefined ? Number.parseInt(header[2], 10) : 1,
        newStart: newLine,
        newCount: header[4] !== undefined ? Number.parseInt(header[4], 10) : 1,
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (raw.startsWith("\\ No newline at end of file")) continue;
    const marker = raw[0];
    const text = raw.slice(1);
    if (marker === "+") {
      current.lines.push({ kind: "add", text, oldLine: null, newLine });
      newLine++;
    } else if (marker === "-") {
      current.lines.push({ kind: "del", text, oldLine, newLine: null });
      oldLine++;
    } else if (marker === " " || raw === "") {
      current.lines.push({ kind: "context", text, oldLine, newLine });
      oldLine++;
      newLine++;
    }
  }
  return hunks;
}

/** Added lines from the diff, excluding test files and deleted files. */
export function addedLines(diff: string): DiffLine[] {
  const out: DiffLine[] = [];
  for (const hunk of parseDiffHunks(diff)) {
    if (isTestFile(hunk.file)) continue;
    for (const line of hunk.lines) {
      if (line.kind === "add" && line.newLine !== null) {
        out.push({ file: hunk.file, line: line.newLine, text: line.text });
      }
    }
  }
  return out;
}

function isCommentOrImport(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("*/")) return true;
  if (t.startsWith("#") || t.startsWith("--")) return true;
  if (/^import\b/.test(t)) return true;
  if (/^export\s+(?:type\s+)?(?:\*|\{)/.test(t)) return true;
  if (/^from\s+["']/.test(t)) return true;
  if (/^from\s+\S+\s+import\s/.test(t)) return true; // python
  if (/^(?:const|let|var)\s+[\w${}]+\s*=\s*require\s*\(/.test(t)) return true;
  if (/^using\s+[\w{}]/i.test(t)) return true;
  return false;
}

interface LineMutation {
  replacement: string;
  description: string;
}

function replaceFirst(text: string, needle: string, replacement: string): string | null {
  const at = text.indexOf(needle);
  if (at < 0) return null;
  return text.slice(0, at) + replacement + text.slice(at + needle.length);
}

/**
 * All deterministic single-line mutations for one source line. The caller
 * decides which to keep (budget/priority); every replacement is confined to
 * the line so restoring the file is a one-line write.
 */
export function mutationsForLine(text: string): LineMutation[] {
  if (isCommentOrImport(text)) return [];
  const out: LineMutation[] = [];
  const add = (replacement: string | null, description: string): void => {
    if (replacement !== null && replacement !== text) out.push({ replacement, description });
  };

  // Early return/throw guard removal.
  if (/^\s*(?:return|throw)\b/.test(text)) {
    add("", "remove early return/throw guard");
  }

  // Equality / inequality.
  if (text.includes("===")) add(replaceFirst(text, "===", "!=="), "flip === to !==");
  if (text.includes("!==")) add(replaceFirst(text, "!==", "==="), "flip !== to ===");
  if (text.includes("==") && !text.includes("===")) add(replaceFirst(text, "==", "!="), "flip == to !=");
  if (text.includes("!=") && !text.includes("!==")) add(replaceFirst(text, "!=", "=="), "flip != to ==");

  // Boolean composition.
  if (text.includes("&&")) add(replaceFirst(text, "&&", "||"), "flip && to ||");
  if (text.includes("||")) add(replaceFirst(text, "||", "&&"), "flip || to &&");

  // Comparison boundaries (avoid arrow functions: `=>`).
  if (text.includes(">=")) add(replaceFirst(text, ">=", "<"), "flip >= to <");
  if (text.includes("<=")) add(replaceFirst(text, "<=", ">"), "flip <= to >");
  if (/\s>\s/.test(text) && !text.includes(">=") && !text.includes("=>")) {
    add(text.replace(/\s>\s/, " <= "), "flip > to <=");
  }
  if (/\s<\s/.test(text) && !text.includes("<=") && !text.includes("<<")) {
    add(text.replace(/\s<\s/, " >= "), "flip < to >=");
  }

  // Negate a single-line if condition (`if (x) {`, `if (x) doThing()`).
  const ifMatch = /^(\s*)if\s*\((.*)\)(.*)$/.exec(text);
  if (ifMatch) {
    add(`${ifMatch[1]}if (!(${ifMatch[2]}))${ifMatch[3]}`, "negate if condition");
  }

  // Boolean literals (last: noisy but cheap).
  if (/\btrue\b/.test(text)) add(text.replace(/\btrue\b/, "false"), "flip true to false");
  if (/\bfalse\b/.test(text)) add(text.replace(/\bfalse\b/, "true"), "flip false to true");

  return out;
}

/** Security/branching heuristic: higher-priority lines are mutated first. */
export function mutationPriority(file: string, text: string): number {
  let score = 0;
  if (/(auth|permission|tenant|role|admin|session|token|secret|owner|access|policy|acl|scope)/i.test(text)) {
    score += 6;
  }
  if (/(auth|permission|tenant|role|admin|session|token|secret|owner|access|policy|acl|scope)/i.test(file)) {
    score += 4;
  }
  if (/\b(if|else|switch|case|return|throw|guard|assert|valid|check|allow|deny|forbid)\b/.test(text)) {
    score += 3;
  }
  if (/(===|!==|&&|\|\||>=|<=|\s>\s|\s<\s)/.test(text)) score += 2;
  if (/^\s*(?:return|throw)\b/.test(text)) score += 1;
  return score;
}

export interface GenerateMutantsOptions {
  diff: string;
  /** Hard cap; the highest-priority mutants win. Default 25. */
  maxMutants?: number;
}

/**
 * Generate deterministic mutants from added source lines. Ordering is stable:
 * priority (desc), file path, line, then mutation order within the line.
 */
export function generateMutants(options: GenerateMutantsOptions): Mutant[] {
  const budget = options.maxMutants === undefined ? 25 : Math.max(0, Math.floor(options.maxMutants));
  const candidates: Array<{ mutant: Omit<Mutant, "id">; order: number }> = [];
  const seen = new Set<string>();
  let order = 0;
  for (const line of addedLines(options.diff)) {
    if (isCommentOrImport(line.text)) continue;
    const priority = mutationPriority(line.file, line.text);
    for (const mutation of mutationsForLine(line.text)) {
      const key = `${line.file}\0${line.line}\0${mutation.replacement}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        mutant: {
          file: line.file,
          line: line.line,
          original: line.text,
          replacement: mutation.replacement,
          description: mutation.description,
          priority,
        },
        order: order++,
      });
    }
  }
  candidates.sort((a, b) => {
    if (b.mutant.priority !== a.mutant.priority) return b.mutant.priority - a.mutant.priority;
    if (a.mutant.file !== b.mutant.file) return a.mutant.file < b.mutant.file ? -1 : 1;
    if (a.mutant.line !== b.mutant.line) return a.mutant.line - b.mutant.line;
    return a.order - b.order;
  });
  return candidates.slice(0, budget).map(({ mutant }, i) => ({
    ...mutant,
    id: `m${i + 1}-${mutant.file}:${mutant.line}`,
  }));
}

/** Combine mutants from several repos, keeping the global priority order. */
export function capMutants(mutants: readonly Mutant[], budget: number): Mutant[] {
  return [...mutants]
    .sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      if (a.file !== b.file) return a.file < b.file ? -1 : 1;
      if (a.line !== b.line) return a.line - b.line;
      return a.description < b.description ? -1 : a.description > b.description ? 1 : 0;
    })
    .slice(0, Math.max(0, Math.floor(budget)))
    .map((m, i) => ({ ...m, id: `m${i + 1}-${m.file}:${m.line}` }));
}
