import { test } from "node:test";
import { strict as assert } from "node:assert";
import { parseArgs, str, bool, needsValue, VALUE_FLAGS } from "../src/lib/args.ts";

// --- regression: space-separated value flags --------------------------------
//
// The gateway is spawned with
//   --port-file <p> --linear-port-file <q> --secrets-stdin
// `linear-port-file` was missing from VALUE_FLAGS, so the parser treated it
// as a boolean flag and the path became a positional arg. The gateway then
// started the linear broker but never wrote its port file — the orchestrator
// never learned the port, workers got no linear env, and every `linear`
// call failed with "No API key configured".

test("args: --linear-port-file <path> parses as a string flag, not a boolean (regression)", () => {
  const { positional, flags } = parseArgs([
    "_gateway", "--task", "t1", "--log", "/tmp/log.jsonl",
    "--port-file", "/tmp/gateway-port",
    "--linear-port-file", "/tmp/linear-broker-port",
    "--secrets-stdin",
  ]);
  assert.equal(str(flags, "linear-port-file"), "/tmp/linear-broker-port");
  assert.equal(str(flags, "port-file"), "/tmp/gateway-port");
  assert.equal(str(flags, "task"), "t1");
  assert.equal(str(flags, "log"), "/tmp/log.jsonl");
  assert.equal(bool(flags, "secrets-stdin"), true);
  // The path must not leak into positional args.
  assert.deepEqual(positional, ["_gateway"]);
});

test("args: --sandbox off (space-separated) parses as a string value", () => {
  const { flags } = parseArgs(["start", "my-task", "--sandbox", "off"]);
  assert.equal(str(flags, "sandbox"), "off");
});

test("args: --sandbox=off (equals form) parses as a string value", () => {
  const { flags } = parseArgs(["start", "my-task", "--sandbox=off"]);
  assert.equal(str(flags, "sandbox"), "off");
});

// --- baseline behavior the parser must keep ---------------------------------

test("args: equals form sets a string value", () => {
  const { flags } = parseArgs(["start", "t", "--model=gpt-x"]);
  assert.equal(str(flags, "model"), "gpt-x");
});

test("args: boolean flags stay boolean and do not consume the next token", () => {
  const { positional, flags } = parseArgs(["new", "my-task", "--dry-run", "extra-positional"]);
  assert.equal(bool(flags, "dry-run"), true);
  // `extra-positional` remains positional; --dry-run did not swallow it.
  assert.deepEqual(positional, ["new", "my-task", "extra-positional"]);
});

test("args: global flags before the command", () => {
  const { positional, flags } = parseArgs(["--repo", "/some/repo", "spawn", "a", "--prompt", "do it"]);
  assert.equal(str(flags, "repo"), "/some/repo");
  assert.equal(str(flags, "prompt"), "do it");
  assert.deepEqual(positional, ["spawn", "a"]);
});

test("args: unknown --flags become boolean; their bare next token stays positional", () => {
  const { positional, flags } = parseArgs(["cmd", "--unknown-flag", "value"]);
  assert.equal(bool(flags, "unknown-flag"), true);
  assert.deepEqual(positional, ["cmd", "value"]);
});

test("args: every string flag read via str() is registered in VALUE_FLAGS", () => {
  // Guards against the linear-port-file failure mode recurring: any flag
  // the CLI reads as a string via space-separated syntax must be listed.
  // (Equals form always works, but the internal spawn paths use spaces.)
  const readAsValue = new Set(["base", "into", "model", "thinking", "slug", "lines", "prompt", "prompt-file", "timeout", "repo", "context", "repos", "task", "log", "port-file", "linear-port-file", "sandbox", "only", "ignore"]);
  for (const f of readAsValue) assert.ok(VALUE_FLAGS.has(f), `missing from VALUE_FLAGS: ${f}`);
});

test("args: needsValue matches VALUE_FLAGS", () => {
  assert.equal(needsValue("linear-port-file"), true);
  assert.equal(needsValue("secrets-stdin"), false);
  assert.equal(needsValue("dry-run"), false);
});

test("args: repeatable --param values are preserved in order", () => {
  const { positional, flags, lists } = parseArgs([
    "spawn", "t", "--param", "port=8080", "--param=scope=tenant isolation", "--param", "token=a=b",
  ]);
  assert.deepEqual(positional, ["spawn", "t"]);
  assert.deepEqual(lists.get("param"), ["port=8080", "scope=tenant isolation", "token=a=b"]);
  // flags keeps the conventional last-wins value for compatibility.
  assert.equal(str(flags, "param"), "token=a=b");
});
