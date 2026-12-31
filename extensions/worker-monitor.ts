/**
 * fader worker monitor — a Pi extension loaded into headless
 * worker sessions (fader spawn's run.sh passes it via -e).
 *
 * Role split (spec §1 "architectural boundaries"): this extension observes
 * and intervenes within the conversation; it never owns worker lifecycle.
 * Kill/restart/escalate decisions belong to the detached supervisor
 * (fader _workflow-supervisor), which reads this extension's evidence.
 *
 * What it does:
 * - feeds every observable event (tool calls with arguments, tool results,
 *   assistant messages, turns) into the shared monitor engine
 *   (src/lib/monitor/engine.ts) — the same engine the supervisor runs over
 *   the captured stream, so both views agree by construction;
 * - blocks tool calls proposed in an assistant response that substantially
 *   drifted out of the expected language, and asks (once) for English;
 * - exposes warm `lsp_*` tools backed by one lazy-started, persistent
 *   typescript-language-server child (cwd = task worktree) for definitions,
 *   references, hover/type info, diagnostics and document outlines — no
 *   grep/column guessing required;
 * - watches for loops (identical calls, repeated failing commands, edit
 *   churn) and no-progress runs, steering the agent at the warning
 *   thresholds and writing recovery-needed markers at the recovery ones;
 * - discovers the repository's own commands and warns about, then blocks,
 *   repeated bypasses of them (npx jest vs npm test);
 * - replaces the bash tool with a supervised executor: the harness owns
 *   process lifecycle — every command runs in its own process group under
 *   an authoritative deadline the agent cannot disable (its timeout is
 *   advisory), and stalled trees are terminated TERM→KILL with bounded
 *   cleanup;
 * - captures the model's answer to progress-report requests as a handoff
 *   (handoff.md) for fresh-context recovery;
 * - exposes `subagent_research`, which hands a read-only research request to
 *   the detached supervisor (outside this sandbox) and returns the cited
 *   answer without polluting the worker's context.
 *
 * Evidence goes to FADER_MONITOR_LOG (monitor.jsonl) — agent-side detail the
 * raw event stream lacks (block decisions, convention notes, command
 * timeouts). Never breaks the session over logging errors.
 *
 * Configuration arrives via env (written into the run's env.sh by spawn):
 *   FADER_MONITOR_LOG     monitor.jsonl path (absent → inert)
 *   FADER_RUN_DIR         worker run dir (handoff.md written here)
 *   FADER_TASK_ID         task id (for log correlation)
 *   FADER_MONITOR_CONFIG  JSON: { thresholds, language, process, conventions }
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import { ExecutionMonitor } from "../src/lib/monitor/engine.ts";
import { discoverRepoCommands, type RepoCommands } from "../src/lib/monitor/conventions.ts";
import { supervisedExec, type SupervisedExecEvent } from "../src/lib/exec-supervision.ts";
import { registerLspTools } from "../src/lib/lsp/tools.ts";
import { registerAskHumanTool } from "../src/lib/human-input-tool.ts";
import { registerSubagentResearchTool } from "../src/lib/subagent-tool.ts";
import {
  requestSubagentResearch,
  resolveSubagentEnv,
  shouldRegisterSubagentResearch,
} from "../src/lib/subagent.ts";
import type { MonitorDecision, StreamEvent } from "../src/lib/monitor/types.ts";

interface MonitorEnv {
  logPath?: string;
  runDir?: string;
  taskId?: string;
  config?: {
    thresholds?: Record<string, number>;
    language?: { expectedLanguage?: string; minProseChars?: number; nonLatinRatio?: number; allowedScripts?: string[] };
    process?: { commandTimeoutMs?: number; terminationGraceMs?: number; cleanupTimeoutMs?: number };
    conventions?: boolean;
  };
}

function readEnv(): MonitorEnv {
  let config: MonitorEnv["config"];
  try {
    const raw = process.env["FADER_MONITOR_CONFIG"];
    if (raw) config = JSON.parse(raw) as MonitorEnv["config"];
  } catch {
    // malformed config: run with built-in defaults
  }
  return {
    logPath: process.env["FADER_MONITOR_LOG"],
    runDir: process.env["FADER_RUN_DIR"],
    taskId: process.env["FADER_TASK_ID"],
    config,
  };
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: string } => typeof b === "object" && b !== null)
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
}

export default function workerMonitor(pi: {
  on(event: string, handler: (event: any, ctx: any) => Promise<unknown> | unknown): void;
  registerTool(tool: unknown): void;
  sendUserMessage(content: string, options?: { deliverAs?: "steer" | "followUp" }): void;
}): void {
  const env = readEnv();
  // A run dir (without a monitor log) still enables model-initiated human
  // escalation: ask_human is not monitoring and works with --monitor=off.
  if (!env.logPath && !env.runDir) return; // not a fader worker: inert
  const monitored = Boolean(env.logPath);

  const redact = (text: string): string => {
    // Inline low-false-positive redaction (mirrors lib/redact.ts built-ins;
    // self-contained because this file is loaded by pi, not the CLI).
    return text
      .replace(/\b(sk-[a-zA-Z0-9_-]{20,128})\b/g, "[REDACTED]")
      .replace(/\b(gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g, "[REDACTED]")
      .replace(/\b(AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
      .replace(/\b(eyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*)\b/g, "[REDACTED]")
      .replace(/(-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |OPENSSH |EC |DSA |PGP )?PRIVATE KEY-----)/g, "[REDACTED]");
  };

  const log = (entry: Record<string, unknown>): void => {
    if (!env.logPath) return;
    try {
      appendFileSync(env.logPath, redact(JSON.stringify({ ts: new Date().toISOString(), ...entry })) + "\n");
    } catch {
      // never break the session over logging
    }
  };

  // --- model-initiated human escalation ------------------------------------
  // Available even when execution monitoring is disabled: a worker can
  // genuinely need a human decision without being monitored. The request
  // lands in the sandbox-writable run dir; the detached supervisor persists
  // it on the task and pauses its timers until `fader answer` responds.
  if (env.runDir && env.taskId) {
    registerAskHumanTool(pi, { runDir: env.runDir, taskId: env.taskId, log });
  }

  // Read-only research sub-agents. Available with monitoring on or off: this
  // is context management, not execution monitoring. A sub-worker inherits
  // FADER_SUBAGENT_DEPTH and has extensions disabled, so it can never recurse.
  const subagentEnv = resolveSubagentEnv();
  if (env.runDir && shouldRegisterSubagentResearch(subagentEnv.depth)) {
    registerSubagentResearchTool(pi, {
      runDir: env.runDir,
      ...(env.taskId ? { taskId: env.taskId } : {}),
      cwd: process.cwd(),
      config: {
        ...subagentEnv.config,
        ...(subagentEnv.gatewayPort !== undefined ? { gatewayPort: subagentEnv.gatewayPort } : {}),
      },
      // The worker runs inside Seatbelt, which forbids nested sandbox-exec.
      // Hand the request to the detached supervisor, which launches the
      // read-only child outside this sandbox.
      runner: requestSubagentResearch,
      log,
    });
  }
  if (!monitored) return;

  // --- engine + repo discovery ---------------------------------------------
  const proc = env.config?.process ?? {};
  const harnessTimeoutMs = proc.commandTimeoutMs ?? 600_000;
  const graceMs = proc.terminationGraceMs ?? 5_000;
  const cleanupMs = proc.cleanupTimeoutMs ?? 10_000;

  let repo: RepoCommands | null = null;
  try {
    repo = discoverRepoCommands(process.cwd());
  } catch {
    repo = null;
  }

  const engine = new ExecutionMonitor(
    {
      thresholds: env.config?.thresholds,
      language: env.config?.language,
      conventions: env.config?.conventions ?? true,
    },
    () => repo,
  );

  /** Tool calls this extension blocked (their tool_execution_end errors are
   *  not real command failures and must not feed the failing-command loop). */
  const blockedCalls = new Set<string>();

  /** Progress-report state: awaiting the model's answer → capture as handoff. */
  let awaitingHandoff = false;
  let handoffWritten = false;

  const handleDecisions = (decisions: MonitorDecision[]): void => {
    for (const d of decisions) {
      switch (d.action) {
        case "log":
          log({ type: d.kind, detail: d.detail });
          break;
        case "warn":
          log({ type: d.kind, message: d.message });
          try {
            pi.sendUserMessage(`[harness] ${d.message}`, { deliverAs: "steer" });
          } catch {
            // steer rejected (e.g. mid-transition): logged, not fatal
          }
          break;
        case "progress-report":
          log({ type: d.kind, message: d.message });
          awaitingHandoff = true;
          try {
            pi.sendUserMessage(
              `[harness] ${d.message}\n\nReply with the report only — a short structured paragraph is enough. ` +
                `It will be used to hand your work to the next session if this one is replaced.`,
              { deliverAs: "steer" },
            );
          } catch {
            // logged above; not fatal
          }
          break;
        case "recover":
          // The supervisor owns recovery; we record the marker and stop
          // intervening (steers past this point are noise).
          log({ type: "recovery-needed", kind: d.kind, reason: d.reason });
          break;
        case "block-tool":
          // handled by the tool_call handler (needs the return channel)
          break;
      }
    }
  };

  // --- warm TypeScript language server --------------------------------------
  // One persistent child per worker session, lazy-started by the first tool
  // call. Registration itself is cheap and does no I/O; missing binaries or
  // a non-TypeScript repo produce a clear tool message, never a crash.
  const lsp = registerLspTools(pi, { cwd: process.cwd() });

  // --- supervised bash -------------------------------------------------------
  // Overrides the built-in bash tool: the harness owns the deadline. The
  // agent's timeout is advisory (honored when shorter); every command runs
  // in its own process group and a stalled tree is terminated TERM→KILL
  // with a bounded cleanup — even when the agent supplied no timeout.
  const reportExecEvent = (ev: SupervisedExecEvent): void => {
    if (ev.kind === "timeout") {
      log({
        type: "command-timeout",
        command: ev.command.slice(0, 300),
        timeoutMs: ev.timeoutMs,
        forced: ev.forced,
        survivors: ev.survivors,
      });
    } else if (ev.kind === "spawn-error") {
      log({ type: "spawn-error", command: ev.command.slice(0, 300), error: ev.error });
    }
  };

  pi.registerTool(
    createBashTool(process.cwd(), {
      operations: {
        exec: async (command, cwd, options) => {
          const result = await supervisedExec(command, {
            // pi's bash tool timeout is in seconds (resolveTimeoutMs ×1000
            // happens inside the default local ops — custom ops get the
            // raw input). Advisories are honored, never inflated.
            agentTimeoutMs: options.timeout !== undefined ? options.timeout * 1_000 : undefined,
            harnessTimeoutMs,
            terminationGraceMs: graceMs,
            cleanupTimeoutMs: cleanupMs,
            env: options.env,
            cwd,
            signal: options.signal,
            onData: options.onData,
            onEvent: reportExecEvent,
          });
          return { exitCode: result.exitCode };
        },
      },
    }),
  );

  // --- event wiring ----------------------------------------------------------

  pi.on("session_start", async (_event, ctx) => {
    log({
      type: "session",
      taskId: env.taskId,
      piSessionId: ctx?.sessionManager?.getSessionId?.(),
      cwd: ctx?.cwd ?? process.cwd(),
      repo: repo ? { packageManager: repo.packageManager, scripts: Object.keys(repo.scripts) } : null,
    });
  });

  pi.on("turn_start", async () => {
    handleDecisions(engine.consume({ type: "turn_start" }));
  });

  pi.on("tool_call", async (event) => {
    const streamEvent: StreamEvent = {
      type: "tool_start",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: event.input,
    };
    const decisions = engine.consume(streamEvent);
    const block = decisions.find(
      (d): d is Extract<MonitorDecision, { action: "block-tool" }> =>
        d.action === "block-tool" && d.toolCallId === event.toolCallId,
    );
    if (block) {
      blockedCalls.add(event.toolCallId);
      log({ type: block.kind, blocked: true, toolName: event.toolName, reason: block.reason });
      // Non-block decisions on the same call (e.g. the convention warn that
      // accompanied it) are still logged — the side effects already happened.
      handleDecisions(decisions.filter((d) => d !== block));
      return { block: true, reason: block.reason };
    }
    handleDecisions(decisions);
    return undefined;
  });

  pi.on("tool_execution_end", async (event) => {
    if (blockedCalls.has(event.toolCallId)) {
      blockedCalls.delete(event.toolCallId);
      engine.discardPending(event.toolCallId);
      return; // blocked calls produce error results that are NOT failures
    }
    handleDecisions(
      engine.consume({
        type: "tool_end",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError === true,
        durationMs: event.durationMs,
      }),
    );
  });

  pi.on("message_end", async (event) => {
    const message = event?.message ?? {};
    const role = message.role === "assistant" || message.role === "user" || message.role === "toolResult" ? message.role : "other";
    const text = textFromContent(message.content);
    const usage = message.usage as { totalTokens?: number; cost?: { total?: number } } | undefined;
    const decisions = engine.consume({
      type: "message_end",
      role,
      text,
      model: typeof message.model === "string" ? message.model : undefined,
      provider: typeof message.provider === "string" ? message.provider : undefined,
      usage: {
        totalTokens: typeof usage?.totalTokens === "number" ? usage.totalTokens : undefined,
        costTotal: typeof usage?.cost?.total === "number" ? usage.cost.total : undefined,
      },
    });
    // Handoff capture: the first assistant message after a progress-report
    // request becomes handoff.md (once per episode).
    if (awaitingHandoff && role === "assistant" && text.trim().length > 0) {
      awaitingHandoff = false;
      if (!handoffWritten && env.runDir) {
        try {
          writeFileSync(join(env.runDir, "handoff.md"), text.trim() + "\n");
          handoffWritten = true;
          log({ type: "handoff", chars: text.length });
        } catch {
          // best effort — the deterministic checkpoint still exists
        }
      }
    }
    handleDecisions(decisions);
  });

  pi.on("turn_end", async () => {
    handleDecisions(engine.consume({ type: "turn_end" }));
  });

  pi.on("session_shutdown", async () => {
    log({ type: "session-end", snapshot: engine.snapshot() });
    await lsp.dispose();
  });
}
