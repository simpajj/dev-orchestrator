/**
 * Supervised command execution — the HARNESS-OWNED replacement for raw
 * shell spawns inside worker agents (spec §4).
 *
 * Failure mode addressed: an agent launches a script that stalls; the
 * agent-supplied timeout kills (at best) the immediate shell while worker
 * children survive as orphans — or the timeout itself is advisory and the
 * run hangs forever, burning tokens on nothing.
 *
 * Ownership model (spec §4 "Timeout semantics"):
 *   1. Agent-provided timeout — ADVISORY: honored when SHORTER, capped
 *      when longer or absent.
 *   2. Harness command timeout — AUTHORITATIVE: every command gets a
 *      deadline even when the agent supplies none.
 *   3. Process cleanup deadline — independently enforced: SIGTERM grace,
 *      then SIGKILL, then a hard stop on the cleanup itself.
 *   4. Overall worker deadline — enforced by the supervisor elsewhere.
 *
 * Implementation: the child runs in its OWN PROCESS GROUP (POSIX
 * `detached: true`), so the whole tree — piped children, holdouts — is
 * signalled with one kill(-pgid). DETACHED grandchildren escape the group
 * (they get a group of their own), so after the group kill an ancestry
 * sweep over the live process table reaps anything left. Termination is
 * graceful first, forced second, bounded always; survivors are REPORTED,
 * never silently dropped.
 */

import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface SupervisedExecOptions {
  /** Advisory timeout from the agent (ms) — honored when shorter. */
  agentTimeoutMs?: number;
  /** Authoritative harness deadline (ms) — required. */
  harnessTimeoutMs: number;
  /** SIGTERM grace before SIGKILL (ms). */
  terminationGraceMs: number;
  /** Hard bound on the whole cleanup phase (ms). */
  cleanupTimeoutMs: number;
  /** Environment for the child (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Abort signal (tool-call cancellation): kills the tree immediately. */
  signal?: AbortSignal;
  /** Stream chunks (stdout+stderr interleaved) as they arrive. */
  onData?: (chunk: Buffer) => void;
  /** Diagnostics sink for timeout/kill events (monitor log). */
  onEvent?: (ev: SupervisedExecEvent) => void;
}

export type SupervisedExecEvent =
  | { kind: "timeout"; command: string; timeoutMs: number; forced: boolean; survivors: number[] }
  | { kind: "aborted"; command: string; survivors: number[] }
  | { kind: "spawn-error"; command: string; error: string };

export interface SupervisedExecResult {
  /** Exit code: child's code, 128+signal on signals, 124 on timeout. */
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  killed: boolean;
  /** Pids that survived SIGKILL (should be empty; reported, not hidden). */
  survivors: number[];
  durationMs: number;
}

const DEFAULTS = {
  terminationGraceMs: 5_000,
  cleanupTimeoutMs: 10_000,
};

/** Effective deadline: the SHORTER of the advisory and harness timeouts. */
export function effectiveTimeoutMs(agentTimeoutMs: number | undefined, harnessTimeoutMs: number): number {
  if (agentTimeoutMs !== undefined && Number.isFinite(agentTimeoutMs) && agentTimeoutMs > 0) {
    return Math.min(agentTimeoutMs, harnessTimeoutMs);
  }
  return harnessTimeoutMs;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalNumber(name: string): number {
  const map: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGTERM: 15, SIGKILL: 9 };
  return map[name] ?? 15;
}

/** Pids whose ancestry reaches rootPid in the LIVE process table. */
async function liveDescendants(rootPid: number): Promise<number[]> {
  try {
    const out = await run("ps", ["-eo", "pid,ppid,args"], { timeout: 5_000 });
    const rows: Array<{ pid: number; ppid: number }> = [];
    for (const line of out.stdout.split("\n").slice(1)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]) });
    }
    const byPid = new Map(rows.map((r) => [r.pid, r]));
    const out2: number[] = [];
    const stack = [rootPid];
    const seen = new Set([rootPid]);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const r of rows) {
        if (r.ppid === cur && !seen.has(r.pid)) {
          seen.add(r.pid);
          out2.push(r.pid);
          stack.push(r.pid);
        }
      }
    }
    void byPid;
    return out2;
  } catch {
    return [];
  }
}

