/**
 * Supervised worker execution — the detached supervisor's implementation
 * stage (spec §2, §4, §6, §7, §8).
 *
 * One monitor loop per worker run: wait bounded on the worker process,
 * tail the captured event stream, run the shared monitor engine, and act:
 *
 * - WARN-level decisions are left to the in-Pi extension (it steers); the
 *   supervisor counts them for observability.
 * - RECOVER decisions (loop / no-progress / language) go through the
 *   bounded escalation ladder: fresh-context recovery (same model), then
 *   the fallback model, then give up and flag intervention required.
 * - Every bash command is backstopped: if a tool_execution_start never
 *   gets its tool_execution_end within the harness deadline + cleanup
 *   margin, the command's process subtree is terminated per-pid (the
 *   agent process itself is not touched) and the event is recorded. This
 *   catches stalls the in-Pi supervised bash cannot see (extension absent,
 *   sandbox wedged) — independently of anything the model does.
 * - Run-level limits (max duration, estimated-cost budget) are enforced
 *   outside the agent: the worker is stopped and intervention recorded.
 *
 * Recovery semantics (spec §7): stop the agent cleanly, verify the
 * process tree is gone, capture a deterministic checkpoint from evidence
 * + live git state, preserve the worktree and branch untouched, and
 * relaunch a fresh pi conversation in the same session with a recovery
 * prompt. Recovery runs live in a subdirectory of the original run dir so
 * the prepared sandbox (gateway, agent dir, seatbelt profile) stays valid.
 */

import { copyFileSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { latestWorkerRun, mutateTaskIf, type Task, type WorkerRole } from "../state.ts";
import {
  PauseClock,
  readHumanInputAnswer,
  readHumanInputRequest,
  summarizeQuestion,
  type HumanInputRequest,
} from "../human-input.ts";
import { clearTaskNeedsInput, markTaskNeedsInput } from "../needs-input.ts";
import { conventionsDocument, reportConventionsDocument } from "../conventions.ts";
import { workspaceMap } from "../workspace.ts";
import { resolveExecution, type Config } from "../config.ts";
import { ExecutionMonitor, type MonitorSnapshot } from "../monitor/engine.ts";
import { PLANNING_INSTRUCTION } from "../plan.ts";
import { REPORT_INSTRUCTION } from "../report.ts";
import { classifyWorker, parseWorkerStream } from "../workers/classify.ts";
import type { MonitorEventKind } from "../monitor/types.ts";
import { streamEventsFromLines } from "../monitor/stream.ts";
import { buildCheckpoint, writeCheckpoint, type GitEvidence } from "../monitor/handoff.ts";
import { planRecovery, buildRecoveryPrompt, type RecoveryConfig } from "../recovery.ts";
import {
  freshTailState,
  parseMonitorLines,
  tailJsonl,
  writeExecutionSummary,
  extractPrUrls,
  type ExecutionSummary,
  type MonitorLogEntry,
  type TailState,
} from "../execution.ts";
import { killPids, type KillTreeResult } from "../proctree.ts";
import { readSubagentUsage } from "../workers/usage.ts";
import {
  ensureTrustedRunDir,
  eventsPathForRun,
  safeReadFile,
  trustedEnvShPath,
  trustedEventsPath,
  trustedExitCodePath,
  trustedPath,
  trustedRunShPath,
  writeFileAtomic,
} from "../trusted.ts";
import {
  processSubagentResearchRequest,
  readSubagentRequest,
  type ResearchSubagentResult,
  type RunResearchSubagentOptions,
} from "../subagent.ts";
import type { WorkerStatus } from "../workers/classify.ts";

export interface SuperviseResult {
  status: WorkerStatus;
  reason?: string;
  /** True when the run lineage exhausted recovery and needs a human. */
  interventionRequired: boolean;
  recoveries: number;
  escalations: number;
  summary: ExecutionSummary | null;
}

export interface GitProbe {
  (worktree: string, base: string | undefined): Promise<GitEvidence>;
}

export interface SuperviseDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  loadTask(taskId: string): Task | undefined;
  save(task: Task): void;
  /** Bounded wait for the current run's worker process (seconds). */
  awaitWorkerExit(sessionId: string, paneId: string, seconds: number): Promise<{ kind: "exited" | "timeout" | "failed"; exitCode: number | null }>;
  /** Close the worker pane after a kill (best-effort). */
  closePane(sessionId: string, paneId: string): Promise<void>;
  /** Relaunch the worker in the task's existing session (relaunchInSession). */
  relaunchInSession(task: Task, fallbackRepoRoot: string, args: string[], label: string): Promise<string>;
  loadConfig(): Config;
  /** Live git evidence for a worktree (status/diffstat). */
  gitEvidence: GitProbe;
  /** Find the OS pid of the process running the run's trusted run.sh. */
  findRunPid(runDir: string): Promise<number | null>;
  /** Find the OS pid of the pi process under a run.sh pid. */
  findPiPid(runShPid: number): Promise<number | null>;
  /** Terminate a specific pid set (per-pid, parent untouched). */
  killPids(pids: number[]): Promise<KillTreeResult>;
  /** Live descendants of a pid (ps ancestry; [] on failure). */
  listDescendants(pid: number): Promise<number[]>;
  notify?(taskId: string, message: string): void;
  /** Run one subagent_research request (tests inject; default: real child). */
  runSubagent?(options: RunResearchSubagentOptions): Promise<ResearchSubagentResult>;
}

/** Poll cadence: bounded worker-exit waits + event tailing. */
const POLL_SECONDS = 5;
/** Margin beyond the harness command deadline before the backstop fires. */
const BACKSTOP_MARGIN_MS = 5_000;
/** Max commands kept for the backstop watch. */
const MAX_WATCHED = 200;

