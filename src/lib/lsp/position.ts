/**
 * Symbol → LSP position resolution.
 *
 * Models are good at naming a symbol and bad at counting columns. Tools
 * take a 1-indexed line and the symbol text; the column is derived here.
 * LSP positions are zero-based, and `character` counts UTF-16 code units —
 * exactly what JavaScript's `String#indexOf` returns.
 */

export interface LspPosition {
  /** Zero-based line. */
  line: number;
  /** Zero-based UTF-16 column. */
  character: number;
}

export class SymbolNotFoundError extends Error {
  readonly symbol: string;
  readonly line: number;
  readonly lineText: string;
  readonly totalLines: number;

  constructor(symbol: string, line: number, lineText: string, totalLines: number) {
    super(
      `symbol ${JSON.stringify(symbol)} was not found on line ${line}. ` +
        `The line contains: ${JSON.stringify(lineText.trim())}. ` +
        `Pass the exact symbol text as it appears on that line.`,
    );
    this.name = "SymbolNotFoundError";
    this.symbol = symbol;
    this.line = line;
    this.lineText = lineText;
    this.totalLines = totalLines;
  }
}

/** 1-indexed line → zero-based character offset of `symbol` on that line. */
export function resolveSymbolPosition(text: string, line: number, symbol: string): LspPosition {
  if (!Number.isInteger(line) || line < 1) {
    throw new Error(`line must be a positive integer (1-indexed), got ${String(line)}`);
  }
  if (symbol.length === 0) {
    throw new Error("symbol must not be empty — pass the identifier text from the line");
  }
  const lines = text.split(/\r?\n/);
  const lineText = lines[line - 1];
  if (lineText === undefined) {
    throw new Error(`line ${line} is past the end of the file (${lines.length} lines)`);
  }
  const character = lineText.indexOf(symbol);
  if (character === -1) {
    throw new SymbolNotFoundError(symbol, line, lineText, lines.length);
  }
  return { line: line - 1, character };
}
