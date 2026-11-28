/**
 * Process-tree discovery and termination.
 *
 * The harness owns process lifecycle (spec §4): killing the immediate
 * shell does NOT terminate descendants — on macOS orphans reparent to
 * launchd and burn CPU for days (see lib/runners.ts for the detection
 * side of that failure class). This module is the termination side:
 *
 * - discover the live process table ONCE (ps), then reason about ancestry
 *   against that snapshot — no per-pid syscalls in loops;
 * - prefer PROCESS GROUPS (kill -pgid) so a forked worker tree dies as a
 *   unit; fall back to per-pid signals for processes that changed groups;
 * - graceful first (SIGTERM), forced second (SIGKILL), both bounded by
 *   deadlines the caller configures — a cleanup that hangs is itself a
 *   failure mode;
 * - report survivors instead of pretending success (PID reuse is handled
 *   by verifying identity via the snapshot before each signal).
 *
 * Used by the workflow supervisor (recovery cleanup, backstop command
 * kills, worker cancellation) — never by agent-controlled code.
 */

export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
}

export interface KillOptions {
  /** SIGTERM grace before SIGKILL (ms). Default 1000. */
  graceMs?: number;
  /** Hard deadline for the whole cleanup (ms). Default 3000. */
  cleanupMs?: number;
  /** Injectable sleep (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable liveness probe (tests). Default: process.kill(pid, 0). */
  alive?: (pid: number) => boolean;
}

/** Live process table (macOS/Linux `ps`). Throws on ps failure — callers
 *  must treat that as "unknown", never as "nothing to kill". */
export async function listProcessTable(): Promise<ProcRow[]> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const out = await promisify(execFile)("ps", ["-eo", "pid,ppid,pgid,args"], { timeout: 10_000 });
  const rows: ProcRow[] = [];
  for (const line of out.stdout.split("\n").slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(trimmed);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: m[4]! });
  }
  return rows;
}

/** Pids whose ancestry chain reaches `rootPid` (root excluded). Cycle-safe. */
export function descendantsOf(rootPid: number, procs: ProcRow[]): number[] {
  const children = new Map<number, ProcRow[]>();
  for (const p of procs) {
    if (p.ppid === p.pid) continue; // kernel threads / ps artifacts
    const list = children.get(p.ppid) ?? [];
    list.push(p);
    children.set(p.ppid, list);
  }
  const out: number[] = [];
  const seen = new Set<number>([rootPid]);
  const stack = [rootPid];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const child of children.get(cur) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child.pid);
      stack.push(child.pid);
    }
  }
  return out;
}

/** All process-group ids reachable from root (root's own group included). */
export function processGroupsOf(rootPid: number, procs: ProcRow[]): number[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const groups = new Set<number>();
  const root = byPid.get(rootPid);
  if (root) groups.add(root.pgid);
  for (const pid of descendantsOf(rootPid, procs)) {
    const p = byPid.get(pid);
    if (p) groups.add(p.pgid);
  }
  return [...groups];
}

/** Pids in `procs` whose command line matches the given substring. */
export function pidsMatching(commandSubstring: string, procs: ProcRow[]): number[] {
  return procs.filter((p) => p.command.includes(commandSubstring)).map((p) => p.pid);
}

function defaultAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let cachedOwnPgid: number | null = null;

/** Our own process group id (ps; cached). 0 when unknowable — treated as
 *  "never matches" so group signalling stays enabled. */
async function ownPgid(): Promise<number> {
  if (cachedOwnPgid !== null) return cachedOwnPgid;
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const out = await promisify(execFile)("ps", ["-o", "pgid=", "-p", String(process.pid)], { timeout: 5_000 });
    const n = Number.parseInt(out.stdout.trim(), 10);
    cachedOwnPgid = Number.isFinite(n) ? n : 0;
  } catch {
    cachedOwnPgid = 0;
  }
  return cachedOwnPgid;
}

function signalGroup(pgid: number, sig: NodeJS.Signals | number): boolean {
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
}

function signalPid(pid: number, sig: NodeJS.Signals | number): void {
  try {
    process.kill(pid, sig);
  } catch {
    // already gone
  }
}

export interface KillTreeResult {
  /** Pids that were alive in the snapshot and targeted. */
  targeted: number[];
  /** Pids still alive after the bounded cleanup (should be empty). */
  survived: number[];
  /** True when SIGKILL was needed (grace expired). */
  forced: boolean;
}

