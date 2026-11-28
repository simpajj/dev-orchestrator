/**
 * Language anomaly detection for agent-generated prose.
 *
 * Goal: catch the documented drift failure mode — an agent that starts
 * producing assistant prose substantially in an unexpected language
 * (e.g. Chinese mid-English session) — WITHOUT flagging source code,
 * terminal output, identifiers, or legitimately multilingual content.
 *
 * Design constraints:
 * - Pure function, no LLM classifier in the critical path.
 * - Only ASSISTANT PROSE is ever scanned. Tool results (terminal output,
 *   logs), repository documentation and source files are out of scope by
 *   construction — callers pass assistant text only.
 * - Code is stripped before scanning (fenced blocks, inline code, URLs,
 *   file-path-like tokens) so CJK/Cyrillic inside code samples never trips.
 * - "Substantial" is a ratio + absolute floor: a stray CJK term in English
 *   prose is normal; a mostly-Han response is not.
 * - The expected script set is configurable: `en` maps to Latin; other
 *   expected languages (or explicit `allowedScripts`) extend the set. The
 *   detector never assumes "non-Latin ⇒ Chinese ⇒ invalid" — it flags
 *   scripts OUTSIDE the expected set, whatever they are.
 */

export interface LanguageConfig {
  /** Expected prose language (BCP-47-ish tag; "en" default). */
  expectedLanguage: string;
  /**
   * Explicit script allowlist overriding the language mapping (Unicode
   * script names: "Latin", "Han", "Cyrillic", ...). Absent → derived from
   * expectedLanguage.
   */
  allowedScripts?: string[];
  /** Minimum prose characters before detection applies (noise floor). */
  minProseChars: number;
  /** Fraction of prose characters in unexpected scripts → anomaly. */
  nonLatinRatio: number;
}

export const DEFAULT_LANGUAGE_CONFIG: LanguageConfig = {
  expectedLanguage: "en",
  minProseChars: 80,
  nonLatinRatio: 0.2,
};

/** Unicode script name → detection regexes (word-ish ranges only). */
const SCRIPT_RANGES: Record<string, RegExp> = {
  Latin: /[A-Za-z\u00C0-\u024F]/g,
  Han: /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/g,
  Hiragana: /[\u3040-\u309F]/g,
  Katakana: /[\u30A0-\u30FF]/g,
  Hangul: /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF]/g,
  Cyrillic: /[\u0400-\u04FF]/g,
  Greek: /[\u0370-\u03FF]/g,
  Arabic: /[\u0600-\u06FF]/g,
  Hebrew: /[\u0590-\u05FF]/g,
  Devanagari: /[\u0900-\u097F]/g,
  Thai: /[\u0E00-\u0E7F]/g,
};

/** Language tag → scripts that count as EXPECTED for it. Extensible; the
 *  common cases are covered and unknown tags fall back to Latin-only. */
const LANGUAGE_SCRIPTS: Record<string, string[]> = {
  en: ["Latin"],
  de: ["Latin"],
  fr: ["Latin"],
  es: ["Latin"],
  it: ["Latin"],
  pt: ["Latin"],
  nl: ["Latin"],
  sv: ["Latin"],
  da: ["Latin"],
  no: ["Latin"],
  fi: ["Latin"],
  cs: ["Latin"],
  pl: ["Latin"],
  tr: ["Latin"],
  vi: ["Latin"],
  id: ["Latin"],
  sw: ["Latin"],
  ru: ["Cyrillic", "Latin"],
  uk: ["Cyrillic", "Latin"],
  bg: ["Cyrillic", "Latin"],
  sr: ["Cyrillic", "Latin"],
  el: ["Greek", "Latin"],
  he: ["Hebrew", "Latin"],
  ar: ["Arabic", "Latin"],
  fa: ["Arabic", "Latin"],
  hi: ["Devanagari", "Latin"],
  th: ["Thai", "Latin"],
  ja: ["Han", "Hiragana", "Katakana", "Latin"],
  zh: ["Han", "Latin"],
  ko: ["Hangul", "Latin"],
};

/** Script names that are aliases grouping other scripts (subset logic). */
const SCRIPT_GROUPS: Record<string, string[]> = {
  Japanese: ["Han", "Hiragana", "Katakana"],
};

function expectedScripts(config: LanguageConfig): string[] {
  if (config.allowedScripts && config.allowedScripts.length > 0) {
    return config.allowedScripts.flatMap((s) => [s, ...(SCRIPT_GROUPS[s] ?? [])]);
  }
  const base = config.expectedLanguage.split(/[-_]/)[0]!.toLowerCase();
  return LANGUAGE_SCRIPTS[base] ?? ["Latin"];
}

/**
 * Strip non-prose content: fenced code blocks, inline code spans, URLs,
 * and path/identifier-like tokens. Everything removed here can never
 * trigger an anomaly — that is the point.
 */
export function stripNonProse(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, " ") // fenced blocks (tolerate unterminated)
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ") // inline code
    .replace(/\bhttps?:\/\/\S+/g, " ") // URLs
    .replace(/\b[\w./\\-]+\.[A-Za-z]{1,8}\b/g, " ") // paths/identifiers like src/foo.ts
    .replace(/\b[a-z]+:\/\/\S+/gi, " "); // other schemes
}

function countMatches(text: string, re: RegExp): number {
  const matches = text.match(re);
  return matches ? matches.length : 0;
}

export interface LanguageAssessment {
  anomaly: boolean;
  /** Script → char count over the scanned prose. */
  counts: Record<string, number>;
  /** Ratio of unexpected-script chars among script-assigned chars. */
  unexpectedRatio: number;
  proseChars: number;
  /** Scripts that triggered the anomaly (empty when none). */
  unexpected: string[];
}

/**
 * Assess one assistant prose sample. Conservative by design: short
 * samples never anomaly; unexpected scripts must BOTH clear the absolute
 * floor AND dominate the ratio to count as drift.
 */
export function assessLanguage(text: string, config: LanguageConfig = DEFAULT_LANGUAGE_CONFIG): LanguageAssessment {
  const prose = stripNonProse(text);
  const counts: Record<string, number> = {};
  let total = 0;
  for (const [script, re] of Object.entries(SCRIPT_RANGES)) {
    const n = countMatches(prose, re);
    if (n > 0) {
      counts[script] = n;
      total += n;
    }
  }
  const expected = new Set(expectedScripts(config));
  let unexpectedChars = 0;
  const unexpected: string[] = [];
  for (const [script, n] of Object.entries(counts)) {
    if (!expected.has(script)) {
      unexpectedChars += n;
      unexpected.push(script);
    }
  }
  const unexpectedRatio = total > 0 ? unexpectedChars / total : 0;
  const anomaly =
    prose.length >= config.minProseChars &&
    unexpectedChars >= config.minProseChars &&
    unexpectedRatio >= config.nonLatinRatio;
  return { anomaly, counts, unexpectedRatio, proseChars: prose.length, unexpected };
}
