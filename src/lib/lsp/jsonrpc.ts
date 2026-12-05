/**
 * Minimal LSP JSON-RPC framing.
 *
 * The language-server transport is HTTP-like framing: a `Content-Length`
 * header (plus optional headers), a blank line, then a UTF-8 JSON body.
 * Streams split arbitrarily, so parsing must survive partial headers,
 * partial bodies, multiple messages per chunk and multi-byte characters.
 *
 * Kept separate from the process client so framing is unit-testable
 * without spawning a language server.
 */

/** Frame one JSON-RPC message with the LSP `Content-Length` header. */
export function encodeMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

/** Pull the Content-Length out of a header block (case-insensitive). */
export function contentLength(header: string): number | null {
  const match = /(?:^|\r?\n)content-length:\s*(\d+)\s*(?:\r?\n|$)/i.exec(header);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Incremental parser. Feed chunks with `push`, receive complete JSON-RPC
 * messages. Malformed headers/bodies are dropped rather than poisoning the
 * stream (a server bug must not kill the worker).
 */
export class MessageParser {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer | string): unknown[] {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);

    const messages: unknown[] = [];
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return messages;

      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const length = contentLength(header);
      const bodyStart = headerEnd + 4;
      if (length === null) {
        // Unknown framing: skip this header block and keep scanning.
        this.buffer = this.buffer.subarray(bodyStart);
        continue;
      }
      if (this.buffer.length < bodyStart + length) return messages;

      const body = this.buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
      this.buffer = this.buffer.subarray(bodyStart + length);
      try {
        messages.push(JSON.parse(body));
      } catch {
        // Ignore a malformed body; the next frame may still be valid.
      }
    }
  }
}