/**
 * Execute `command` under supervision. Never throws for command failures —
 * failures are exit codes. Unspawnable commands resolve to exit code 127.
 */
export function supervisedExec(
  command: string,
  opts: SupervisedExecOptions,
  spawnFn: typeof spawn = spawn,
): Promise<SupervisedExecResult> {
  const graceMs = opts.terminationGraceMs ?? DEFAULTS.terminationGraceMs;
  const cleanupMs = opts.cleanupTimeoutMs ?? DEFAULTS.cleanupTimeoutMs;
  const deadlineMs = effectiveTimeoutMs(opts.agentTimeoutMs, opts.harnessTimeoutMs);
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      // detached:true → new process group on POSIX (pgid == child pid).
      child = spawnFn("/bin/bash", ["-c", command], {
        cwd: opts.cwd ?? process.cwd(),
        env: opts.env ?? process.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      opts.onEvent?.({ kind: "spawn-error", command, error: err instanceof Error ? err.message : String(err) });
      resolve({ exitCode: 127, timedOut: false, aborted: false, killed: false, survivors: [], durationMs: 0 });
      return;
    }

    const pgid = child.pid ?? -1;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killed = false;
    let exitCode: number | null = null;
    let drainTimer: NodeJS.Timeout | undefined;

    const captured: Buffer[] = [];
    const pushData = (chunk: Buffer): void => {
      captured.push(chunk);
      if (captured.length > 10_000) captured.splice(0, captured.length - 10_000);
      opts.onData?.(chunk);
    };
    child.stdout?.on("data", pushData);
    child.stderr?.on("data", pushData);

    const signalTree = (sig: NodeJS.Signals | number): void => {
      if (pgid <= 1) return; // never signal our own root group
      try {
        process.kill(-pgid, sig);
        return;
      } catch {
        // group gone — fall through to the direct pid
      }
      if (child.pid) {
        try {
          process.kill(child.pid, sig);
        } catch {
          // already gone
        }
      }
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      const survivors: number[] = [];
      if (child.pid && pidAlive(child.pid)) survivors.push(child.pid);
      if (timedOut) {
        opts.onEvent?.({ kind: "timeout", command, timeoutMs: deadlineMs, forced: killed, survivors });
      } else if (aborted) {
        opts.onEvent?.({ kind: "aborted", command, survivors });
      }
      resolve({
        // Harness-enforced timeout reports 124 (GNU timeout convention),
        // regardless of how the tree actually died.
        exitCode: timedOut ? 124 : aborted ? (exitCode ?? 130) : exitCode,
        timedOut,
        aborted,
        killed,
        survivors,
        durationMs: Date.now() - startedAt,
      });
    };

    /** Bounded final cleanup: group kill, then ancestry sweep for anything
     *  that escaped the group (detached grandchildren). */
    const killTree = async (): Promise<void> => {
      signalTree("SIGTERM");
      await sleep(Math.min(graceMs, cleanupMs));
      if (child.pid && pidAlive(child.pid)) {
        killed = true;
        signalTree("SIGKILL");
        await sleep(Math.min(200, cleanupMs));
      }
      // Ancestry sweep: detached grandchildren hold their own process
      // group and would otherwise survive. Kill any pid that still names
      // our child as an ancestor. Bounded by the cleanup deadline.
      if (child.pid && Date.now() - startedAt < deadlineMs + cleanupMs) {
        const stragglers = await liveDescendants(child.pid);
        for (const pid of stragglers) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // gone
          }
        }
      }
      finish();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      void killTree();
    }, deadlineMs);

    const onAbort = (): void => {
      aborted = true;
      void killTree();
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.on("error", (err) => {
      opts.onEvent?.({ kind: "spawn-error", command, error: err.message });
      exitCode = 127;
      finish();
    });

    // The authoritative end: process EXIT (not stream close — detached
    // grandchildren can hold the pipes open long after the child died).
    child.on("exit", (code, signalName) => {
      exitCode = code !== null ? code : 128 + signalNumber(signalName ?? "SIGTERM");
      // Bounded drain window: give the pipes a moment to EOF so the tail
      // of the output is captured, but never wait on a holdout.
      drainTimer = setTimeout(finish, Math.min(500, cleanupMs));
    });
    // Normal path: 'close' fires after exit + stdio EOF.
    child.on("close", () => {
      if (exitCode !== null) finish();
    });
  });
}
