import { test } from "node:test";
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Loads the real worker-monitor extension with a stubbed
 * @earendil-works/pi-coding-agent package (inside pi, jiti maps this
 * import to pi's own copy). Validates the full wiring: event handlers
 * registered, language blocking, supervised bash, monitor log, handoff
 * capture — without a live model.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");

function buildSandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "ext-"));
  // Extension + its import graph, preserving the repo layout
  // (extensions/../src = <dir>/src).
  mkdirSync(join(dir, "src", "lib", "monitor"), { recursive: true });
  mkdirSync(join(dir, "src", "lib", "lsp"), { recursive: true });
  mkdirSync(join(dir, "src", "lib", "workers"), { recursive: true });
  mkdirSync(join(dir, "src", "lib", "sandbox"), { recursive: true });
  mkdirSync(join(dir, "extensions"), { recursive: true });
  cpSync(join(repo, "extensions", "worker-monitor.ts"), join(dir, "extensions", "worker-monitor.ts"));
  for (const f of ["types.ts", "lang.ts", "conventions.ts", "engine.ts"]) {
    cpSync(join(repo, "src", "lib", "monitor", f), join(dir, "src", "lib", "monitor", f));
  }
  for (const f of ["jsonrpc.ts", "position.ts", "format.ts", "client.ts", "tools.ts"]) {
    cpSync(join(repo, "src", "lib", "lsp", f), join(dir, "src", "lib", "lsp", f));
  }
  cpSync(join(repo, "src", "lib", "exec-supervision.ts"), join(dir, "src", "lib", "exec-supervision.ts"));
  cpSync(join(repo, "src", "lib", "human-input.ts"), join(dir, "src", "lib", "human-input.ts"));
  cpSync(join(repo, "src", "lib", "human-input-tool.ts"), join(dir, "src", "lib", "human-input-tool.ts"));
  for (const f of ["subagent.ts", "subagent-tool.ts", "subagent-config.ts", "trusted.ts"]) {
    cpSync(join(repo, "src", "lib", f), join(dir, "src", "lib", f));
  }
  cpSync(join(repo, "src", "lib", "workers", "usage.ts"), join(dir, "src", "lib", "workers", "usage.ts"));
  for (const f of ["seatbelt.ts", "types.ts", "models-json.ts"]) {
    cpSync(join(repo, "src", "lib", "sandbox", f), join(dir, "src", "lib", "sandbox", f));
  }
  // Stub of pi's own package (only what the extension imports).
  const stubDir = join(dir, "node_modules", "@earendil-works", "pi-coding-agent");
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(
    join(stubDir, "package.json"),
    JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module", main: "index.mjs" }),
  );
  writeFileSync(
    join(stubDir, "index.mjs"),
    `export function createBashTool(cwd, options) {
      return {
        name: "bash",
        __stub: true,
        cwd,
        operations: options?.operations ?? null,
        execute: async (_id, params) => {
          const result = await options.operations.exec(params.command, cwd, {
            onData: () => {},
            timeout: params.timeout,
          });
          return { content: [{ type: "text", text: result.exitCode === 0 ? "ok" : "failed" }], details: {} };
        },
      };
    }`,
  );
  return dir;
}

interface RecordedHandler {
  handler: (event: any, ctx: any) => Promise<unknown> | unknown;
}
function fakePi() {
  const handlers = new Map<string, RecordedHandler>();
  const registered: Array<{ name: string; tool: any }> = [];
  const sent: Array<{ content: string; options?: unknown }> = [];
  const pi = {
    on: (event: string, handler: any) => handlers.set(event, { handler }),
    registerTool: (tool: any) => registered.push({ name: tool.name, tool }),
    sendUserMessage: (content: string, options?: unknown) => sent.push({ content, options }),
  };
  const fire = async (event: string, payload: any, ctx: any = {}): Promise<unknown> => {
    const h = handlers.get(event);
    return h ? h.handler(payload, ctx) : undefined;
  };
  return { pi, handlers, registered, sent, fire };
}

