/**
 * Execution monitor engine: consumes normalized stream events and emits
 * decisions (warn / block / progress-report / recover). Pure state
 * machine — no I/O, no LLM, fully unit-testable.
 *
 * Consumers:
 * - the in-Pi worker extension (exact view: pre-execution tool_call args,
 *   can block calls and steer the agent), and
 * - the detached supervisor (backstop: tails events.jsonl; enforces
 *   wall-clock limits the agent cannot influence).
 *
 * Both run THIS engine so thresholds and semantics agree by construction.
 *
 * Progress definition (spec §2): observable change, not more text.
 * Credited signals: a successful file mutation that is not churn, a bash
 * command succeeding after a failure, a first-time file touched. Reads
 * never count as progress and never count as loops.
 *
 * Conservative bias: when the engine cannot establish whether progress
 * occurred it does not reset counters — but recover decisions still
 * require the full configured threshold of missing evidence.
 */

import {
  DEFAULT_THRESHOLDS,
  READ_ONLY_TOOLS,
  mutatedPath,
  stableArgs,
  type MonitorDecision,
  type MonitorThresholds,
  type StreamEvent,
} from "./types.ts";
import { assessDeviation, detectGitStash, type RepoCommands } from "./conventions.ts";
import { assessLanguage, DEFAULT_LANGUAGE_CONFIG, type LanguageAssessment, type LanguageConfig } from "./lang.ts";

/** A bash command execution the engine has seen (bounded history). */
export interface CommandRecord {
  command: string;
  isError: boolean;
  seq: number;
}

export interface MonitorSnapshot {
  turns: number;
  toolCalls: number;
  toolErrors: number;
  filesModified: string[];
  commands: CommandRecord[];
  languageAnomalies: number;
  conventionDeviations: number;
  /** Provider/model of the latest assistant message, when reported. */
  provider: string | undefined;
  model: string | undefined;
  totalTokens: number;
  estimatedCostUsd: number;
}

const COMMAND_HISTORY_MAX = 200;

export interface MonitorOptions {
  thresholds?: Partial<MonitorThresholds>;
  language?: Partial<LanguageConfig>;
  /** Enable repository-convention deviation detection (default true). */
  conventions?: boolean;
}

export class ExecutionMonitor {
  private readonly thresholds: MonitorThresholds;
  private readonly languageConfig: LanguageConfig;
  private readonly conventionsEnabled: boolean;

  // --- counters -------------------------------------------------------------
  turns = 0;
  toolCalls = 0;
  toolErrors = 0;
  languageAnomalies = 0;
  conventionDeviations = 0;
  totalTokens = 0;
  estimatedCostUsd = 0;
  provider: string | undefined;
  model: string | undefined;

  // --- identical-tool-call loop state ---------------------------------------
  private lastToolSig: string | null = null;
  private identicalStreak = 0;
  private identicalWarned = false;
  private identicalRecovered = false;

  // --- failing-command state ------------------------------------------------
  private lastFailingCmd: string | null = null;
  private failingStreak = 0;
  private failingWarned = false;
  private failingRecovered = false;

  // --- edit/file state ------------------------------------------------------
  private fileEdits = new Map<string, number>();
  private editsSinceSuccessfulCmd = new Map<string, number>();
  private filesModified = new Set<string>();
  private commands: CommandRecord[] = [];
  private seq = 0;
  private anySuccessfulCmd = false;

  // --- progress state -------------------------------------------------------
  private turnsWithoutProgress = 0;
  private progressSeenThisTurn = false;
  private noProgressWarned = false;
  /** Distinct files already read (first identification = progress). */
  private seenReadPaths = new Set<string>();
  /** Distinct bash commands that have succeeded (first success = progress;
   *  a repeat success of the same command proves nothing new). */
  private seenSuccessfulCmds = new Set<string>();

  // --- language state -------------------------------------------------------
  private consecutiveAnomalies = 0;
  private anomalyActive = false;
  private languageWarned = false;
  lastLanguageAssessment: LanguageAssessment | null = null;

  // --- convention state -----------------------------------------------------
  private deviationsByEstablished = new Map<string, number>();
  private notedDeviations = new Set<string>();
  /** Repo command discovery hook (extension/supervisor supply it). */
  private repoCommands: (() => RepoCommands | null) | null = null;

  // --- pending-call index (tool_call → later tool_end) ----------------------
  private pendingCommands = new Map<string, string>();
  private pendingPaths = new Map<string, string>();
  private pendingReadPaths = new Map<string, string>();

