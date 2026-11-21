/**
 * dev-orchestrator lifecycle recorder — a Pi extension (loaded via -e) that
 * appends classifier-compatible lifecycle lines to a file. Used so
 * interactive (`dev start --review`) sessions get the same trustworthy
 * outcome evidence as headless JSON-mode workers, without touching the TUI.
 *
 * Configuration: DEV_LIFECYCLE_LOG env var must hold the output path.
 * The emitted line shapes match the JSON-mode event stream:
 *   {"type":"turn_end","message":{"stopReason":"...","errorMessage":"..."}}
 *   {"type":"agent_settled","aborted":true|false}
 *   {"type":"tool_execution_end","toolName":"...","isError":true}   (errors only)
 *   {"type":"session","version":3,"id":...,"cwd":...}
 */
import { appendFileSync } from "node:fs";

const out = process.env.DEV_LIFECYCLE_LOG;

// Minimal inline secret redaction so the lifecycle log does not become a
// credential leakage channel. Kept self-contained because this file is
// loaded by pi as an extension, not by the orchestrator.
const SECRET_PATTERNS: Array<RegExp> = [
  /\b(sk-[a-zA-Z0-9_-]{20,128})\b/g,
  /\b(gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /\b(eyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*)\b/g,
  /\b(xox[baprs]-[0-9]{10,13}-[0-9]{10,13}(-[a-zA-Z0-9]{24})?)\b/g,
  /(\b[Bb]earer\s+[A-Za-z0-9_\-./+=]{16,})\b/g,
  /(:\/\/[^:/\s]+:)([^@\s]+)(@)/g,
  /(-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |OPENSSH |EC |DSA |PGP )?PRIVATE KEY-----)/g,
];

function redact(text: string): string {
  return SECRET_PATTERNS.reduce((s, re) => s.replace(re, "[REDACTED]"), text);
}

export default function lifecycleRecorder(pi: {
  on(event: string, handler: (event: any, ctx: unknown) => Promise<void> | void): void;
}): void {
  if (!out) return; // no destination configured: inert

  const write = (obj: unknown): void => {
    try {
      appendFileSync(out, redact(JSON.stringify(obj)) + "\n");
    } catch {
      // never break the session over logging
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    write({ type: "session", version: 3, id: (ctx as any)?.sessionManager?.sessionId, cwd: process.cwd() });
  });

  pi.on("turn_end", async (event) => {
    const message = (event as any)?.message ?? {};
    write({
      type: "turn_end",
      message: {
        stopReason: message.stopReason,
        errorMessage: message.errorMessage,
      },
    });
  });

  pi.on("tool_execution_end", async (event) => {
    if ((event as any)?.isError === true) {
      write({ type: "tool_execution_end", toolName: (event as any).toolName, isError: true });
    }
  });

  pi.on("agent_settled", async (event) => {
    write({ type: "agent_settled", aborted: (event as any)?.aborted === true });
  });
}