export function owningRootOf(task: Task): string {
  const root = task.repos?.[0]?.repoRoot;
  if (root) return root;
  const parts = task.worktree.split("/").filter(Boolean);
  const name = parts.at(-2)?.replace(/\.worktrees$/, "") ?? "repo";
  return `/${parts.slice(0, -2).join("/")}/${name}`;
}

interface WatchedCommand {
  toolCallId: string;
  command: string;
  startedAt: number;
}

/**
 * Persist a worker's pending ask_human request and notify the human once per
 * request. Returns the request while it exists — the caller must pause all
 * execution-monitor timers and wait. The answer file may already exist while
 * the extension is still clearing the request; in that case the task state
 * was already restored by fader answer, so do not re-mark needs_input.
 */
function pendingHumanInput(
  taskId: string,
  runDir: string,
  deps: SuperviseDeps,
  notified: Set<string>,
): HumanInputRequest | null {
  const request = readHumanInputRequest(runDir);
  if (!request) return null;
  const task = deps.loadTask(taskId);
  let pending = false;
  if (task) {
    const answer = readHumanInputAnswer(runDir, request.requestId);
    const already =
      task.status === "needs_input" && task.needsInput?.requestId === request.requestId;
    if (already) {
      pending = true;
    } else if (!answer) {
      // markTaskNeedsInput refuses stopped/merged tasks: a stale request file
      // from a dead worker must not resurrect needs_input.
      pending = markTaskNeedsInput(owningRootOf(task), taskId, request, runDir, "implementation") !== null;
    }
  }
  if (pending && !notified.has(request.requestId)) {
    notified.add(request.requestId);
    deps.log(
      `[supervise] ${taskId}: needs input — ${summarizeQuestion(request.question)} (fader answer ${taskId})`,
    );
    deps.notify?.(taskId, `needs input — ${summarizeQuestion(request.question)}`);
  }
  return request;
}

/**
 * Gateway port from the trusted launcher env. Never fall back to the
 * worker-writable env.sh/gateway-port: that would let a worker choose which
 * localhost port the sub-agent profile allows.
 */
function gatewayPortForRun(runDir: string): number | undefined {
  const env = safeReadFile(trustedEnvShPath(runDir));
  if (env === null) return undefined;
  const m = /(?:HTTPS?_PROXY|https?_proxy)=['"]?http:\/\/localhost:(\d+)/.exec(env);
  if (!m?.[1]) return undefined;
  const port = Number.parseInt(m[1], 10);
  return Number.isFinite(port) && port > 0 ? port : undefined;
}

/** The run's private pi agent dir (trusted launcher first). */
function agentDirForRun(runDir: string): string {
  const local = join(runDir, "pi-agent");
  try {
    const st = lstatSync(local);
    if (st.isDirectory() && !st.isSymbolicLink()) return local;
  } catch {
    // missing — try the trusted launcher
  }
  for (const file of [trustedRunShPath(runDir), trustedEnvShPath(runDir)]) {
    const text = safeReadFile(file);
    if (text === null) continue;
    const m = /PI_CODING_AGENT_DIR=["']?([^"'\n]+)/.exec(text);
    if (m?.[1]) {
      try {
        const st = lstatSync(m[1]);
        if (st.isDirectory() && !st.isSymbolicLink()) return m[1];
      } catch {
        // missing — try the next source
      }
    }
  }
  // Never hand the child a worker-controlled symlink as its agent dir.
  return trustedPath(runDir, "pi-agent");
}

/** Parent env for the child: private agent dir + the task gateway proxy. */
function subagentParentEnv(runDir: string, gatewayPort: number | undefined): NodeJS.ProcessEnv {
  const proxy = gatewayPort === undefined
    ? {}
    : {
        HTTP_PROXY: `http://localhost:${gatewayPort}`,
        HTTPS_PROXY: `http://localhost:${gatewayPort}`,
        http_proxy: `http://localhost:${gatewayPort}`,
        https_proxy: `http://localhost:${gatewayPort}`,
        ALL_PROXY: `http://localhost:${gatewayPort}`,
        all_proxy: `http://localhost:${gatewayPort}`,
        NO_PROXY: "localhost",
        no_proxy: "localhost",
      };
  // Do not hand the supervisor's whole environment to the child: the host
  // process may carry credentials the worker launcher deliberately omits.
  // The child authenticates from the copied auth.json in its agent dir.
  const base: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "TERM",
    "COLORTERM",
  ]) {
    const value = process.env[key];
    if (value !== undefined) base[key] = value;
  }
  return {
    ...base,
    PI_CODING_AGENT_DIR: agentDirForRun(runDir),
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    PI_OFFLINE: "1",
    CI: "true",
    npm_config_yes: "true",
    ...proxy,
  };
}

/**
 * Service one pending subagent_research request. The worker tool blocks
 * while this runs; the child itself is spawned here, outside the worker
 * sandbox, so it can apply the read-only Seatbelt profile.
 */
