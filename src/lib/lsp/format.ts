/**
 * Model-facing formatting for LSP results.
 *
 * The language server speaks verbose LSP objects; agents need compact
 * `path:line:col` evidence with deterministic caps so a symbol with
 * hundreds of references cannot flood the context window.
 */
import { basename, isAbsolute, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { LspPosition } from "./position.ts";

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspLocationLink {
  targetUri: string;
  targetRange: LspRange;
  targetSelectionRange?: LspRange;
}

export type DefinitionResult = LspLocation | LspLocationLink | LspLocation[] | LspLocationLink[] | null | undefined;

export interface LspDiagnostic {
  range: LspRange;
  severity?: number;
  code?: string | number;
  source?: string;
  message: string;
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: LspRange;
  children?: LspDocumentSymbol[];
}

export interface LspSymbolInformation {
  name: string;
  kind: number;
  location: LspLocation;
  containerName?: string;
}

export interface LspHover {
  contents?: unknown;
}

/** Default cap for references — enough to be useful, small enough to read. */
export const DEFAULT_REFERENCE_CAP = 50;

const SYMBOL_KINDS: Record<number, string> = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  15: "string",
  16: "number",
  17: "boolean",
  18: "array",
  19: "object",
  20: "key",
  21: "null",
  22: "enum member",
  23: "struct",
  24: "event",
  25: "operator",
  26: "type parameter",
};

const SEVERITIES: Record<number, string> = {
  1: "error",
  2: "warning",
  3: "information",
  4: "hint",
};

