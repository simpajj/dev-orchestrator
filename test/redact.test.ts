import { test } from "node:test";
import { strict as assert } from "node:assert";
import { redactSecrets, redactJsonlLine } from "../src/lib/redact.ts";

const API_KEY = "sk-" + "abcdefghijklmnopqrstuvwxyz123456789";
const GH_CLASSIC = "ghp_" + "x".repeat(36);
const GH_FINE = "github_pat_" + "x".repeat(40);
const JWT = "eyJ" + "abc" + "." + "eyJ" + "def" + "." + "sig";

test("redactSecrets: API keys", () => {
  const input = `key: ${API_KEY}`;
  assert.ok(redactSecrets(input).includes("[REDACTED-api-key]"));
  assert.ok(!redactSecrets(input).includes(API_KEY));
});

test("redactSecrets: GitHub tokens", () => {
  assert.ok(redactSecrets(GH_CLASSIC).includes("[REDACTED-github-token]"));
  assert.ok(redactSecrets(GH_FINE).includes("[REDACTED-github-token]"));
});

test("redactSecrets: Linear tokens and 1Password references", () => {
  const linear = "lin_api_" + "a".repeat(24);
  const out = redactSecrets(`key ${linear} ref op://vault/item/token`);
  assert.ok(out.includes("[REDACTED-linear-token]"));
  assert.ok(out.includes("[REDACTED-op-reference]"));
  assert.ok(!out.includes(linear));
  assert.ok(!out.includes("op://vault/item/token"));
});

test("redactSecrets: JWT", () => {
  const out = redactSecrets(JWT);
  assert.ok(out.includes("[REDACTED-jwt]"));
  assert.ok(!out.includes(JWT));
});

test("redactSecrets: URL password", () => {
  const input = "https://user:" + "secretpassword" + "@example.com/path";
  const out = redactSecrets(input);
  assert.ok(out.includes("[REDACTED-url-password]"));
  assert.ok(!out.includes("secretpassword"));
  assert.ok(out.includes("https://user:"));
  assert.ok(out.includes("@example.com/path"));
});

test("redactSecrets: password/token kv pairs", () => {
  const input = `password = "hunter2"
API_TOKEN=abcdef123456`;
  const out = redactSecrets(input);
  assert.ok(!out.includes("hunter2"));
  assert.ok(!out.includes("abcdef123456"));
  assert.ok(out.includes("[REDACTED-password-key]"));
  assert.ok(out.includes("[REDACTED-token-key]"));
});

test("redactSecrets: extra patterns", () => {
  const out = redactSecrets("my-internal-code is ABC-123-SECRET", {
    extra: ["/ABC-\\d{3}-SECRET/"],
  });
  assert.ok(out.includes("[REDACTED-custom]"));
  assert.ok(!out.includes("ABC-123-SECRET"));
});

test("redactJsonlLine: redacts inside JSON string values", () => {
  const line = JSON.stringify({
    type: "message",
    message: {
      role: "assistant",
      content: `The key is ${API_KEY}`,
    },
  });
  const out = redactJsonlLine(line);
  const parsed = JSON.parse(out);
  assert.ok(parsed.message.content.includes("[REDACTED-api-key]"));
  assert.ok(!parsed.message.content.includes(API_KEY));
});

test("redactJsonlLine: falls back to text redaction for malformed JSON", () => {
  const line = `not json but ${GH_CLASSIC}`;
  const out = redactJsonlLine(line);
  assert.ok(out.includes("[REDACTED-github-token]"));
});
