/**
 * Deterministic execution checkpoint (handoff) — a durable representation
 * of a worker's progress independent of its conversation history (spec §6).
 *
 * Written by the supervisor from observable evidence (the monitor engine's
 * snapshot over the captured event stream + live git state). It contains no
 * transcript: a different model starting a fresh conversation
 * gets the task, the evidence, and the next recommended action — the diff
 * itself carries the rest.
 *
 * A model-authored handoff (captured by the worker extension when a
 * progress report was requested) is stored alongside as handoff.md and
 * included in recovery prompts when present — understanding/hypothesis are
 * things only the model knows, evidence is what the harness knows.
 *
 * Writes are atomic (tmp + rename) so a crash mid-write never yields a
 * torn checkpoint.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  ensureTrustedRunDir,
  isTrustedRun,
  safeReadFile,
  trustedCheckpointPath,
  writeFileAtomic,
} from "../trusted.ts";
import type { MonitorSnapshot } from "./engine.ts";

export interface Checkpoint {
  taskId: string;
  /** Canonical Linear issue identifier, when the task has one. */
  issue?: string;
  updatedAt: string;
  /** Lightweight execution phase — informational, inferred from evidence.
   *  not a rigid state machine: it describes what the evidence shows. */
  phase: "investigating" | "planning" | "implementing" | "verifying" | "reviewing" | "completed";
  task: {
    /** The original prompt (verbatim, for the recovery prompt). */
    prompt: string;
  };
  evidence: {
    turns: number;
    toolCalls: number;
    toolErrors: number;
    filesModified: string[];
    /** Most recent commands, oldest first (bounded). */
    recentCommands: Array<{ command: string; isError: boolean }>;
    /** Failure messages seen on recent failing commands. */
    knownFailures: string[];
    languageAnomalies: number;
    conventionDeviations: number;
  };
  git: {
    worktree: string;
    branch: string;
    base?: string;
    /** `git status --porcelain` output (uncommitted state). */
    status: string;
    /** `git diff <base> --stat` tail (bounded). */
    diffStat: string;
    hasUncommittedChanges: boolean;
  };
  recovery: {
    /** Recovery attempt this checkpoint was written for (0-based). */
    attempt: number;
    reason: string;
  };
}

export interface GitEvidence {
  status: string;
  diffStat: string;
  hasUncommittedChanges: boolean;
}

export function inferPhase(snap: MonitorSnapshot): Checkpoint["phase"] {
  const commands = snap.commands;
  const testLike = commands.filter((c) => isTestLike(c.command));
  const anyEdit = snap.filesModified.length > 0;
  if (commands.length === 0 && !anyEdit) return "investigating";
  if (testLike.length > 0 && anyEdit) return "verifying";
  if (anyEdit) return "implementing";
  if (testLike.length > 0) return "verifying";
  return "investigating";
}

function isTestLike(command: string): boolean {
  const c = command.toLowerCase();
  return /(^|\s|-)(test|spec|jest|vitest|pytest|cargo test|go test|check|typecheck|lint)/.test(c);
}

/** Build the checkpoint object. Pure — callers supply git evidence. */
export function buildCheckpoint(input: {
  taskId: string;
  issue?: string;
  prompt: string;
  snapshot: MonitorSnapshot;
  git: GitEvidence;
  branch: string;
  base?: string;
  worktree: string;
  attempt: number;
  reason: string;
}): Checkpoint {
  const snap = input.snapshot;
  const recent = snap.commands.slice(-15);
  return {
    taskId: input.taskId,
    issue: input.issue,
    updatedAt: new Date().toISOString(),
    phase: inferPhase(snap),
    task: { prompt: input.prompt },
    evidence: {
      turns: snap.turns,
      toolCalls: snap.toolCalls,
      toolErrors: snap.toolErrors,
      filesModified: snap.filesModified,
      recentCommands: recent.map((c) => ({ command: c.command.slice(0, 200), isError: c.isError })),
      knownFailures: recent
        .filter((c) => c.isError)
        .map((c) => c.command.slice(0, 200))
        .slice(-5),
      languageAnomalies: snap.languageAnomalies,
      conventionDeviations: snap.conventionDeviations,
    },
    git: {
      worktree: input.worktree,
      branch: input.branch,
      base: input.base,
      status: input.git.status.slice(0, 4_000),
      diffStat: input.git.diffStat.slice(0, 2_000),
      hasUncommittedChanges: input.git.hasUncommittedChanges,
    },
    recovery: { attempt: input.attempt, reason: input.reason },
  };
}

/**
 * Checkpoint write: authoritative copy in the supervisor-owned tree plus a
 * compatibility mirror in the run dir. Readers prefer the trusted copy.
 */
export function writeCheckpoint(dir: string, checkpoint: Checkpoint): string {
  const body = JSON.stringify(checkpoint, null, 2) + "\n";
  mkdirSync(dir, { recursive: true });
  const trustedDir = ensureTrustedRunDir(dir);
  writeFileAtomic(trustedCheckpointPath(dir), body, { tempDir: trustedDir });
  const mirror = join(dir, "checkpoint.json");
  try {
    writeFileAtomic(mirror, body, { tempDir: trustedDir });
  } catch {
    // trusted copy is authoritative
  }
  return mirror;
}

function parseCheckpoint(text: string | null): Checkpoint | null {
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as Checkpoint;
    if (typeof parsed.taskId !== "string" || typeof parsed.updatedAt !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Read the latest checkpoint; trusted first, legacy mirror second. */
export function readCheckpoint(dir: string): Checkpoint | null {
  const trusted = parseCheckpoint(safeReadFile(trustedCheckpointPath(dir)));
  if (trusted) return trusted;
  // New runs ignore a forged run-dir mirror; only legacy runs read it.
  if (isTrustedRun(dir)) return null;
  return parseCheckpoint(safeReadFile(join(dir, "checkpoint.json")));
}