const HAN_TEXT =
  "这个问题的根本原因是缓存失效逻辑有缺陷。当用户更新配置时，缓存没有正确地刷新，导致旧的数据仍然被使用。" +
  "我修复了这个问题，通过在配置更新时清除相关的缓存条目。同时添加了单元测试来验证这个行为。";

test("worker-monitor extension: full wiring with a stubbed pi package", async () => {
  const dir = buildSandbox();
  const runDir = mkdtempSync(join(tmpdir(), "ext-run-"));
  process.env["FADER_MONITOR_LOG"] = join(runDir, "monitor.jsonl");
  process.env["FADER_RUN_DIR"] = runDir;
  process.env["FADER_TASK_ID"] = "fix-login";
  process.env["FADER_MONITOR_CONFIG"] = JSON.stringify({
    process: { commandTimeoutMs: 5_000, terminationGraceMs: 100, cleanupTimeoutMs: 500 },
  });
  process.env["FADER_SUBAGENT_CONFIG"] = JSON.stringify({
    model: "fast/cheap",
    maxDurationSeconds: 30,
    maxCallsPerRun: 2,
    gatewayPort: 4444,
  });
  delete process.env["FADER_SUBAGENT_DEPTH"];

  const mod = await import(join(dir, "extensions", "worker-monitor.ts"));
  const { pi, registered, sent, fire } = fakePi();
  (mod.default as (pi: unknown) => void)(pi);

  // Supervised bash tool registered (overrides the built-in).
  const bash = registered.find((t) => t.name === "bash");
  assert.ok(bash, "supervised bash tool must be registered");
  assert.equal(bash!.tool.__stub, true);

  // Model-initiated escalation is available in every worker run.
  assert.ok(registered.find((t) => t.name === "ask_human"), "ask_human must be registered");

  // Read-only research delegation is available even without monitoring.
  assert.ok(registered.find((t) => t.name === "subagent_research"), "subagent_research must be registered");

  // Warm TypeScript navigation tools are exposed alongside bash.
  for (const name of ["lsp_definition", "lsp_references", "lsp_hover", "lsp_diagnostics", "lsp_symbols"]) {
    assert.ok(registered.find((t) => t.name === name), `${name} must be registered`);
  }

  // Repo discovery happened at session start.
  await fire("session_start", {}, { sessionManager: { getSessionId: () => "pi-1" }, cwd: repo });
  const log1 = readFileSync(join(runDir, "monitor.jsonl"), "utf8");
  assert.match(log1, /"type":"session"/);
  assert.match(log1, /"taskId":"fix-login"/);

  // Language drift: assistant message in Chinese → subsequent tool calls blocked.
  await fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: HAN_TEXT }] } });
  const blockResult = await fire("tool_call", { toolCallId: "c1", toolName: "bash", input: { command: "npm test" } });
  assert.deepEqual(blockResult, { block: true, reason: assertblockReason() });
  // One correction steer was sent.
  assert.ok(sent.some((s) => s.content.includes("unexpected language")));

  // The blocked call's error result is discarded (not a failing command).
  await fire("tool_execution_end", { toolCallId: "c1", toolName: "bash", isError: true });

  // Turn end: block scope ends with the turn.
  await fire("turn_end", {});
  await fire("turn_start", {});
  const okResult = await fire("tool_call", { toolCallId: "c2", toolName: "bash", input: { command: "git status" } });
  assert.equal(okResult, undefined);

  // The supervised bash executes through exec-supervision.
  const execResult = (await bash!.tool.execute("x", { command: "echo hello" })) as { content: Array<{ text: string }> };
  assert.equal(execResult.content[0]!.text, "ok");

  // Handoff capture: a progress-report request is steered; the next
  // assistant text lands in handoff.md.
  // (Trigger the no-progress path directly: 5 empty turns.)
  for (let i = 0; i < 5; i++) {
    await fire("turn_start", {});
    await fire("turn_end", {});
  }
  assert.ok(sent.some((s) => s.content.includes("observable progress")), "progress report requested");
  await fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Status: fixed A, B failing." }] } });
  const handoff = readFileSync(join(runDir, "handoff.md"), "utf8");
  assert.match(handoff, /fixed A/);

  // Session end writes the snapshot.
  await fire("session_shutdown", {}, {});
  const log2 = readFileSync(join(runDir, "monitor.jsonl"), "utf8");
  assert.match(log2, /"type":"session-end"/);
  assert.match(log2, /"languageAnomalies":1/);

  delete process.env["FADER_MONITOR_LOG"];
  delete process.env["FADER_RUN_DIR"];
  delete process.env["FADER_TASK_ID"];
  delete process.env["FADER_MONITOR_CONFIG"];
  delete process.env["FADER_SUBAGENT_CONFIG"];
}, 30_000);

