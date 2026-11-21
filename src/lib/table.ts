/** Whitespace-pad a string to at least n columns. */
export function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

/**
 * Render a table with columns sized to the widest cell (header included).
 * Fixed widths break as soon as real data (29-char task ids) outgrows the
 * hardcoded pad. The last column is not padded (it holds long paths;
 * trailing spaces would only add noise). Callers guard empty row lists.
 */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) =>
    rows.length === 0 ? h.length : Math.max(h.length, ...rows.map((r) => r[i]?.length ?? 0)),
  );
  const fmt = (cells: string[]) =>
    headers.map((_, i) => pad(cells[i] ?? "", widths[i]!)).join(" ").trimEnd();
  return [fmt(headers), ...rows.map(fmt)].join("\n");
}
