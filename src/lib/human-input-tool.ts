/**
 * The `ask_human` Pi tool for headless workers.
 *
 * This is deliberately small and dependency-free beyond the IPC protocol so
 * it can be loaded by the worker extension (inside the sandbox) and unit
 * tested with a fake Pi registry. The tool blocks its own execution until
 * `dev answer` writes an answer; meanwhile the supervisor marks the task
 * `needs_input` and pauses execution-monitor timers.
 */

import {
  clearHumanInputFiles,
  newHumanInputRequestId,
  summarizeQuestion,
  waitForHumanInputAnswer,
  writeHumanInputRequest,
  type HumanInputRequest,
} from "./human-input.ts";

export interface AskHumanToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
}

export interface AskHumanToolRegistry {
  registerTool(tool: unknown): void;
}

export interface RegisterAskHumanToolOptions {
  /** Worker run directory (the sandbox-writable IPC location). */
  runDir: string;
  taskId: string;
  log?(entry: Record<string, unknown>): void;
  /** Test hooks. */
  pollIntervalMs?: number;
  requestId?(): string;
}

function failure(text: string): AskHumanToolResult {
  return { content: [{ type: "text", text }], details: {}, isError: true };
}

/**
 * Register ask_human on a Pi extension API object. The caller owns env
 * validation (runDir/taskId present) and logging destination.
 */
export function registerAskHumanTool(
  pi: AskHumanToolRegistry,
  options: RegisterAskHumanToolOptions,
): void {
  pi.registerTool({
    name: "ask_human",
    label: "Ask Human",
    description:
      "Pause and ask the developer a focused question when a genuine ambiguity blocks progress: " +
      "missing or conflicting requirements, an unsafe choice between materially different designs, " +
      "or a decision that cannot be inferred from the repository. Do NOT use this for routine " +
      "implementation decisions you can make yourself. The task pauses until the developer answers " +
      `(dev answer ${options.taskId}).`,
    promptSnippet: "Ask the developer when a genuine ambiguity blocks progress",
    promptGuidelines: [
      "Use ask_human only when you are genuinely blocked by an ambiguity or a human-only decision. " +
        "Make the question specific, include the context needed to answer it, and offer options when " +
        "the choice is bounded. Do not use it for routine implementation choices.",
    ],
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "One focused question the developer must answer to unblock the task.",
        },
        context: {
          type: "string",
          description:
            "Why you are blocked and what you already tried; include file paths or evidence the developer needs.",
        },
        options: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional bounded choices (for example: keep the old API, migrate callers). The developer may still answer freely.",
        },
      },
      required: ["question"],
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: async (
      _toolCallId: string,
      params: { question?: unknown; context?: unknown; options?: unknown },
      signal?: AbortSignal,
    ): Promise<AskHumanToolResult> => {
      const question = typeof params.question === "string" ? params.question.trim() : "";
      if (question.length === 0) {
        return failure("ask_human: question must be a non-empty string");
      }
      const context = typeof params.context === "string" && params.context.trim().length > 0
        ? params.context.trim()
        : undefined;
      const optionsList = Array.isArray(params.options)
        ? params.options
            .filter((o): o is string => typeof o === "string")
            .map((o) => o.trim())
            .filter((o) => o.length > 0)
            .slice(0, 10)
        : [];
      const requestId = options.requestId?.() ?? newHumanInputRequestId();
      const request: HumanInputRequest = {
        requestId,
        taskId: options.taskId,
        question,
        ...(context !== undefined ? { context } : {}),
        ...(optionsList.length > 0 ? { options: optionsList } : {}),
        askedAt: new Date().toISOString(),
      };
      try {
        writeHumanInputRequest(options.runDir, request);
      } catch (err) {
        return failure(
          `ask_human: cannot persist the request in ${options.runDir}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
      options.log?.({
        type: "human-input-requested",
        requestId,
        question: summarizeQuestion(question),
        hasContext: context !== undefined,
        options: optionsList.length,
      });

      const answer = await waitForHumanInputAnswer(options.runDir, requestId, {
        ...(signal ? { signal } : {}),
        ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      });
      if (!answer) {
        clearHumanInputFiles(options.runDir);
        options.log?.({ type: "human-input-cancelled", requestId });
        return failure(
          "ask_human: the request was cancelled before the developer answered. " +
            "Continue only if you can proceed without this decision; otherwise stop and explain what is blocked.",
        );
      }

      clearHumanInputFiles(options.runDir);
      options.log?.({ type: "human-input-answered", requestId, chars: answer.response.length });
      return {
        content: [
          {
            type: "text",
            text:
              `The developer answered:\n\n${answer.response}\n\n` +
              "Continue the task from here using this answer. Do not repeat the same question unless the " +
              "answer is genuinely insufficient.",
          },
        ],
        details: { requestId, answeredAt: answer.answeredAt },
      };
    },
  });
}