function assertblockReason(): string {
  return "Blocked: your previous response was substantially in an unexpected language. Respond in English, then re-issue this call.";
}

test("worker-monitor extension is inert without FADER_MONITOR_LOG", async () => {
  const dir = buildSandbox();
  delete process.env["FADER_MONITOR_LOG"];
  const mod = await import(join(dir, "extensions", "worker-monitor.ts"));
  const { pi, registered } = fakePi();
  (mod.default as (pi: unknown) => void)(pi);
  assert.equal(registered.length, 0, "no tools registered when unconfigured");
});

test("worker-monitor extension: subagent_research works with monitoring off", async () => {
  const dir = buildSandbox();
  const runDir = mkdtempSync(join(tmpdir(), "ext-sub-off-"));
  delete process.env["FADER_MONITOR_LOG"];
  delete process.env["FADER_MONITOR_CONFIG"];
  process.env["FADER_RUN_DIR"] = runDir;
  process.env["FADER_TASK_ID"] = "fix-login";
  process.env["FADER_SUBAGENT_CONFIG"] = JSON.stringify({ model: "fast/cheap", gatewayPort: 4444 });
  delete process.env["FADER_SUBAGENT_DEPTH"];
  try {
    const mod = await import(join(dir, "extensions", "worker-monitor.ts"));
    const { pi, registered } = fakePi();
    (mod.default as (pi: unknown) => void)(pi);
    assert.ok(registered.find((t) => t.name === "ask_human"), "ask_human remains available");
    assert.ok(registered.find((t) => t.name === "subagent_research"), "subagent_research remains available");
  } finally {
    delete process.env["FADER_RUN_DIR"];
    delete process.env["FADER_TASK_ID"];
    delete process.env["FADER_SUBAGENT_CONFIG"];
  }
});

test("worker-monitor extension: a sub-agent depth cannot register subagent_research", async () => {
  const dir = buildSandbox();
  const runDir = mkdtempSync(join(tmpdir(), "ext-sub-run-"));
  process.env["FADER_RUN_DIR"] = runDir;
  process.env["FADER_TASK_ID"] = "fix-login";
  process.env["FADER_SUBAGENT_CONFIG"] = JSON.stringify({ model: "fast/cheap", gatewayPort: 4444 });
  process.env["FADER_SUBAGENT_DEPTH"] = "1";
  try {
    const mod = await import(join(dir, "extensions", "worker-monitor.ts"));
    const { pi, registered } = fakePi();
    (mod.default as (pi: unknown) => void)(pi);
    assert.ok(registered.find((t) => t.name === "ask_human"), "ask_human remains available");
    assert.equal(registered.find((t) => t.name === "subagent_research"), undefined);
  } finally {
    delete process.env["FADER_RUN_DIR"];
    delete process.env["FADER_TASK_ID"];
    delete process.env["FADER_SUBAGENT_CONFIG"];
    delete process.env["FADER_SUBAGENT_DEPTH"];
  }
});
