/**
 * Secret redaction for logs captured inside the sandbox.
 *
 * Reduces the blast radius of prompt-injection/backdoor exfiltration by
 * ensuring that captured worker events and gateway audit logs do not retain
 * credentials if the agent happens to read them.
 *
 * This is not a substitute for network egress controls; it is a log-hygiene
 * layer. Patterns are chosen to be low-false-positive; when in doubt we
 * prefer under-redaction to breaking legitimate output.
 */

export interface RedactOptions {
  /**
   * Additional literal strings or patterns to redact. Patterns that look
   * like regex (start and end with `/`) are treated as RegExp; otherwise
   * literal.
   */
  extra?: string[];
}

// Patterns must be safe (no catastrophic backtracking) and must not walk
// across line boundaries greedily.
const BUILT_IN: Array<{ name: string; re: RegExp; replace?: string }> = [
  // OpenAI / Anthropic / generic API keys: sk-... or sk-proj-...
  { name: "api-key", re: /\b(sk-[a-zA-Z0-9_-]{20,128})\b/g },
  // GitHub personal access tokens (classic and fine-grained).
  { name: "github-token", re: /\b(gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g },
  // Linear API keys.
  { name: "linear-token", re: /\b(lin_api_[A-Za-z0-9]{20,})\b/g },
  // 1Password secret references. References are not secret values, but a
  // resolved value may have been pasted next to one; keeping references out
  // of durable logs is cheap and avoids leaking the vault/item layout.
  { name: "op-reference", re: /\bop:\/\/[^\s"'`<>]+/g },
  // AWS access key id.
  { name: "aws-key", re: /\b(AKIA[0-9A-Z]{16})\b/g },
  // JWTs: three base64url segments.
  { name: "jwt", re: /\b(eyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*)\b/g },
  // Slack tokens.
  { name: "slack-token", re: /\b(xox[baprs]-[0-9]{10,13}-[0-9]{10,13}(-[a-zA-Z0-9]{24})?)\b/g },
  // Generic "Bearer <token>".
  { name: "bearer", re: /(\b[Bb]earer\s+[A-Za-z0-9_\-./+=]{16,})\b/g },
  // URL passwords: http://user:pass@host. Keep user and @; replace password.
  { name: "url-password", re: /(:\/\/[^:/\s]+:)([^@\s]+)(@)/g, replace: "$1[REDACTED-url-password]$3" },
  // Private keys (matches the PEM header through the footer).
  {
    name: "private-key",
    re: /(-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |OPENSSH |EC |DSA |PGP )?PRIVATE KEY-----)/g,
  },
  // Common env-file patterns: KEY=value or "KEY": "value". Keep key=; replace value.
  {
    name: "password-kv",
    re: /((?:^|[\s\"',;]|\b)(?:password|passwd|pwd|secret|api_secret|client_secret)\s*[=:]\s*)['\"]?([^\s\"',;]+)/gim,
    replace: "$1[REDACTED-password-key]",
  },
  {
    name: "token-kv",
    re: /((?:^|[\s\"',;]|\b)(?:token|api_token|access_token|auth_token)\s*[=:]\s*)['\"]?([^\s\"',;]+)/gim,
    replace: "$1[REDACTED-token-key]",
  },
];

function extraPattern(p: string): RegExp | null {
  if (p.startsWith("/") && p.endsWith("/") && p.length > 2) {
    try {
      return new RegExp(p.slice(1, -1), "g");
    } catch {
      return null;
    }
  }
  // Escape literals for safe regex construction.
  const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(escaped, "g");
}

/**
 * Redact likely secrets from a text string. Preserves line structure and
 * JSON validity for simple string-value replacements.
 */
export function redactSecrets(text: string, options?: RedactOptions): string {
  let out = text;

  for (const { name, re, replace } of BUILT_IN) {
    out = out.replace(re, replace ?? `[REDACTED-${name}]`);
  }

  if (options?.extra) {
    for (const p of options.extra) {
      const re = extraPattern(p);
      if (re) out = out.replace(re, "[REDACTED-custom]");
    }
  }

  return out;
}

/**
 * Redact secrets from a JSONL line. Parses the line as JSON, redacts string
 * values recursively, and re-serializes. Falls back to text-level redaction
 * if JSON parsing fails.
 */
export function redactJsonlLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return line;
  try {
    const obj = JSON.parse(trimmed);
    return JSON.stringify(redactJsonValue(obj));
  } catch {
    return redactSecrets(line);
  }
}

export function redactJsonValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactJsonValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactJsonValue(v);
    }
    return out;
  }
  return value;
}
