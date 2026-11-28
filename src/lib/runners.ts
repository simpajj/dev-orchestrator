/**
 * Orphaned test-runner processes.
 *
 * Failure class: an agent launches a test run (jest --runInBand, jest's
 * worker children, vitest), the run outlives the agent — the agent is
 * stopped, crashes, or its bash tool times out and the kill misses piped
 * children. On macOS orphans reparent to launchd (pid 1) and burn CPU
 * forever; real cases have survived for days (see `dev doctor`).
 *
 * Detection is ancestry-based, not name-based: a runner process is
 * orphaned only when its ancestor chain reaches pid 1 WITHOUT passing
 * through a live agent process (pi, the dev CLI, a workflow supervisor).
 * A runner under a live session is never reported — agents are allowed
 * to run slow suites.
 *
 * Killing is always opt-in (dev doctor --kill-runners). Test runners own
 * no durable state, so SIGTERM → SIGKILL is safe; sessions, worktrees
 * and branches are never touched.
 */

export interface RunnerProcess {
  pid: number;
  ppid: number;
  command: string;
}

/**
 * Process commands that ARE a test runner (or its worker child). Deliberately
 * narrow — binary/script paths, not the word "jest" anywhere — so grep, editors
 * and config files never match.
 */
export const RUNNER_PATTERN =
  /(?:node_modules\/\.bin\/(?:jest|vitest)\b|node_modules\/jest-worker\/build\/(?:processChild|processWorker)\.js\b)/;

/**
 * Agent-side processes that make a runner "owned": pi (interactive or worker)
 * and the dev CLI itself (incl. workflow supervisors).
 */
function ownedByAgent(command: string): boolean {
  const tokens = command.split(/[\s/]+/);
  return tokens.some(
    (t) =>
      t === "pi" ||
      t === "pi-coding-agent" ||
      t === "cli.ts" ||
      t === "bin/dev" ||
      t === "_workflow-supervisor" ||
      t.startsWith("dev."),
  );
}

/**
 * The orphaned subset of `procs` (pure — unit-tested). A runner is orphaned
 * when walking up its ancestor chain reaches pid 0/1 (launchd/systemd —
 * orphaned by definition) without ever passing through an agent process.
 * Cycle-safe; conservative in that a runner is only reported when its
 * detachment is provable from the given table.
 */
export function orphanedRunners(procs: RunnerProcess[]): RunnerProcess[] {
  const byPid = new Map<number, RunnerProcess>();
  for (const p of procs) byPid.set(p.pid, p);

  const isOwned = (p: RunnerProcess): boolean => {
    const chain = new Set<number>();
    let cur: RunnerProcess | undefined = p;
    while (cur) {
      if (chain.has(cur.pid)) break; // cycle: treat as detached
      chain.add(cur.pid);
      if (ownedByAgent(cur.command)) return true;
      if (cur.ppid === 0 || cur.ppid === 1) break; // detached from everything
      cur = byPid.get(cur.ppid); // dead parent → chain ends → detached
    }
    return false;
  };

  return procs.filter((p) => RUNNER_PATTERN.test(p.command) && !isOwned(p));
}

/**
 * Live process table (macOS/Linux `ps`). Throws on ps failure — callers
 * treat that as "unknown", never as evidence of orphans.
 */
export async function listRunnerProcesses(): Promise<RunnerProcess[]> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const out = await promisify(execFile)("ps", ["-eo", "pid,ppid,args"], { timeout: 10_000 });
  const rows: RunnerProcess[] = [];
  for (const line of out.stdout.split("\n").slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^(\d+)\s+(\d+)\s+(.*)$/.exec(trimmed);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! });
  }
  return rows;
}

/**
 * Terminate orphaned runners: SIGTERM, brief grace for exit/flush, then
 * SIGKILL for anything that ignored it. Returns survivors (should be empty).
 */
export async function killRunnerPids(pids: number[]): Promise<{ killed: number; survived: number[] }> {
  if (pids.length === 0) return { killed: 0, survived: [] };
  const alive = async (pid: number): Promise<boolean> => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  await new Promise((r) => setTimeout(r, 1_000));
  const survived: number[] = [];
  for (const pid of pids) {
    if (!(await alive(pid))) continue;
    try {
      process.kill(pid, "SIGKILL");
      survived.push(pid);
    } catch {
      // gone between the check and the kill
    }
  }
  await new Promise((r) => setTimeout(r, 500));
  const stillAlive: number[] = [];
  for (const pid of survived) {
    if (await alive(pid)) stillAlive.push(pid);
  }
  return { killed: pids.length - stillAlive.length, survived: stillAlive };
}
