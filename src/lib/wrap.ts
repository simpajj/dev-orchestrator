/**
 * Plain-text word wrapping shared by terminal renderers.
 *
 * Whitespace is collapsed and long unbreakable tokens (paths, URLs) are
 * hard-sliced so every returned line fits `width` visible columns.
 */
export function wrapText(text: string, width: number): string[] {
  const limit = Math.max(1, Math.floor(width));
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length === 0) return [""];
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current === "") current = word;
    else if (current.length + 1 + word.length <= limit) current += ` ${word}`;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current !== "") lines.push(current);
  return lines.flatMap((line) => {
    if (line.length <= limit) return [line];
    const chunks: string[] = [];
    for (let i = 0; i < line.length; i += limit) chunks.push(line.slice(i, i + limit));
    return chunks;
  });
}
