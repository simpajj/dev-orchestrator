/**
 * TypeScript LSP navigation for interactive Pi sessions (fader start /
 * fader restart). Headless workers get the same tools from worker-monitor.ts,
 * which also owns execution monitoring; interactive sessions load only this
 * extension so Q&A turns are never monitored.
 *
 * The language server is lazy: registration does no I/O, the first lsp_*
 * call starts one persistent `typescript-language-server --stdio` child in
 * the task worktree, and session_shutdown stops it. Missing binaries or a
 * repo without tsconfig.json return a readable tool result, never a crash.
 */
import { registerLspTools } from "../src/lib/lsp/tools.ts";

export default function lspTools(pi: {
  registerTool(tool: unknown): void;
  on(event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown): void;
}): void {
  const lsp = registerLspTools(pi, { cwd: process.cwd() });
  pi.on("session_shutdown", async () => {
    await lsp.dispose();
  });
}