async function serviceSubagentRequest(
  task: Task,
  runDir: string,
  deps: SuperviseDeps,
  config: Config,
  exec: ReturnType<typeof resolveExecution>,
): Promise<boolean> {
  if (!readSubagentRequest(runDir)) return false;
  const gatewayPort = gatewayPortForRun(runDir);
  const fresh = deps.loadTask(task.id);
  const model = exec.subagent.model ?? (fresh ? latestWorkerRun(fresh, "implementation")?.model : undefined) ?? config.defaultModel;
  deps.log(`[supervise] ${task.id}: servicing subagent_research request (model ${model})`);
  await processSubagentResearchRequest({
    runDir,
    cwd: task.worktree,
    model,
    maxDurationSeconds: exec.subagent.maxDurationSeconds,
    ...(gatewayPort !== undefined ? { gatewayPort } : {}),
    protectedReadRoots: [
      ...new Set([
        ...(task.repos ?? []).map((repo) => repo.worktree),
        ...(task.contextDirs ?? []),
      ]),
    ],
    parentEnv: subagentParentEnv(runDir, gatewayPort),
    log: (entry) => deps.log(`[supervise] ${task.id}: ${entry["type"]} ${entry["id"] ?? ""}`.trim()),
    ...(deps.runSubagent ? { runner: deps.runSubagent } : {}),
  });
  return true;
}