/** `file://` URI → workspace-relative path (fallback: absolute / raw URI). */
export function displayPath(uri: string, cwd: string): string {
  let abs: string;
  try {
    abs = fileURLToPath(uri);
  } catch {
    return uri;
  }
  const rel = relative(cwd, abs);
  if (rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
  return abs || basename(abs);
}

function lineOf(position: LspPosition | undefined): string {
  return position ? `${position.line + 1}:${position.character + 1}` : "?";
}

export function formatLocation(location: LspLocation, cwd: string): string {
  return `${displayPath(location.uri, cwd)}:${lineOf(location.range.start)}`;
}

function locationFromLink(link: LspLocationLink): LspLocation {
  return { uri: link.targetUri, range: link.targetSelectionRange ?? link.targetRange };
}

function toLocations(result: DefinitionResult): LspLocation[] {
  if (!result) return [];
  if (Array.isArray(result)) {
    return result.map((item) => ("targetUri" in item ? locationFromLink(item) : item));
  }
  if ("targetUri" in result) return [locationFromLink(result as LspLocationLink)];
  return [result as LspLocation];
}

export function formatDefinition(result: DefinitionResult, cwd: string): string {
  const locations = toLocations(result);
  if (locations.length === 0) return "No definition found at that position.";
  if (locations.length === 1) return `Definition: ${formatLocation(locations[0]!, cwd)}`;
  return [
    `Definitions (${locations.length}):`,
    ...locations.map((loc) => `- ${formatLocation(loc, cwd)}`),
  ].join("\n");
}

export interface CappedReferences {
  shown: LspLocation[];
  total: number;
  truncated: boolean;
}

export function capReferences(
  locations: LspLocation[],
  cap: number = DEFAULT_REFERENCE_CAP,
): CappedReferences {
  const limit = Number.isInteger(cap) && cap > 0 ? cap : DEFAULT_REFERENCE_CAP;
  return {
    shown: locations.slice(0, limit),
    total: locations.length,
    truncated: locations.length > limit,
  };
}

export function formatReferences(
  locations: LspLocation[],
  cwd: string,
  cap: number = DEFAULT_REFERENCE_CAP,
): string {
  const { shown, total, truncated } = capReferences(locations, cap);
  if (total === 0) return "No references found in the workspace.";
  const header = truncated
    ? `References (${total} total, showing first ${shown.length}):`
    : `References (${total} total):`;
  const lines = shown.map((loc) => `- ${formatLocation(loc, cwd)}`);
  if (truncated) lines.push(`... and ${total - shown.length} more references (truncated at ${shown.length}).`);
  return [header, ...lines].join("\n");
}

function hoverContents(contents: unknown): string[] {
  if (typeof contents === "string") return [contents];
  if (Array.isArray(contents)) return contents.flatMap((part) => hoverContents(part));
  if (typeof contents === "object" && contents !== null) {
    const value = (contents as { value?: unknown }).value;
    if (typeof value === "string") return [value];
  }
  return [];
}

export function formatHover(hover: LspHover | null | undefined): string {
  const parts = hoverContents(hover?.contents).map((part) => part.trim()).filter((part) => part.length > 0);
  if (parts.length === 0) return "No type information at that position.";
  return parts.join("\n\n");
}

export function formatDiagnostics(diagnostics: LspDiagnostic[], file: string, cap = 100): string {
  if (diagnostics.length === 0) return `${file}: no TypeScript diagnostics.`;
  const errors = diagnostics.filter((d) => d.severity === 1).length;
  const warnings = diagnostics.filter((d) => d.severity === 2).length;
  const parts: string[] = [];
  if (errors > 0) parts.push(`${errors} error${errors === 1 ? "" : "s"}`);
  if (warnings > 0) parts.push(`${warnings} warning${warnings === 1 ? "" : "s"}`);
  const other = diagnostics.length - errors - warnings;
  if (other > 0) parts.push(`${other} other`);
  const summary = parts.length > 0 ? ` (${parts.join(", ")})` : "";

  const limit = Number.isInteger(cap) && cap > 0 ? cap : 100;
  const shown = diagnostics.slice(0, limit);
  const lines = shown.map((diagnostic) => {
    const severity = SEVERITIES[diagnostic.severity ?? 1] ?? "diagnostic";
    const code =
      diagnostic.code !== undefined
        ? ` ${diagnostic.source ?? "TS"}${String(diagnostic.code)}`
        : diagnostic.source
          ? ` ${diagnostic.source}`
          : "";
    return `- line ${lineOf(diagnostic.range.start)} [${severity}${code}] ${diagnostic.message}`;
  });
  if (diagnostics.length > limit) {
    lines.push(`... and ${diagnostics.length - limit} more diagnostics (truncated at ${limit}).`);
  }
  return [`${file}: ${diagnostics.length} diagnostic${diagnostics.length === 1 ? "" : "s"}${summary}`, ...lines].join("\n");
}

function symbolKind(kind: number): string {
  return SYMBOL_KINDS[kind] ?? `kind ${kind}`;
}

function documentSymbolLines(symbol: LspDocumentSymbol, depth: number): string[] {
  const indent = "  ".repeat(depth);
  const detail = symbol.detail ? ` ${symbol.detail.trim()}` : "";
  const lines = [
    `${indent}- ${symbolKind(symbol.kind)} ${symbol.name}${detail} (L${symbol.range.start.line + 1}-${symbol.range.end.line + 1})`,
  ];
  for (const child of symbol.children ?? []) lines.push(...documentSymbolLines(child, depth + 1));
  return lines;
}

function symbolInformationLine(symbol: LspSymbolInformation, cwd: string): string {
  const container = symbol.containerName ? `${symbol.containerName}.` : "";
  const location = formatLocation(symbol.location, cwd);
  return `- ${symbolKind(symbol.kind)} ${container}${symbol.name} (${location})`;
}

/**
 * Compact outline. LSP servers return either hierarchical DocumentSymbols
 * or flat SymbolInformations; both are accepted.
 */
export function formatDocumentSymbols(
  symbols: Array<LspDocumentSymbol | LspSymbolInformation>,
  file: string,
  cwd: string,
  cap = 200,
): string {
  if (symbols.length === 0) return `${file}: no document symbols found.`;
  const isFlat = symbols.every((symbol) => "location" in symbol);
  const lines: string[] = [];
  let count = 0;
  const limit = Number.isInteger(cap) && cap > 0 ? cap : 200;
  for (const symbol of symbols) {
    const next = isFlat
      ? [symbolInformationLine(symbol as LspSymbolInformation, cwd)]
      : documentSymbolLines(symbol as LspDocumentSymbol, 0);
    for (const line of next) {
      if (count >= limit) break;
      lines.push(line);
      count++;
    }
    if (count >= limit) break;
  }
  if (count >= limit) lines.push(`... outline truncated at ${limit} entries.`);
  return [`Outline: ${file}`, ...lines].join("\n");
}
