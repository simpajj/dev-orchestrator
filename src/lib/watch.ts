import type { BackendEvent } from "./backends/types.ts";
import type { Task } from "./state.ts";
import type { WorkerOutcome } from "./workers/classify.ts";

/**
 * Watch engine: turns backend signals (event stream + per-worker completion
 * waiters) into idempotent task-state transitions. Injected deps make it
 * testable without a live multiplexer; the CLI supplies live implementations.
 *
 * Division of labor:
 * - events (rex only, one listener, server-wide): workspace STRUCTURE
 *   signals. No event fires on child-process exit, so events never detect
 *   completion.
 * - waiters (one per running worker, per backend): block until the worker's
 *   child exits; idempotent on late attach, so missed events are impossible.
 *   tmux has no event stream — watch polls state then, and waiters carry it.
 */

export const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 10_000];

/** Min interval between reseeds (state re-reads). Rex emits high event volume. */
export const RESEED_COOLDOWN_MS = 5_000;

/** Cadence for pure polling when no backend provides an event stream (tmux). */
export const EVENTS_POLL_MS = 2_000;

export interface WaiterResult {
  exitCode: number | null;
  /** Waiter itself died (server restart, spawn failure) — respawn it. */
  failed?: boolean;
}

export interface WatchDeps {
  sleep(ms: number): Promise<void>;
  /** Fresh snapshot of tasks that are running/starting with session + agent pane. */
  runningTasks(): Task[];
  loadTask(taskId: string): Task | undefined;
  /** Load task by backend session id (for session_destroyed mapping). */
  taskBySession(sessionId: string): Task | undefined;
  /**
   * Apply a completion transition under the state lock. Idempotent: returns
   * null when the task is not in a running/starting state anymore (duplicate
   * or stale waiter result). Returns the recorded outcome when applied.
   */
  recordCompletion(taskId: string): { applied: boolean; outcome: WorkerOutcome | null };
  /**
   * Server-wide event stream (rex only). Absent for tmux-only workspaces:
   * watch then reseeds on the EVENTS_POLL_MS cadence instead.
   */
  events?: () => AsyncIterable<BackendEvent>;
  spawnWaiter(task: Task): Promise<WaiterResult>;
  log(line: string): void;
  /** Best-effort completion notification (bell + macOS alert); optional. */
  notify?(taskId: string, outcome: WorkerOutcome | null): void;
}

export interface WatchOptions {
  slug?: string;
  shouldStop(): boolean;
}

interface ActiveWaiter {
  taskId: string;
  promise: Promise<void>;
}

export async function runWatch(deps: WatchDeps, opts: WatchOptions): Promise<void> {
  const active = new Map<string, ActiveWaiter>(); // taskId -> waiter
  let backoffIdx = 0;
  let reconnectNotice = false;
  let lastSeed = 0;

  const matches = (t: Task): boolean => !opts.slug || t.id === opts.slug;

  /**
   * Rex emits high event volume (every focus/view/block change). Reseeding
   * re-reads project state files, so it is rate-limited: at most once per
   * cooldown, plus immediately on structurally meaningful events.
   */
  const throttledSeed = (force = false): void => {
    const now = Date.now();
    if (!force && now - lastSeed < RESEED_COOLDOWN_MS) return;
    lastSeed = now;
    seed();
  };

  /** Only these event types trigger immediate (forced) reseeds. */
  const STRUCTURAL = new Set(["session_created", "session_destroyed"]);

  const startWaiter = (task: Task): void => {
    if (active.has(task.id)) return;
    const promise = deps
      .spawnWaiter(task)
      .then(async (result) => {
        active.delete(task.id);
        if (result.failed) {
          // Waiter died (e.g. server restart). Respawn after the cooldown —
          // via deps.sleep, so this works even when no events are flowing.
          await deps.sleep(RESEED_COOLDOWN_MS);
          if (!opts.shouldStop()) throttledSeed(true);
          return;
        }
        const applied = deps.recordCompletion(task.id);
        if (applied.applied) {
          const outcome = applied.outcome;
          deps.log(
            `[watch] task ${task.id}: worker exited (code ${result.exitCode ?? "?"}) → ` +
              `${outcome?.status ?? "unknown"}${outcome?.reason ? ` — ${outcome.reason}` : ""}`,
          );
          deps.notify?.(task.id, outcome);
        }
        // Duplicate/stale waiter results: no print, no write (idempotent).
      })
      .catch(() => {
        active.delete(task.id); // respawn on next seed
      });
    active.set(task.id, { taskId: task.id, promise });
  };

  const seed = (): void => {
    for (const t of deps.runningTasks()) {
      if (matches(t) && t.sessionId && t.agentPaneId) startWaiter(t);
    }
  };

  while (!opts.shouldStop()) {
    throttledSeed(true); // always seed on (re)connect
    if (!deps.events) {
      // No event stream (tmux): reseed on a fixed cadence; waiters do the rest.
      await deps.sleep(EVENTS_POLL_MS);
      if (opts.shouldStop()) break;
      throttledSeed();
      continue;
    }
    try {
      for await (const ev of deps.events()) {
        backoffIdx = 0;
        reconnectNotice = false;
        // Cheap type check BEFORE any real work; noise events (the bulk of
        // the stream) cost one Set lookup.
        if (STRUCTURAL.has(ev.type)) {
          handleEvent(ev);
          throttledSeed(true); // force: new/destroyed sessions matter now
        } else {
          throttledSeed(); // rate-limited opportunistic refresh
        }
      }
    } catch {
      // stream error — treat as disconnect
    }
    if (opts.shouldStop()) break;
    if (!reconnectNotice) {
      deps.log("[watch] event stream ended — reconnecting…");
      reconnectNotice = true;
    }
    await deps.sleep(RECONNECT_BACKOFF_MS[Math.min(backoffIdx, RECONNECT_BACKOFF_MS.length - 1)]!);
    backoffIdx++;
  }

  function handleEvent(ev: BackendEvent): void {
    const sessionId =
      ev.payload?.session?.session_id ?? ev.payload?.session_id ?? undefined;
    const label = ev.payload?.session?.label;
    if (ev.type === "session_created") {
      if (label?.startsWith("dev-")) {
        deps.log(`[watch] session created: ${label}${sessionId ? ` (${sessionId})` : ""}`);
      }
      return;
    }
    if (ev.type === "session_destroyed" && sessionId) {
      const task = deps.taskBySession(sessionId);
      if (task) deps.log(`[watch] session for task ${task.id} was destroyed`);
      return;
    }
    // block_created, client_*, view/focus changes: filtered out (no flooding).
  }
}

/**
 * Polling fallback for `dev wait` when event streaming is unavailable
 * (server down, rex wait failed). Same 2s cadence as the previous
 * implementation; injectable for tests.
 */
export interface PollDeps {
  processState(task: Task): Promise<{ reachable: boolean; running: boolean; lastExit?: number | null }>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface PollResult {
  kind: "exited" | "gone" | "timeout";
  exitCode: number | null;
}

export async function pollUntilExit(
  task: Task,
  timeoutSeconds: number,
  deps: PollDeps,
): Promise<PollResult> {
  const deadline = deps.now() + timeoutSeconds * 1000;
  for (;;) {
    const ps = await deps.processState(task);
    if (!ps.reachable) return { kind: "gone", exitCode: null };
    if (!ps.running) return { kind: "exited", exitCode: ps.lastExit ?? null };
    if (deps.now() > deadline) return { kind: "timeout", exitCode: null };
    await deps.sleep(2000);
  }
}
