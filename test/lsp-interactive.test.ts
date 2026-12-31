import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { interactiveRunSh } from "../src/lib/launcher.ts";

test("interactive launcher loads both lifecycle-recorder and LSP extensions", () => {
  const dir = mkdtempSync(join(tmpdir(), "lsp-interactive-"));
  const path = interactiveRunSh(dir, {
    extPath: "/repo/extensions/lifecycle-recorder.ts",
    lspExtPath: "/repo/extensions/lsp-tools.ts",
    worktree: "/repo/worktree",
  });
  const script = readFileSync(path, "utf8");
  assert.match(script, /cd "\/repo\/worktree"/);
  assert.match(
    script,
    /pi -e "\/repo\/extensions\/lifecycle-recorder\.ts" -e "\/repo\/extensions\/lsp-tools\.ts"/,
  );
  // Monitoring must stay out of interactive sessions.
  assert.doesNotMatch(script, /worker-monitor|FADER_MONITOR/);
});

test("lsp-tools extension registers the five lsp_* tools and disposes on shutdown", async () => {
  const handlers = new Map<string, () => Promise<unknown> | unknown>();
  const tools: Array<{ name: string; promptGuidelines?: string[] }> = [];
  const pi = {
    registerTool: (tool: { name: string; promptGuidelines?: string[] }) => tools.push(tool),
    on: (event: string, handler: () => Promise<unknown> | unknown) => handlers.set(event, handler),
  };

  const mod = await import("../extensions/lsp-tools.ts");
  (mod.default as (api: unknown) => void)(pi);

  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["lsp_definition", "lsp_references", "lsp_hover", "lsp_diagnostics", "lsp_symbols"],
  );
  assert.ok(tools.every((tool) => tool.promptGuidelines && tool.promptGuidelines.length > 0));
  assert.ok(handlers.has("session_shutdown"));
  // No language server was started, so shutdown is a cheap no-op.
  await handlers.get("session_shutdown")!();
});
