/**
 * `lsp_*` native tools for the worker Pi extension.
 *
 * A thin tool layer over {@link LspClient}: validates intent in plain
 * language (1-indexed line + exact symbol), formats results for the model,
 * and turns every failure into a readable tool result. The language server
 * itself is lazy — the first tool call starts it; later calls reuse it.
 */
import { LspClient, LspUnavailableError } from "./client.ts";

export interface LspToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
}

export interface RegisterableTool {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: unknown;
  executionMode?: "sequential" | "parallel";
  execute(
    toolCallId: string,
    params: any,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ): Promise<LspToolResult>;
}

export interface ToolRegistry {
  registerTool(tool: RegisterableTool): void;
}

export interface RegisterLspToolsOptions {
  /** Worktree that becomes the language server's cwd. */
  cwd?: string;
  /** Binary override (tests, unusual installations). */
  command?: string;
  /** Pre-built client (tests); otherwise one is created lazily. */
  client?: LspClient;
}

export interface RegisteredLspTools {
  client: LspClient;
  dispose(): Promise<void>;
}

const text = (value: string): LspToolResult => ({
  content: [{ type: "text", text: value }],
  details: {},
});

function failure(err: unknown): LspToolResult {
  if (err instanceof LspUnavailableError) {
    // Expected degradation (no binary, no tsconfig): report, don't crash,
    // and don't mark it as a tool error — retrying cannot fix it.
    return { content: [{ type: "text", text: err.message }], details: { unavailable: true } };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text", text: `LSP error: ${message}` }],
    details: {},
    isError: true,
  };
}

const fileSchema = {
  type: "string",
  description: "TypeScript file path, relative to the worktree (a leading @ is ignored).",
};

const lineSchema = {
  type: "number",
  description: "1-indexed line number that contains the symbol.",
  minimum: 1,
};

const symbolSchema = {
  type: "string",
  description: "Exact symbol text as it appears on that line. Do not compute a column.",
};

/**
 * Register the five LSP tools on a Pi extension API object. The returned
 * `dispose` must be called from the worker's session_shutdown handler.
 */
export function registerLspTools(pi: ToolRegistry, options: RegisterLspToolsOptions = {}): RegisteredLspTools {
  const cwd = options.cwd ?? process.cwd();
  const client = options.client ?? new LspClient({ cwd, command: options.command });
  const guard = (fn: () => Promise<string>): Promise<LspToolResult> => fn().then(text, failure);
  pi.registerTool({
    name: "lsp_definition",
    label: "LSP Definition",
    description:
      "Resolve where a TypeScript symbol is defined using the language server. Pass a 1-indexed line and the exact symbol text on it.",
    promptSnippet: "Resolve TypeScript definitions via the language server",
    promptGuidelines: [
      "Use lsp_definition to jump to TypeScript definitions instead of grep. Pass a 1-indexed line and the exact symbol text; the tool resolves the column.",
    ],
    parameters: {
      type: "object",
      properties: { file: fileSchema, line: lineSchema, symbol: symbolSchema },
      required: ["file", "line", "symbol"],
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: (_id, params) =>
      guard(() => client.definition(String(params.file), Number(params.line), String(params.symbol))),
  });

  pi.registerTool({
    name: "lsp_references",
    label: "LSP References",
    description:
      "Find references to a TypeScript symbol across the workspace (capped at 50 results with the total count). Pass a 1-indexed line and the exact symbol text on it.",
    promptSnippet: "Find TypeScript references across the workspace",
    promptGuidelines: [
      "Use lsp_references to find TypeScript usages across the workspace instead of grep.",
    ],
    parameters: {
      type: "object",
      properties: { file: fileSchema, line: lineSchema, symbol: symbolSchema },
      required: ["file", "line", "symbol"],
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: (_id, params) =>
      guard(() => client.references(String(params.file), Number(params.line), String(params.symbol), 50)),
  });

  pi.registerTool({
    name: "lsp_hover",
    label: "LSP Hover",
    description:
      "Return the resolved TypeScript type signature and JSDoc for a symbol. Pass a 1-indexed line and the exact symbol text on it.",
    promptSnippet: "Show TypeScript type signatures and JSDoc",
    promptGuidelines: [
      "Use lsp_hover for resolved TypeScript type signatures and JSDoc.",
    ],
    parameters: {
      type: "object",
      properties: { file: fileSchema, line: lineSchema, symbol: symbolSchema },
      required: ["file", "line", "symbol"],
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: (_id, params) =>
      guard(() => client.hover(String(params.file), Number(params.line), String(params.symbol))),
  });

  pi.registerTool({
    name: "lsp_diagnostics",
    label: "LSP Diagnostics",
    description:
      "Open or sync a TypeScript file and return its current diagnostics (line, severity, message).",
    promptSnippet: "Get TypeScript diagnostics for an edited file",
    promptGuidelines: [
      "Use lsp_diagnostics after editing TypeScript files to check current diagnostics.",
    ],
    parameters: {
      type: "object",
      properties: { file: fileSchema },
      required: ["file"],
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: (_id, params) => guard(() => client.diagnostics(String(params.file))),
  });

  pi.registerTool({
    name: "lsp_symbols",
    label: "LSP Symbols",
    description:
      "Return a compact document outline for a TypeScript file: classes, functions, methods and their line ranges.",
    promptSnippet: "Outline a TypeScript file by declarations",
    promptGuidelines: [
      "Use lsp_symbols to outline a TypeScript file before reading it in full.",
    ],
    parameters: {
      type: "object",
      properties: { file: fileSchema },
      required: ["file"],
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: (_id, params) => guard(() => client.symbols(String(params.file))),
  });

  return {
    client,
    dispose: () => client.dispose(),
  };
}
