import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { discoverRepoCommands } from "../monitor/conventions.ts";
import type { ChallengeVerdict } from "../state.ts";
import type { Mutant } from "./diff.ts";

export type MutantStatus = "killed" | "survived" | "timeout" | "error";

export interface MutantResult extends Mutant {
  status: MutantStatus;
  /** Classification detail (test exit code, baseline failure, stale line…). */
  reason?: string;
  durationMs?: number;
}

export interface TestCommand {
  /** Executable (bash for shell-configured commands). */
  file: string;
  args: string[];
  /** Human-readable one-line command. */
  label: string;
}

export interface CommandResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface MutantRunEvidence {
  exitCode: number | null;
  timedOut?: boolean;
  error?: string | null;
}

/** Classify one mutant test run: killed = tests failed; survived = tests passed. */
export function classifyMutantResult(evidence: MutantRunEvidence): MutantStatus {
  if (evidence.timedOut === true) return "timeout";
  if (evidence.error) return "error";
  if (evidence.exitCode === 0) return "survived";
  if (evidence.exitCode === null) return "error";
  return "killed";
}

/**
 * Overall verdict precedence: a verified failing attack test is stronger
 * evidence than a surviving mutant (the implementation is broken, not merely
 * weakly tested). weak_tests requires at least one surviving mutant.
 */
export function resolveVerdict(input: {
  verifiedBreaks: number;
  survivingMutants: number;
}): ChallengeVerdict {
  if (input.verifiedBreaks > 0) return "broken";
  if (input.survivingMutants > 0) return "weak_tests";
  return "survived";
}

function looksLikeCommandArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string");
}

/**
 * Resolve the verification command. Explicit config wins; otherwise use the
 * repo's own script — package.json test:unit before test, then a Makefile
 * test target. Never invokes a runner binary directly.
 */
export function detectTestCommand(
  repoRoot: string,
  configured?: string | string[],
): TestCommand | null {
  if (typeof configured === "string" && configured.trim()) {
    const label = configured.trim();
    return { file: "bash", args: ["-lc", label], label };
  }
  if (looksLikeCommandArray(configured)) {
    const [file, ...args] = configured;
    return { file: file!, args, label: [file, ...args].join(" ") };
  }

  const repo = discoverRepoCommands(repoRoot);
  const script = ["test:unit", "test", "unit", "test:ci", "spec"].find(
    (name) => repo.scripts[name] !== undefined,
  );
  if (script) {
    const pm = repo.packageManager;
    if (pm === "npm") {
      return {
        file: "npm",
        args: script === "test" ? ["test"] : ["run", script],
        label: script === "test" ? "npm test" : `npm run ${script}`,
      };
    }
    if (pm === "yarn") {
      return { file: "yarn", args: script === "test" ? ["test"] : [script], label: `yarn ${script}` };
    }
    if (pm === "pnpm") {
      return { file: "pnpm", args: ["run", script], label: `pnpm run ${script}` };
    }
    if (pm === "bun") {
      return { file: "bun", args: ["run", script], label: `bun run ${script}` };
    }
    return { file: "npm", args: ["run", script], label: `npm run ${script}` };
  }
  if (repo.makeTargets.includes("test")) {
    return { file: "make", args: ["test"], label: "make test" };
  }
  return null;
}

const MAX_CAPTURE = 32 * 1024;

/** Run a verification command with a hard deadline (whole process group). */
export function runCommand(command: TestCommand, cwd: string, timeoutMs: number): Promise<CommandResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command.file, command.args, {
        cwd,
        env: { ...process.env, CI: "true", npm_config_yes: "true" },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (err) {
      resolve({
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        stdout: "",
        stderr: "",
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number | null, error?: string): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // best effort
      }
      resolve({
        exitCode: timedOut ? 124 : exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
        ...(error !== undefined ? { error } : {}),
      });
    };

    const killGroup = (signal: NodeJS.Signals): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        process.kill(-pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.toString().slice(0, MAX_CAPTURE - stdout.length);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.toString().slice(0, MAX_CAPTURE - stderr.length);
    });
    child.on("error", (err) => finish(null, err.message));
    child.on("close", (code) => finish(code));
    timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => {
        killGroup("SIGKILL");
        finish(124);
      }, 2_000);
    }, Math.max(1, timeoutMs));
  });
}

/** Wrap a verification command in a sandbox argv prefix (never raw host exec). */
export function sandboxedCommand(command: TestCommand, sandboxPrefix: readonly string[] | undefined): TestCommand {
  if (!sandboxPrefix || sandboxPrefix.length === 0) return command;
  const [file, ...args] = sandboxPrefix;
  return { file: file!, args: [...args, command.file, ...command.args], label: command.label };
}