export async function superviseImplRun(taskId: string, deps: SuperviseDeps): Promise<SuperviseResult> {
  const config = deps.loadConfig();
  const exec = resolveExecution(config.execution);

  // The lineage loop: each iteration watches one worker run to its
  // terminal state; recovery replaces the run and the loop continues.
  for (;;) {
    const task = deps.loadTask(taskId);
    if (!task) {
      return { status: "unknown", reason: "task vanished", interventionRequired: false, recoveries: 0, escalations: 0, summary: null };
    }
    const run = latestWorkerRun(task, "implementation");
    if (!run) {
      return { status: "unknown", reason: "no implementation run", interventionRequired: false, recoveries: 0, escalations: 0, summary: null };
    }
    if (!task.sessionId || !task.agentPaneId) {
      return { status: "unknown", reason: "no live session for the worker", interventionRequired: false, recoveries: 0, escalations: 0, summary: null };
    }

    // Interactive runs are never execution-monitored. The monitor's health
    // model — observable progress per turn (file changes, new commands,
    // first-time reads) — is built for an unattended headless worker. A
    // user-driven session legitimately spends turns on reading, thinking
    // and discussion; a no-progress "recovery" there kills the user's
    // session and relaunches a headless replacement. When a human is
    // present they own the kill switch: plainWait (outcome evidence +
    // gateway lifetime only), same exemption as --monitor=off.
    if (run.mode === "interactive") {
      const outcome = await plainWait(task, run, deps);
      return {
        status: outcome.status,
        reason: outcome.reason,
        interventionRequired: false,
        recoveries: task.execution?.recoveries ?? 0,
        escalations: task.execution?.escalations ?? 0,
        summary: null,
      };
    }

    // Task-level overrides: --fallback-model/--fallback-thinking win over
    // config; --monitor=off disables monitoring (outcomes still recorded).
    const recoveryCfg: RecoveryConfig = {
      ...exec.recovery,
      fallbackModel: task.execution?.fallbackModel ?? exec.recovery.fallbackModel,
      fallbackThinking: task.execution?.fallbackThinking ?? exec.recovery.fallbackThinking,
    };
    if (task.execution?.monitoring === false) {
      const outcome = await plainWait(task, run, deps);
      return {
        status: outcome.status,
        reason: outcome.reason,
        interventionRequired: false,
        recoveries: task.execution?.recoveries ?? 0,
        escalations: task.execution?.escalations ?? 0,
        summary: null,
      };
    }
    const sessionId = run.sessionId ?? task.sessionId;
    const paneId = run.agentPaneId ?? task.agentPaneId;

    const engine = new ExecutionMonitor(
      { thresholds: exec.monitoring.thresholds, language: exec.language },
      null,
    );
    const tailState: { current: TailState } = { current: freshTailState() };
    const watched: WatchedCommand[] = [];
    const summary: ExecutionSummary = {
      taskId,
      runDir: run.dir,
      model: run.model,
      startedAt: run.startedAt,
      turns: 0,
      toolCalls: 0,
      toolErrors: 0,
      commandsExecuted: 0,
      commandTimeouts: 0,
      recoveries: task.execution?.recoveries ?? 0,
      modelEscalations: task.execution?.escalations ?? 0,
      languageAnomalies: 0,
      loopDetections: 0,
      conventionDeviations: 0,
      interventionRequired: false,
      prUrls: [],
      finalStatus: "running",
    };
    // Agent-side evidence (command timeouts, anomalies, deviations).
    let monitorLogOffset = 0;
    let monitorLogConventionDeviations = 0;

    const startMs = deps.now();
    const runtimeClock = new PauseClock(deps.now);
    const durationLimitMs = exec.limits.maxDurationMinutes !== null ? exec.limits.maxDurationMinutes * 60_000 : null;
    let lastDecisionRecovery: { kind: string; reason: string } | null = null;
    let pendingRecovery: { kind: string; reason: string } | null = null;
    const notifiedInput = new Set<string>();

    // --- watch this run -----------------------------------------------------
    let terminal: { status: WorkerStatus; reason?: string } | null = null;
    while (!terminal && !pendingRecovery) {
      // Human escalation gate: the ask_human tool call is blocked inside the
      // worker. Nothing here may count that as a stall, kill a backstop, or
      // trigger recovery/limits while the human is thinking.
      const inputRequest = pendingHumanInput(taskId, run.dir, deps, notifiedInput);
      if (inputRequest) {
        if (runtimeClock.pause()) {
          deps.log(
            `[supervise] ${taskId}: execution-monitor timers paused while awaiting human input ` +
              `(fader answer ${taskId})`,
          );
        }
        const wait = await deps.awaitWorkerExit(sessionId, paneId, POLL_SECONDS);
        if (wait.kind === "exited") {
          terminal = classifyExit(run.dir, wait.exitCode);
          break;
        }
        if (wait.kind === "failed") await deps.sleep(POLL_SECONDS * 1_000);
        continue;
      }
      // Research sub-agents are serviced outside the worker sandbox while
      // the parent tool call waits; they are not stalls or run-away commands.
      await serviceSubagentRequest(task, run.dir, deps, config, exec);

      if (runtimeClock.paused) {
        const pausedMs = runtimeClock.resume();
        // A paused command is not a stalled one: restart its backstop window
        // from the resume point instead of firing immediately.
        for (const w of watched) w.startedAt = deps.now();
        deps.log(
          `[supervise] ${taskId}: human input received — execution-monitor timers resumed ` +
            `(paused ${Math.round(pausedMs / 1_000)}s)`,
        );
        const fresh = deps.loadTask(taskId);
        if (fresh?.status === "needs_input" && fresh.needsInput?.runDir === run.dir) {
          // Request vanished without an answer (tool cancellation): do not
          // leave the task pinned to needs_input forever.
          if (clearTaskNeedsInput(owningRootOf(fresh), taskId)) {
            deps.log(`[supervise] ${taskId}: input request disappeared — resuming worker`);
          }
        }
      }

      const wait = await deps.awaitWorkerExit(sessionId, paneId, POLL_SECONDS);

      // The request may have been written during the bounded wait. Pause
      // before this iteration's backstop/limit checks can see it as a stall.
      if (pendingHumanInput(taskId, run.dir, deps, notifiedInput)) {
        if (runtimeClock.pause()) {
          deps.log(
            `[supervise] ${taskId}: execution-monitor timers paused while awaiting human input ` +
              `(fader answer ${taskId})`,
          );
        }
        if (wait.kind === "exited") {
          terminal = classifyExit(run.dir, wait.exitCode);
          break;
        }
        if (wait.kind === "failed") await deps.sleep(POLL_SECONDS * 1_000);
        continue;
      }

      // 1. Event tail → engine.
      const tail = tailJsonl(eventsPathForRun(run.dir), tailState.current);
      tailState.current = tail.state;
      if (tail.lines.length > 0) {
        for (const ev of streamEventsFromLines(tail.lines)) {
          const decisions = engine.consume(ev);
          if (ev.type === "tool_start" && ev.toolName === "bash") {
            const command = ev.args && typeof ev.args === "object" ? String((ev.args as Record<string, unknown>)["command"] ?? "") : "";
            watched.push({ toolCallId: ev.toolCallId, command, startedAt: deps.now() });
            if (watched.length > MAX_WATCHED) watched.shift();
          }
          if (ev.type === "tool_end") {
            const idx = watched.findIndex((w) => w.toolCallId === ev.toolCallId);
            if (idx >= 0) watched.splice(idx, 1);
          }
          for (const d of decisions) {
            if (d.action === "recover") {
              pendingRecovery = { kind: d.kind, reason: d.reason };
            } else if (d.action === "log" || d.action === "warn") {
              if (d.kind === "loop-recover" || d.kind === "loop-warning") summary.loopDetections++;
            }
          }
        }
        const snap = engine.snapshot();
        summary.turns = snap.turns;
        summary.toolCalls = snap.toolCalls;
        summary.toolErrors = snap.toolErrors;
        summary.commandsExecuted = snap.commands.length;
        summary.languageAnomalies = snap.languageAnomalies;
        // The supervisor sees git-stash violations directly in the raw
        // stream; the extension also logs them. Take the larger count so
        // one violation is not counted twice.
        summary.conventionDeviations = Math.max(snap.conventionDeviations, monitorLogConventionDeviations);
        summary.usage = { totalTokens: snap.totalTokens, estimatedCostUsd: snap.estimatedCostUsd };
        if (snap.model) summary.model = snap.model;
        if (snap.provider) summary.provider = snap.provider;
        writeExecutionSummary(run.dir, summary);
      }

      // 2. Monitor log (agent-side evidence) — read incrementally.
      const logEntries = readMonitorLogFrom(run.dir, monitorLogOffset);
      monitorLogOffset = logEntries.nextOffset;
      for (const entry of logEntries.entries) {
        if (entry.type === "command-timeout") summary.commandTimeouts++;
        if (entry.type === "convention-deviation") monitorLogConventionDeviations++;
        if (entry.type === "recovery-needed" && !pendingRecovery) {
          pendingRecovery = { kind: String(entry.kind ?? "unknown"), reason: String(entry.reason ?? "agent flagged recovery") };
        }
      }
      summary.conventionDeviations = Math.max(summary.conventionDeviations, monitorLogConventionDeviations);

      // 2b. Research sub-agents: attribute their token/cost usage to this
      // parent run so limits, fader cost and fader diff include delegated work.
      const subagentUsage = readSubagentUsage(run.dir);
      const snapUsage = engine.snapshot();
      summary.usage = {
        totalTokens: snapUsage.totalTokens + (subagentUsage?.totalTokens ?? 0),
        estimatedCostUsd: snapUsage.estimatedCostUsd + (subagentUsage?.costUsd ?? 0),
      };
      if (subagentUsage) writeExecutionSummary(run.dir, summary);

      // 3. Command backstop: tool_start with no tool_end past deadline.
      if (exec.process.commandTimeoutSeconds !== null && watched.length > 0) {
        const deadlineMs = exec.process.commandTimeoutSeconds * 1_000 + graceOf(exec.process.terminationGraceSeconds) + BACKSTOP_MARGIN_MS;
        const stalled = watched.filter((w) => deps.now() - w.startedAt > deadlineMs);
        if (stalled.length > 0) {
          await backstopKill(stalled, run.dir, deps, summary);
          const killedIds = new Set(stalled.map((w) => w.toolCallId));
          for (let i = watched.length - 1; i >= 0; i--) {
            if (killedIds.has(watched[i]!.toolCallId)) watched.splice(i, 1);
          }
          summary.commandTimeouts += stalled.length;
        }
      }

      // 4. Run-level limits (outside the agent's control).
      if (durationLimitMs !== null && runtimeClock.elapsed(startMs) > durationLimitMs) {
        deps.log(`[supervise] ${taskId}: max duration exceeded — stopping worker`);
        await stopWorker(task, run.dir, sessionId, paneId, deps);
        summary.interventionRequired = true;
        summary.finalStatus = "interrupted";
        summary.finalReason = `max duration ${exec.limits.maxDurationMinutes}m exceeded`;
        summary.endedAt = new Date().toISOString();
        writeExecutionSummary(run.dir, summary);
        markIntervention(taskId, deps, `max duration ${exec.limits.maxDurationMinutes}m exceeded`);
        return { status: "interrupted", reason: summary.finalReason, interventionRequired: true, recoveries: summary.recoveries, escalations: summary.modelEscalations, summary };
      }
      if (exec.limits.maxEstimatedCostUsd !== null && (summary.usage?.estimatedCostUsd ?? 0) > exec.limits.maxEstimatedCostUsd) {
        deps.log(`[supervise] ${taskId}: estimated cost budget exceeded — stopping worker`);
        await stopWorker(task, run.dir, sessionId, paneId, deps);
        summary.interventionRequired = true;
        summary.finalStatus = "interrupted";
        summary.finalReason = `estimated cost exceeded $${exec.limits.maxEstimatedCostUsd}`;
        summary.endedAt = new Date().toISOString();
        writeExecutionSummary(run.dir, summary);
        markIntervention(taskId, deps, summary.finalReason);
        return { status: "interrupted", reason: summary.finalReason, interventionRequired: true, recoveries: summary.recoveries, escalations: summary.modelEscalations, summary };
      }

      // 5. Worker exited?
      if (wait.kind === "exited") {
        const outcome = classifyExit(run.dir, wait.exitCode);
        terminal = outcome;
        break;
      }
      if (wait.kind === "failed") {
        // Wait infrastructure died (server restart): bounded backoff, then
        // re-arm. Never a hot loop.
        await deps.sleep(POLL_SECONDS * 1_000);
      }
    }

    if (terminal) {
      // Terminal for this run: record and return (no recovery for a run
      // that exited on its own — spawn/retry handle restarts; supervisor
      // recovery is for LIVE unhealthy states).
      summary.finalStatus = terminal.status;
      summary.finalReason = terminal.reason;
      summary.endedAt = new Date().toISOString();
      summary.prUrls = prUrlsFromStream(run.dir);
      writeExecutionSummary(run.dir, summary);
      deps.log(`[supervise] ${taskId}: run ${basename(run.dir)} → ${terminal.status}${terminal.reason ? ` (${terminal.reason})` : ""}`);
      return {
        status: terminal.status,
        reason: terminal.reason,
        interventionRequired: false,
        recoveries: summary.recoveries,
        escalations: summary.modelEscalations,
        summary,
      };
    }

    if (pendingRecovery) {
      // A recover decision fired while the worker is still running.
      const plan = planRecovery(
        pendingRecovery.kind as MonitorEventKind,
        pendingRecovery.reason,
        {
          attempts: task.execution?.recoveries ?? 0,
          escalations: task.execution?.escalations ?? 0,
          pastRecoveryOutcomes: (task.workers ?? [])
            .filter((w) => w.recoveredFrom !== undefined)
            .map((w) => w.outcome ?? "unknown"),
          currentRunIsRecovery: run.recoveredFrom !== undefined,
        },
        recoveryCfg,
      );
      if (plan.action === "give-up") {
        deps.log(`[supervise] ${taskId}: recovery refused — ${plan.reason}`);
        await stopWorker(task, run.dir, sessionId, paneId, deps);
        summary.interventionRequired = true;
        summary.finalStatus = "interrupted";
        summary.finalReason = `intervention required: ${pendingRecovery.reason} (${plan.reason})`;
        summary.endedAt = new Date().toISOString();
        writeExecutionSummary(run.dir, summary);
        markIntervention(taskId, deps, `${pendingRecovery.reason}; ${plan.reason}`);
        deps.notify?.(taskId, `worker stopped — intervention required (${pendingRecovery.reason})`);
        return { status: "interrupted", reason: summary.finalReason, interventionRequired: true, recoveries: summary.recoveries, escalations: summary.modelEscalations, summary };
      }
      const recovered = await performRecovery(taskId, run.dir, pendingRecovery, plan, engine.snapshot(), deps, exec);
      if (!recovered) {
        summary.interventionRequired = true;
        summary.finalStatus = "interrupted";
        summary.finalReason = "recovery launch failed";
        summary.endedAt = new Date().toISOString();
        writeExecutionSummary(run.dir, summary);
        markIntervention(taskId, deps, "recovery launch failed");
        deps.notify?.(taskId, "worker stopped — recovery launch failed, intervention required");
        return { status: "interrupted", reason: "recovery launch failed", interventionRequired: true, recoveries: summary.recoveries, escalations: summary.modelEscalations, summary };
      }
      // Loop continues with the new run (latest worker entry).
      continue;
    }
  }
}

