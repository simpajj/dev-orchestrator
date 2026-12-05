/**
 * The `subagent_research` Pi tool.
 *
 * Registration is separate from the process runner so the tool contract
 * (call cap, validation, logging, result shape) can be unit-tested without
 * launching a child or a sandbox.
 */

import {
  SubagentCallBudget,
  runResearchSubagent,
  type ResearchSubagentResult,
  type RunResearchSubagentOptions,
} from "./subagent.ts";
import { resolveSubagentConfig, type SubagentConfig } from "./subagent-config.ts";
import { countSubagentUsageRecords } from "./workers/usage.ts";

export interface SubagentToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
}

export interface SubagentToolRegistry {
  registerTool(tool: unknown): void;
}

export interface RegisterSubagentResearchToolOptions {
  /** Parent run dir (usage attribution + child scratch space). */
  runDir: string;
  /** Parent task id, for logging/description. */
  taskId?: string;
  /** Worktree the child investigates (default: process.cwd()). */
  cwd?: string;
  config: SubagentConfig & {
    gatewayPort?: number;
  };
  /** Test hook: replace the real read-only child runner. */
  runner?(options: RunResearchSubagentOptions): Promise<ResearchSubagentResult>;
  log?(entry: Record<string, unknown>): void;
}

function failure(text: string, details: Record<string, unknown> = {}): SubagentToolResult {
  return { content: [{ type: "text", text }], details, isError: true };
}

function formatUsage(result: ResearchSubagentResult): string {
  const parts: string[] = [];
  if (result.usage.totalTokens > 0) parts.push(`${result.usage.totalTokens} tok`);
  if (result.usage.costUsd > 0) parts.push(`~$${result.usage.costUsd.toFixed(4)}`);
  return parts.join(" · ");
}

/**
 * Register subagent_research on a Pi extension API object. The caller owns
 * env validation (run dir, recursion depth, config) and logging destination.
 */
export function registerSubagentResearchTool(
  pi: SubagentToolRegistry,
  options: RegisterSubagentResearchToolOptions,
): void {
  const config = resolveSubagentConfig(options.config);
  const budget = new SubagentCallBudget(config.maxCallsPerRun, countSubagentUsageRecords(options.runDir));
  const runner = options.runner ?? runResearchSubagent;

  pi.registerTool({
    name: "subagent_research",
    label: "Research Sub-agent",
    description:
      "Delegate deep codebase archaeology to a short-lived READ-ONLY sub-agent with its own context window. " +
      "Use it when answering requires tracing many files or history and the exploration would flood your context. " +
      "Returns a concise, cited answer (file:line + symbol names). The sub-agent cannot modify files, commit, or " +
      `call itself. Capped per run (${config.maxCallsPerRun} calls, ${config.maxDurationSeconds}s each).`,
    promptSnippet: "Delegate read-only codebase archaeology to a sub-agent",
    promptGuidelines: [
      "Use subagent_research for broad, multi-file investigation whose intermediate reads would waste your context. " +
        "Ask a specific question and pass a path/module/subsystem as scope when useful. " +
        "Do not use it for quick lookups you can answer with one or two reads.",
    ],
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description:
            "The specific research question. Ask for an answer, not an implementation; the sub-agent is read-only.",
        },
        scope: {
          type: "string",
          description:
            "Optional path, module, symbol, or subsystem to focus the investigation on (e.g. src/auth or the retry loop).",
        },
      },
      required: ["question"],
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: async (
      _toolCallId: string,
      params: { question?: unknown; scope?: unknown },
      signal?: AbortSignal,
      _onUpdate?: unknown,
      ctx?: { model?: { provider?: string; id?: string } },
    ): Promise<SubagentToolResult> => {
      const question = typeof params.question === "string" ? params.question.trim() : "";
      if (question.length === 0) {
        return failure("subagent_research: question must be a non-empty string");
      }
      const scope =
        typeof params.scope === "string" && params.scope.trim().length > 0
          ? params.scope.trim()
          : undefined;
      const model =
        config.model ??
        (ctx?.model?.provider && ctx.model.id ? `${ctx.model.provider}/${ctx.model.id}` : "");
      if (!model) {
        return failure(
          "subagent_research: no model configured — set execution.subagent.model in config.json " +
            "(or relaunch the worker so its task model is recorded)",
        );
      }
      if (!budget.tryAcquire()) {
        return failure(
          `subagent_research call limit reached (${config.maxCallsPerRun} per run). ` +
            "Continue with your own read/grep tools or finish the task with the evidence you have.",
          { limit: config.maxCallsPerRun, used: budget.count },
        );
      }

      const call = budget.count;
      options.log?.({
        type: "subagent-research-start",
        call,
        question: question.slice(0, 300),
        ...(scope ? { scope: scope.slice(0, 300) } : {}),
        model,
      });
      try {
        const result = await runner({
          question,
          ...(scope ? { scope } : {}),
          cwd: options.cwd ?? process.cwd(),
          runDir: options.runDir,
          model,
          maxDurationSeconds: config.maxDurationSeconds,
          ...(options.config.gatewayPort !== undefined ? { gatewayPort: options.config.gatewayPort } : {}),
          ...(signal ? { signal } : {}),
        });
        options.log?.({
          type: "subagent-research-end",
          call,
          ok: result.ok,
          timedOut: result.timedOut,
          durationMs: result.durationMs,
          totalTokens: result.usage.totalTokens,
          estimatedCostUsd: result.usage.costUsd,
        });
        const usage = formatUsage(result);
        if (!result.ok) {
          const partial = result.text ? `\n\nPartial answer before the failure:\n${result.text}` : "";
          return failure(
            `${result.error ?? "subagent_research failed"}${partial}`,
            {
              call,
              timedOut: result.timedOut,
              durationMs: result.durationMs,
              usage: result.usage,
              eventsPath: result.eventsPath,
            },
          );
        }
        return {
          content: [
            {
              type: "text",
              text: result.text + (usage ? `\n\n[sub-agent usage: ${usage}]` : ""),
            },
          ],
          details: {
            call,
            durationMs: result.durationMs,
            usage: result.usage,
            eventsPath: result.eventsPath,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        options.log?.({ type: "subagent-research-error", call, error: message });
        return failure(`subagent_research failed: ${message}`, { call });
      }
    },
  });
}