  constructor(
    opts: MonitorOptions = {},
    /** Repo command discovery hook (extension/supervisor supply it). */
    repoCommands: (() => RepoCommands | null) | null = null,
  ) {
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...opts.thresholds };
    this.languageConfig = { ...DEFAULT_LANGUAGE_CONFIG, ...opts.language };
    this.conventionsEnabled = opts.conventions ?? true;
    this.repoCommands = repoCommands;
  }

  /** Consume one event; returns the decisions it provokes. */
  consume(ev: StreamEvent): MonitorDecision[] {
    switch (ev.type) {
      case "session":
        return [];
      case "turn_start":
        this.anomalyActive = false;
        this.progressSeenThisTurn = false;
        return [];
      case "turn_end":
        return this.onTurnEnd();
      case "message_end":
        return this.onMessageEnd(ev);
      case "tool_start":
        return this.onToolStart(ev);
      case "tool_end":
        return this.onToolEnd(ev);
    }
  }

  private onTurnEnd(): MonitorDecision[] {
    this.turns++;
    if (this.progressSeenThisTurn) {
      this.turnsWithoutProgress = 0;
      this.noProgressWarned = false;
      this.progressSeenThisTurn = false;
      return [];
    }
    this.turnsWithoutProgress++;
    const decisions: MonitorDecision[] = [];
    if (this.turnsWithoutProgress === this.thresholds.noProgressWarn) {
      this.noProgressWarned = true;
      decisions.push({
        action: "progress-report",
        kind: "no-progress-warning",
        message:
          `${this.turnsWithoutProgress} turns have passed without observable progress (no file changes, no new ` +
          `command succeeding, no test outcomes). Before continuing: state your current understanding of the ` +
          `problem, what you have changed so far, what you have verified, and your next concrete step. ` +
          `If you are stuck, say so plainly instead of repeating earlier attempts.`,
      });
    } else if (this.turnsWithoutProgress >= this.thresholds.noProgressRecover) {
      decisions.push({
        action: "recover",
        kind: "no-progress-recover",
        reason: `${this.turnsWithoutProgress} turns without observable progress`,
      });
    }
    return decisions;
  }

  private onMessageEnd(ev: Extract<StreamEvent, { type: "message_end" }>): MonitorDecision[] {
    if (ev.role === "assistant") {
      if (ev.model) this.model = ev.model;
      if (ev.provider) this.provider = ev.provider;
      if (ev.usage?.totalTokens) this.totalTokens += ev.usage.totalTokens;
      if (ev.usage?.costTotal) this.estimatedCostUsd += ev.usage.costTotal;
    }
    if (ev.role !== "assistant" || ev.text.length === 0) return [];

    const assessment = assessLanguage(ev.text, this.languageConfig);
    this.lastLanguageAssessment = assessment;
    if (!assessment.anomaly) return [];

    this.languageAnomalies++;
    this.anomalyActive = true;
    this.consecutiveAnomalies++;
    const decisions: MonitorDecision[] = [
      { action: "log", kind: "language-anomaly", detail: `unexpected scripts: ${assessment.unexpected.join(", ")}` },
    ];
    if (!this.languageWarned) {
      this.languageWarned = true;
      decisions.push({
        action: "warn",
        kind: "language-anomaly",
        message:
          "Your previous response was substantially in an unexpected language. Respond in English from now on. " +
          "Tool calls proposed in that response were blocked — restate them with an English explanation.",
      });
    }
    if (this.consecutiveAnomalies >= this.thresholds.languageRecoverAfter) {
      decisions.push({
        action: "recover",
        kind: "language-recover",
        reason: `language drift persisted across ${this.consecutiveAnomalies} assistant messages`,
      });
    }
    return decisions;
  }

  private onToolStart(ev: Extract<StreamEvent, { type: "tool_start" }>): MonitorDecision[] {
    this.toolCalls++;
    const decisions: MonitorDecision[] = [];

    // Index the pending call so tool_end can key results to it.
    if (ev.toolName === "bash" && ev.args && typeof ev.args === "object") {
      const command = (ev.args as Record<string, unknown>)["command"];
      if (typeof command === "string") this.pendingCommands.set(ev.toolCallId, command.trim());
    }
    const path = mutatedPath(ev.toolName, ev.args);
    if (path) this.pendingPaths.set(ev.toolCallId, path);
    if (READ_ONLY_TOOLS.has(ev.toolName) && ev.args && typeof ev.args === "object") {
      const p = (ev.args as Record<string, unknown>)["path"];
      if (typeof p === "string") this.pendingReadPaths.set(ev.toolCallId, p);
    }

    // Language anomaly from the current turn's assistant message: block the
    // response's proposed tool calls (spec §5 step 1).
    if (this.anomalyActive) {
      decisions.push({
        action: "block-tool",
        kind: "language-anomaly",
        toolCallId: ev.toolCallId,
        reason:
          "Blocked: your previous response was substantially in an unexpected language. " +
          "Respond in English, then re-issue this call.",
      });
      return decisions; // blocked calls are not observed further
    }

    // Convention deviation check (pre-execution; bash only).
    if (this.conventionsEnabled && ev.toolName === "bash" && ev.args && typeof ev.args === "object") {
      const command = (ev.args as Record<string, unknown>)["command"];
      if (typeof command === "string") decisions.push(...this.checkConvention(command, ev.toolCallId));
    }

    // Identical-tool-call loop detection (reads excluded — repeated
    // inspection is legitimate).
    if (!READ_ONLY_TOOLS.has(ev.toolName)) {
      const sig = `${ev.toolName}:${stableArgs(ev.args)}`;
      if (sig === this.lastToolSig) {
        this.identicalStreak++;
      } else {
        this.identicalStreak = 1;
        this.identicalWarned = false;
        this.identicalRecovered = false;
      }
      this.lastToolSig = sig;
      if (this.identicalStreak >= this.thresholds.identicalToolCallRecover && !this.identicalRecovered) {
        this.identicalRecovered = true;
        decisions.push({
          action: "recover",
          kind: "loop-recover",
          reason: `${this.identicalStreak} consecutive identical ${ev.toolName} calls`,
        });
      } else if (this.identicalStreak >= this.thresholds.identicalToolCallWarn && !this.identicalWarned) {
        this.identicalWarned = true;
        decisions.push({
          action: "warn",
          kind: "loop-warning",
          message:
            `You have issued the identical ${ev.toolName} call ${this.identicalStreak} times in a row with the ` +
            `same arguments. Repeating it will not change the result. Change something material, run a ` +
            `different verification, or state plainly what is blocking you.`,
        });
      }
    }
    return decisions;
  }

  private checkConvention(command: string, toolCallId: string): MonitorDecision[] {
    const decisions: MonitorDecision[] = [];

    // Worktree safety: Git has ONE stash stack per repository, shared by
    // every worktree. A parallel worker's stash can capture or overwrite
    // another worker's changes, so any `git stash` form is a violation.
    if (detectGitStash(command)) {
      this.conventionDeviations++;
      decisions.push({
        action: "warn",
        kind: "convention-deviation",
        message:
          "Do not use `git stash` in any form — Git shares one stash stack across all worktrees, so another " +
          "worker's stash can collide with yours. If you need to save or set work aside, make a temporary commit " +
          "on your task branch instead.",
        detail: command.slice(0, 200),
      });
    }

    const repo = this.repoCommands?.() ?? null;
    if (!repo) return decisions;
    const assessment = assessDeviation(command, repo);
    if (!assessment.deviation) return decisions;
    this.conventionDeviations++;
    const established = assessment.established[0]!;
    const count = (this.deviationsByEstablished.get(established) ?? 0) + 1;
    this.deviationsByEstablished.set(established, count);
    if (count >= this.thresholds.conventionDeviationBlock) {
      decisions.push({
        action: "block-tool",
        kind: "convention-deviation",
        toolCallId,
        reason: `${assessment.reason}. You have bypassed it ${count} times now. If the repository's command is ` +
          `genuinely broken, run it once as-is, capture the error, and report it in your final answer ` +
          `instead of reconstructing the toolchain yourself.`,
      });
      return decisions;
    }
    if (!this.notedDeviations.has(established)) {
      this.notedDeviations.add(established);
      decisions.push({
        action: "warn",
        kind: "convention-deviation",
        message: `${assessment.reason} (allowed this time; repeated bypasses will be blocked)`,
      });
      return decisions;
    }
    decisions.push({ action: "log", kind: "convention-deviation", detail: command.slice(0, 200) });
    return decisions;
  }

  private onToolEnd(ev: Extract<StreamEvent, { type: "tool_end" }>): MonitorDecision[] {
    const decisions: MonitorDecision[] = [];
    const cmd = this.pendingCommands.get(ev.toolCallId);
    this.pendingCommands.delete(ev.toolCallId);
    const path = this.pendingPaths.get(ev.toolCallId);
    this.pendingPaths.delete(ev.toolCallId);

    if (ev.isError) {
      this.toolErrors++;
      if (cmd !== undefined) {
        if (cmd === this.lastFailingCmd) {
          this.failingStreak++;
        } else {
          this.failingStreak = 1;
          this.failingWarned = false;
          this.failingRecovered = false;
        }
        this.lastFailingCmd = cmd;
        this.pushCommand({ command: cmd, isError: true });
        if (this.failingStreak >= this.thresholds.failingCommandRecover && !this.failingRecovered) {
          this.failingRecovered = true;
          decisions.push({
            action: "recover",
            kind: "loop-recover",
            reason: `the same command failed ${this.failingStreak} times without an intervening change: ${cmd.slice(0, 120)}`,
          });
        } else if (this.failingStreak >= this.thresholds.failingCommandWarn && !this.failingWarned) {
          this.failingWarned = true;
          decisions.push({
            action: "warn",
            kind: "failing-command",
            message:
              `The same command has now failed ${this.failingStreak} times. Re-running it unchanged is not a ` +
              `strategy. Change the input, fix the underlying problem, or report the failure.`,
          });
        }
      }
      return decisions;
    }

    // Success path.
    if (cmd !== undefined) {
      this.pushCommand({ command: cmd, isError: false });
      if (this.lastFailingCmd !== null) {
        // Success after failures = a previously failing operation now
        // works: diagnosis turned into resolution.
        this.markProgress();
        this.lastFailingCmd = null;
        this.failingStreak = 0;
        this.failingWarned = false;
        this.failingRecovered = false;
      }
      this.anySuccessfulCmd = true;
      for (const key of this.editsSinceSuccessfulCmd.keys()) this.editsSinceSuccessfulCmd.set(key, 0);
      // First success of a DISTINCT command is evidence of progress; a
      // repeat success of the same command is not.
      if (!this.seenSuccessfulCmds.has(cmd)) {
        this.seenSuccessfulCmds.add(cmd);
        this.markProgress();
      }
    }
    // First identification of a relevant file (first successful read of a
    // distinct path) counts as progress (spec §2); re-reads do not.
    const readPath = this.pendingReadPaths.get(ev.toolCallId);
    this.pendingReadPaths.delete(ev.toolCallId);
    if (readPath !== undefined && !ev.isError && !this.seenReadPaths.has(readPath)) {
      this.seenReadPaths.add(readPath);
      this.markProgress();
    }
    if (path !== undefined) {
      const firstTouch = !this.filesModified.has(path);
      this.filesModified.add(path);
      const edits = (this.fileEdits.get(path) ?? 0) + 1;
      this.fileEdits.set(path, edits);
      const sinceCmd = (this.editsSinceSuccessfulCmd.get(path) ?? 0) + 1;
      this.editsSinceSuccessfulCmd.set(path, sinceCmd);
      // Edit churn: repeated edits of the same file with no successful
      // command in between — thrash, not progress.
      if (!firstTouch && !this.anySuccessfulCmd && edits >= this.thresholds.editChurnThreshold) {
        decisions.push({
          action: "warn",
          kind: "edit-churn",
          message:
            `You have edited ${path} ${edits} times without running anything that verifies the result. Run the ` +
            `repository's verification command before editing it again, or explain what you expect to change.`,
        });
      } else {
        this.markProgress();
      }
    }
    return decisions;
  }

  private pushCommand(rec: { command: string; isError: boolean }): void {
    this.commands.push({ ...rec, seq: this.seq++ });
    if (this.commands.length > COMMAND_HISTORY_MAX) this.commands.shift();
  }

  private markProgress(): void {
    this.progressSeenThisTurn = true;
    this.turnsWithoutProgress = 0;
    this.noProgressWarned = false;
  }

  /** Manual progress credit (supervisor-only signals, e.g. git diff growth). */
  creditProgress(): void {
    this.markProgress();
  }

  /**
   * Forget a pending call that never really executed (blocked pre-flight).
   * Its error result must not feed the failing-command loop.
   */
  discardPending(toolCallId: string): void {
    this.pendingCommands.delete(toolCallId);
    this.pendingPaths.delete(toolCallId);
    this.pendingReadPaths.delete(toolCallId);
  }

  snapshot(): MonitorSnapshot {
    return {
      turns: this.turns,
      toolCalls: this.toolCalls,
      toolErrors: this.toolErrors,
      filesModified: [...this.filesModified],
      commands: [...this.commands],
      languageAnomalies: this.languageAnomalies,
      conventionDeviations: this.conventionDeviations,
      provider: this.provider,
      model: this.model,
      totalTokens: this.totalTokens,
      estimatedCostUsd: this.estimatedCostUsd,
    };
  }
}