/**
 * Terminate a process tree: SIGTERM the reachable groups, wait the grace
 * period, SIGKILL whatever remains, and stop at the hard cleanup deadline.
 * Identity is verified against the SNAPSHOT (taken before any signal) so a
 * recycled PID is never signalled: a pid that no longer matches the
 * snapshot's pgid is skipped as stale.
 */
export async function killTree(rootPid: number, snapshot: ProcRow[], opts: KillOptions = {}): Promise<KillTreeResult> {
  const graceMs = opts.graceMs ?? 1_000;
  const cleanupMs = opts.cleanupMs ?? 3_000;
  const doSleep = opts.sleep ?? sleep;
  const alive = opts.alive ?? defaultAlive;

  const targeted = [rootPid, ...descendantsOf(rootPid, snapshot)];
  if (targeted.length === 0) return { targeted: [], survived: [], forced: false };

  const byPid = new Map(snapshot.map((p) => [p.pid, p]));
  const groups = [...new Set(processGroupsOf(rootPid, snapshot))];
  const started = Date.now();

  // Graceful: TERM every reachable group — EXCEPT our own (signalling our
  // own group would take the caller down with the target).
  const mine = await ownPgid();
  for (const pgid of groups) {
    if (mine > 0 && pgid === mine) continue;
    signalGroup(pgid, "SIGTERM");
  }
  await doSleep(Math.min(graceMs, cleanupMs));

  const forcedTargets: number[] = [];
  const deadline = started + cleanupMs;
  for (const pid of targeted) {
    if (!alive(pid)) continue;
    if (Date.now() >= deadline) {
      forcedTargets.push(pid);
      continue;
    }
    // PID-reuse guard: the pid must still be the process we snapshotted.
    const original = byPid.get(pid);
    if (original) {
      let currentPgid: number | null = null;
      try {
        const { execFile } = await import("node:child_process");
        const { promisify } = await import("node:util");
        const out = await promisify(execFile)("ps", ["-o", "pgid=", "-p", String(pid)], { timeout: 5_000 });
        const n = Number.parseInt(out.stdout.trim(), 10);
        currentPgid = Number.isFinite(n) ? n : null;
      } catch {
        currentPgid = null;
      }
      if (currentPgid !== null && currentPgid !== original.pgid) continue; // recycled pid: not ours
    }
    signalPid(pid, "SIGKILL");
    forcedTargets.push(pid);
  }
  if (forcedTargets.length > 0) await doSleep(200);

  const survived = targeted.filter((pid) => alive(pid));
  return { targeted, survived, forced: forcedTargets.length > 0 };
}

/**
 * Terminate specific pids (no group assumption): SIGTERM all, wait the
 * grace period, SIGKILL survivors, stop at the hard cleanup deadline.
 * Used by the supervisor's backstop when a single command subtree must die
 * WITHOUT taking down the agent process itself (per-pid signals never
 * touch the parent).
 */
export async function killPids(pids: number[], opts: KillOptions = {}): Promise<KillTreeResult> {
  const graceMs = opts.graceMs ?? 1_000;
  const cleanupMs = opts.cleanupMs ?? 3_000;
  const doSleep = opts.sleep ?? sleep;
  const alive = opts.alive ?? defaultAlive;
  if (pids.length === 0) return { targeted: [], survived: [], forced: false };
  const started = Date.now();
  for (const pid of pids) signalPid(pid, "SIGTERM");
  await doSleep(Math.min(graceMs, cleanupMs));
  const deadline = started + cleanupMs;
  for (const pid of pids) {
    if (!alive(pid)) continue;
    if (Date.now() >= deadline) continue; // reported as survivors below
    signalPid(pid, "SIGKILL");
  }
  await doSleep(Math.min(200, cleanupMs));
  const survived = pids.filter((pid) => alive(pid));
  return { targeted: pids, survived, forced: survived.length < pids.length };
}

/**
 * Convenience: snapshot + kill in one call. Returns null when the process
 * table could not be read (unknown state — callers must not claim success).
 */
export async function killTreeLive(rootPid: number, opts: KillOptions = {}): Promise<KillTreeResult | null> {
  let snapshot: ProcRow[];
  try {
    snapshot = await listProcessTable();
  } catch {
    return null;
  }
  return killTree(rootPid, snapshot, opts);
}
