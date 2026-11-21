#!/usr/bin/env node
/**
 * Stream redaction helper for sandbox worker output.
 *
 * Reads stdin line-by-line, applies secret redaction, and writes stdout.
 * Used by the generated run.sh so that raw Pi events stored to disk are
 * not a secret leakage channel.
 */
import { redactJsonlLine } from "./redact.ts";

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let pending = "";

  for await (const chunk of process.stdin) {
    pending += decoder.decode(chunk as Buffer, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      process.stdout.write(redactJsonlLine(line) + "\n");
    }
  }

  pending += decoder.decode(undefined, { stream: false });
  if (pending) {
    process.stdout.write(redactJsonlLine(pending));
  }
}

main().catch((err: unknown) => {
  console.error(`redact-filter: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