export interface MutationPhaseResult {
  results: MutantResult[];
  /** Baseline run on the unmutated ephemeral worktree. */
  baseline?: CommandResult;
  /** Set when the mutation phase could not run meaningfully. */
  error?: string;
}

function tail(text: string, lines = 8): string {
  return text.split("\n").filter(Boolean).slice(-lines).join("\n").slice(-2_000);
}

/**
 * Run diff-scoped mutation testing in one ephemeral worktree. A baseline run
 * on the unmutated tree gates the phase: if the repo's own tests already
 * fail, mutations cannot be classified as killed/survived, so every mutant
 * is recorded as an error instead of reporting misleading survivors.
 */
export async function runMutationPhase(input: {
  worktree: string;
  mutants: readonly Mutant[];
  testCommand: TestCommand | null;
  timeoutMs: number;
  /**
   * Seatbelt argv prefix. Mutation commands (and the repo's test script,
   * which can be modified by the implementation) must run sandboxed.
   */
  sandboxPrefix?: readonly string[];
  /** Test seam. */
  run?: typeof runCommand;
}): Promise<MutationPhaseResult> {
  if (input.mutants.length === 0) return { results: [] };
  if (!input.testCommand) {
    return {
      results: input.mutants.map((m) => ({ ...m, status: "error", reason: "no verification command" })),
      error: "no verification command (set execution.challenge.testCommand)",
    };
  }
  const run = input.run ?? runCommand;
  const command = sandboxedCommand(input.testCommand, input.sandboxPrefix);
  const baseline = await run(command, input.worktree, input.timeoutMs);
  if (baseline.timedOut || baseline.error || baseline.exitCode !== 0) {
    return {
      baseline,
      results: input.mutants.map((m) => ({
        ...m,
        status: "error",
        reason: baseline.timedOut
          ? `baseline ${command.label} timed out`
          : baseline.error
            ? `baseline failed to start: ${baseline.error}`
            : `baseline ${command.label} exited ${baseline.exitCode}\n${tail(baseline.stdout)}\n${tail(baseline.stderr)}`,
      })),
      error: baseline.timedOut
        ? "baseline verification timed out"
        : baseline.error
          ? `baseline verification failed to start: ${baseline.error}`
          : `baseline verification failed (exit ${baseline.exitCode})`,
    };
  }

  const results: MutantResult[] = [];
  for (const mutant of input.mutants) {
    const path = join(input.worktree, mutant.file);
    if (!existsSync(path)) {
      results.push({ ...mutant, status: "error", reason: `file missing: ${mutant.file}` });
      continue;
    }
    let originalContent: string;
    try {
      originalContent = readFileSync(path, "utf8");
    } catch (err) {
      results.push({
        ...mutant,
        status: "error",
        reason: `cannot read ${mutant.file}: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    const lines = originalContent.split("\n");
    const index = mutant.line - 1;
    if (lines[index] !== mutant.original) {
      results.push({
        ...mutant,
        status: "error",
        reason: `diff line no longer matches ${mutant.file}:${mutant.line} (the task HEAD moved?)`,
      });
      continue;
    }
    const mutated = [...lines];
    mutated[index] = mutant.replacement;
    const startedAt = Date.now();
    try {
      writeFileSync(path, mutated.join("\n"));
      const res = await run(command, input.worktree, input.timeoutMs);
      const status = classifyMutantResult({
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        error: res.error ?? null,
      });
      results.push({
        ...mutant,
        status,
        durationMs: res.durationMs,
        ...(status === "killed"
          ? { reason: `tests failed (exit ${res.exitCode})` }
          : status === "survived"
            ? { reason: "tests still passed" }
            : status === "timeout"
              ? { reason: `timed out after ${Math.round(input.timeoutMs / 1000)}s` }
              : { reason: res.error ?? `exit ${res.exitCode}` }),
      });
    } catch (err) {
      results.push({
        ...mutant,
        status: "error",
        durationMs: Date.now() - startedAt,
        reason: err instanceof Error ? err.message : String(err),
      });
    } finally {
      try {
        writeFileSync(path, originalContent);
      } catch {
        // The ephemeral worktree is discarded; cleanup handles the rest.
      }
    }
  }
  return { baseline, results };
}

export function summarizeMutants(results: readonly MutantResult[]): {
  total: number;
  killed: number;
  survived: number;
  timeout: number;
  error: number;
} {
  const summary = { total: results.length, killed: 0, survived: 0, timeout: 0, error: 0 };
  for (const result of results) summary[result.status]++;
  return summary;
}