function graceOf(terminationGraceSeconds: number): number {
  return (terminationGraceSeconds + 10) * 1_000; // grace + cleanup + margin
}

/**
 * Rewrite selected `export KEY=value` lines in an env.sh (shell-quoted
 * single-quote form, same as lib/workers/store.ts writeWorkerEnv).
 * Missing keys are appended; the file is left untouched on read failure.
 */
function rewriteEnvSh(path: string, overrides: Record<string, string>): void {
  const text = safeReadFile(path);
  if (text === null) return; // env.sh absent (legacy run): nothing to repoint
  const lines = text.split("\n");
  const quoted = (k: string, v: string): string => `export ${k}='${v.replace(/'/g, "'\\''")}'`;
  const seen = new Set<string>();
  const out = lines.map((line) => {
    const m = /^export ([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (!m || !(m[1]! in overrides)) return line;
    const k = m[1]!;
    seen.add(k);
    return quoted(k, overrides[k]!);
  });
  for (const [k, v] of Object.entries(overrides)) {
    if (!seen.has(k)) out.push(quoted(k, v));
  }
  writeFileAtomic(path, out.join("\n"), { tempDir: dirname(path) });
}

/** Plain (unmonitored) wait: outcomes only, no tail, no backstops. */
async function plainWait(
  task: Task,
  run: NonNullable<ReturnType<typeof latestWorkerRun>>,
  deps: SuperviseDeps,
): Promise<{ status: WorkerStatus; reason?: string }> {
  const sessionId = run.sessionId ?? task.sessionId!;
  const paneId = run.agentPaneId ?? task.agentPaneId!;
  const notifiedInput = new Set<string>();
  const config = deps.loadConfig();
  const exec = resolveExecution(config.execution);
  for (;;) {
    // Even unmonitored workers escalate through the same task/IPC path; only
    // the timer machinery is absent here.
    if (!pendingHumanInput(task.id, run.dir, deps, notifiedInput)) {
      const fresh = deps.loadTask(task.id);
      if (
        fresh?.status === "needs_input" &&
        fresh.needsInput?.runDir === run.dir &&
        readHumanInputAnswer(run.dir, fresh.needsInput.requestId) === null
      ) {
        clearTaskNeedsInput(owningRootOf(fresh), task.id);
      }
    }
    // Monitoring may be off, but subagent_research still needs the
    // supervisor to run its read-only child outside the sandbox.
    await serviceSubagentRequest(task, run.dir, deps, config, exec);
    const wait = await deps.awaitWorkerExit(sessionId, paneId, 15);
    if (wait.kind === "exited") return classifyExit(run.dir, wait.exitCode);
    if (wait.kind === "failed") await deps.sleep(5_000);
  }
}

/** Incrementally read monitor.jsonl (returns parsed entries + new offset). */
function readMonitorLogFrom(runDir: string, offset: number): { entries: MonitorLogEntry[]; nextOffset: number } {
  const path = join(runDir, "monitor.jsonl");
  const text = safeReadFile(path);
  if (text === null) return { entries: [], nextOffset: offset };
  const safeOffset = text.length < offset ? 0 : offset;
  const chunk = text.slice(safeOffset);
  const parts = chunk.split("\n");
  const pending = parts.pop() ?? "";
  const complete = parts.filter((l) => l.trim().length > 0);
  return { entries: parseMonitorLines(complete), nextOffset: text.length - pending.length };
}

/** Classify an exited run from its captured events (exit code secondary). */
function classifyExit(runDir: string, exitCode: number | null): { status: WorkerStatus; reason?: string } {
  const text = safeReadFile(eventsPathForRun(runDir));
  if (text === null) return { status: "unknown", reason: "unreadable event stream" };
  const { events } = parseWorkerStream(text);
  const outcome = classifyWorker(events, exitCode);
  return { status: outcome.status, reason: outcome.reason };
}

/** PR URLs from the run's assistant prose (best-effort association). */
function prUrlsFromStream(runDir: string): string[] {
  const text = safeReadFile(eventsPathForRun(runDir));
  return text === null ? [] : extractPrUrls(text);
}

/** Stop the worker: kill the run.sh tree, close the pane. Never touches
 *  worktrees/branches. */
async function stopWorker(task: Task, runDir: string, sessionId: string, paneId: string, deps: SuperviseDeps): Promise<void> {
  try {
    const pid = await deps.findRunPid(runDir);
    if (pid !== null) {
      const result = await deps.killPids([pid, ...(await deps.listDescendants(pid))]);
      if (result.survived.length > 0) {
        deps.log(`[supervise] ${task.id}: ${result.survived.length} process(es) survived termination: ${result.survived.join(", ")}`);
      }
    }
  } catch (err) {
    deps.log(`[supervise] ${task.id}: worker stop error (continuing): ${err instanceof Error ? err.message : String(err)}`);
  }
  await deps.closePane(sessionId, paneId).catch(() => undefined);
}

/** Backstop: terminate the stalled command's subtree (pi itself untouched). */
async function backstopKill(
  stalled: WatchedCommand[],
  runDir: string,
  deps: SuperviseDeps,
  summary: ExecutionSummary,
): Promise<WatchedCommand[]> {
  const runShPid = await deps.findRunPid(runDir);
  const killed: WatchedCommand[] = [];
  if (runShPid === null) {
    deps.log(`[supervise] backstop: could not locate worker pid for ${runDir} (unknown, not killed)`);
    return killed;
  }
  const piPid = await deps.findPiPid(runShPid);
  if (piPid === null) {
    deps.log(`[supervise] backstop: could not locate pi under run pid ${runShPid} (unknown, not killed)`);
    return killed;
  }
  const targetPids = await deps.listDescendants(piPid);
  if (targetPids.length === 0) {
    // Nothing alive below pi: the tool result just hasn't arrived — not a
    // stalled process. Do not count.
    return killed;
  }
  deps.log(`[supervise] backstop: terminating ${targetPids.length} stalled command process(es)`);
  const result = await deps.killPids(targetPids);
  for (const w of stalled) {
    killed.push(w);
    if (result.survived.length > 0) {
      deps.log(`[supervise] backstop: ${result.survived.length} process(es) survived SIGKILL — reported, not hidden`);
    }
  }
  void summary;
  return killed;
}

/**
 * Fresh-context recovery (spec §7): kill the worker, verify cleanup,
 * checkpoint, relaunch a fresh conversation in the same session. Returns
 * false when the relaunch failed (caller marks intervention).
 */
async function performRecovery(
  taskId: string,
  prevRunDir: string,
  decision: { kind: string; reason: string },
  plan: Extract<ReturnType<typeof planRecovery>, { action: "recover" }>,
  snapshot: MonitorSnapshot,
  deps: SuperviseDeps,
  exec: ReturnType<typeof resolveExecution>,
): Promise<boolean> {
  const config = deps.loadConfig();

  // CAS claim: exactly one supervisor recovers at a time.
  const claimed = mutateTaskIf(owningRootOfTask(deps, taskId), taskId, (fresh) => fresh.execution?.recoveryInProgress !== true, (fresh) => {
    fresh.execution = {
      ...fresh.execution,
      recoveryInProgress: true,
      lastRecoveryReason: decision.reason,
    };
  });
  if (!claimed) {
    deps.log(`[supervise] ${taskId}: another recovery is in progress — standing down`);
    return false;
  }

  try {
    const task = deps.loadTask(taskId);
    if (!task) return false;
    const run = latestWorkerRun(task, "implementation");
    if (!run || !task.sessionId || !task.agentPaneId) return false;
    const sessionId = run.sessionId ?? task.sessionId;
    const paneId = run.agentPaneId ?? task.agentPaneId;

    // 1. Stop the current agent execution cleanly and verify cleanup.
    deps.log(`[supervise] ${taskId}: recovery attempt ${plan.attempt} (${decision.kind}: ${decision.reason})`);
    const pid = await deps.findRunPid(run.dir);
    if (pid !== null) {
      const result = await deps.killPids([pid, ...(await deps.listDescendants(pid))]);
      if (result.survived.length > 0) {
        deps.log(`[supervise] ${taskId}: ${result.survived.length} process(es) survived cleanup: ${result.survived.join(", ")}`);
      }
    }
    await deps.closePane(sessionId, paneId).catch(() => undefined);

    // Finalize the replaced run's execution summary: it did not end on its
    // own — it was replaced by this recovery.
    try {
      const prevSummary: ExecutionSummary = {
        taskId,
        runDir: run.dir,
        model: run.model,
        startedAt: run.startedAt,
        turns: snapshot.turns,
        toolCalls: snapshot.toolCalls,
        toolErrors: snapshot.toolErrors,
        commandsExecuted: snapshot.commands.length,
        commandTimeouts: 0,
        recoveries: claimed.execution?.recoveries ?? 0,
        modelEscalations: claimed.execution?.escalations ?? 0,
        languageAnomalies: snapshot.languageAnomalies,
        loopDetections: 0,
        conventionDeviations: snapshot.conventionDeviations,
        interventionRequired: false,
        usage: (() => {
          const subagent = readSubagentUsage(run.dir);
          return {
            totalTokens: snapshot.totalTokens + (subagent?.totalTokens ?? 0),
            estimatedCostUsd: snapshot.estimatedCostUsd + (subagent?.costUsd ?? 0),
          };
        })(),
        prUrls: [],
        finalStatus: "interrupted",
        finalReason: `replaced by fresh-context recovery (${decision.kind}: ${decision.reason})`,
        endedAt: new Date().toISOString(),
      };
      writeExecutionSummary(run.dir, prevSummary);
    } catch {
      // best effort: the checkpoint below still carries the evidence
    }

    // 2. Deterministic checkpoint from evidence + live git state. The
    //    worktree is never touched — git evidence is read-only.
    const repos = task.repos ?? [{ repoRoot: owningRootOfTask(deps, taskId), worktree: task.worktree, branch: task.branch }];
    const git = await deps.gitEvidence(repos[0]!.worktree, repos[0]!.base).catch(() => ({ status: "", diffStat: "", hasUncommittedChanges: false }));
    const checkpoint = buildCheckpoint({
      taskId,
      issue: task.issue,
      prompt: run.prompt ?? "(prompt not recorded — see the original spawn command)",
      snapshot,
      git,
      branch: repos[0]!.branch,
      base: repos[0]!.base,
      worktree: repos[0]!.worktree,
      attempt: plan.attempt,
      reason: decision.reason,
    });
    writeCheckpoint(run.dir, checkpoint);

    // 3. Model-authored handoff (may not exist — the deterministic
    //    checkpoint is the fallback). It is worker-authored content, but the
    //    read itself must not follow a worker-created symlink.
    const handoff = safeReadFile(join(run.dir, "handoff.md")) ?? undefined;

    // 4. New run dir inside the previous run dir: the prepared sandbox
    //    (gateway, agent dir, seatbelt profile paths) stays valid — its
    //    writable paths still cover the parent run dir.
    const newRunDir = join(run.dir, `recovery-${plan.attempt}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    mkdirSync(newRunDir, { recursive: true });
    // Never reuse launcher files from the worker-writable run dir. Only the
    // supervisor-owned copies are safe to source/execute.
    const oldRunSh = trustedRunShPath(run.dir);
    const oldEnvSh = trustedEnvShPath(run.dir);
    if (!existsSync(oldRunSh) || !existsSync(oldEnvSh)) {
      deps.log(
        `[supervise] ${taskId}: refusing recovery — run has no trusted launcher ` +
          `(legacy/unsafe run dir); intervention required`,
      );
      return false;
    }
    const newTrustedDir = ensureTrustedRunDir(newRunDir);
    copyFileSync(oldRunSh, join(newTrustedDir, "run.sh"));
    copyFileSync(oldEnvSh, join(newTrustedDir, "env.sh"));
    // Repoint the trusted env.sh's monitor paths at this run dir — otherwise
    // the recovery run's extension would append its evidence to the old
    // run's monitor.jsonl where the supervisor is not looking.
    rewriteEnvSh(trustedEnvShPath(newRunDir), {
      FADER_MONITOR_LOG: join(newRunDir, "monitor.jsonl"),
      FADER_RUN_DIR: newRunDir,
    });

    // 5. Recovery prompt: original task + recovery instructions + evidence
    //    + conventions + workspace map (mirrors spawn's composition).
    //    plan-only runs keep their constraint: without the planning
    //    instruction a recovered run would start implementing in a
    //    read-only worktree.
    const compact = { ...checkpoint, task: { prompt: "(included above)" } };
    const taskRepos = task.repos ?? [];
    const prompt =
      buildRecoveryPrompt({
        taskId,
        issue: task.issue,
        prompt: run.prompt ?? "(prompt not recorded — see the original spawn command)",
        checkpointSummary: JSON.stringify(compact, null, 2),
        handoff,
        reason: decision.reason,
        base: repos[0]!.base,
      }) +
      (taskRepos.length > 1 ? "\n\n---\n\n" + workspaceMap(taskRepos) : "") +
      "\n\n---\n\n" +
      (run.reportOf ? reportConventionsDocument(config.prompts) : conventionsDocument(config.prompts)) +
      (run.planOf
        ? "\n\n---\n\n" + PLANNING_INSTRUCTION
        : run.reportOf
          ? "\n\n---\n\n" + REPORT_INSTRUCTION
          : "");

    // 6. Model: escalate only when the plan says so (budget-capped).
    const model = plan.escalate ? (plan.model ?? run.model ?? config.defaultModel) : (run.model ?? config.defaultModel);
    const thinking = plan.escalate ? (plan.thinking ?? config.defaultThinking) : (run.thinking ?? config.defaultThinking);
    deps.log(`[supervise] ${taskId}: relaunching fresh conversation (model ${model}${plan.escalate ? ", ESCALATED" : ""})`);

    // 7. Relaunch in the same session — a fresh pi conversation (no
    //    --session ref), continuing from the current repo state.
    const eventsPath = trustedEventsPath(newRunDir);
    const exitCodePath = trustedExitCodePath(newRunDir);
    const runShPath = trustedRunShPath(newRunDir);
    const workerArgs = ["bash", runShPath, task.worktree, eventsPath, exitCodePath, model, thinking, prompt];
    await deps.relaunchInSession(claimed, owningRootOfTask(deps, taskId), workerArgs, "Worker");

    // 8. Record the new run + recovery bookkeeping.
    const recorded = mutateTaskIf(owningRootOfTask(deps, taskId), taskId, (fresh) => fresh.execution?.recoveryInProgress === true, (fresh) => {
      fresh.workers = [
        ...(fresh.workers ?? []),
        {
          dir: newRunDir,
          startedAt: new Date().toISOString(),
          role: "implementation" as WorkerRole,
          prompt: run.prompt,
          model,
          thinking,
          recoveredFrom: run.dir,
          escalated: plan.escalate || undefined,
          ...(run.planOf ? { planOf: run.planOf } : {}),
          ...(run.reportOf ? { reportOf: run.reportOf } : {}),
        },
      ];
      fresh.execution = {
        ...fresh.execution,
        recoveryInProgress: false,
        recoveries: (fresh.execution?.recoveries ?? 0) + 1,
        escalations: (fresh.execution?.escalations ?? 0) + (plan.escalate ? 1 : 0),
        lastRecoveryReason: decision.reason,
      };
      if (fresh.status === "starting") fresh.status = "running";
    });
    if (!recorded) {
      deps.log(`[supervise] ${taskId}: lost the recovery bookkeeping race — task state may need fader doctor`);
      return false;
    }
    deps.notify?.(taskId, `recovered (${decision.kind}) — fresh session with ${model}`);
    return true;
  } finally {
    // Clear the CAS guard if anything above threw before the record step.
    mutateTaskIf(owningRootOfTask(deps, taskId), taskId, (fresh) => fresh.execution?.recoveryInProgress === true, (fresh) => {
      fresh.execution = { ...fresh.execution, recoveryInProgress: false };
    });
  }
}

/** Mark a task as requiring human intervention (idempotent). */
function markIntervention(taskId: string, deps: SuperviseDeps, reason: string): void {
  const task = deps.loadTask(taskId);
  if (!task) return;
  mutateTaskIf(owningRootOfTask(deps, taskId), taskId, (fresh) => fresh.execution?.interventionRequired !== true, (fresh) => {
    fresh.execution = { ...fresh.execution, interventionRequired: true, lastRecoveryReason: reason };
    if (fresh.status === "running" || fresh.status === "starting" || fresh.status === "needs_input") {
      fresh.status = "stopped";
    }
    delete fresh.needsInput;
  });
}

function owningRootOfTask(deps: SuperviseDeps, taskId: string): string {
  const task = deps.loadTask(taskId);
  if (!task) throw new Error(`task ${taskId} vanished`);
  return owningRootOf(task);
}
