import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { killRunnerPids, listRunnerProcesses, orphanedRunners } from "./runners.ts";
import { latestWorkerRun, mutateTaskIf, stateRoot, upsertTask, StateFileError, type Task, type TaskStatus } from "./state.ts";
import { attachPiSession, latestWorkerDir, readWorkerOutcome } from "./workers/store.ts";
import type { WorkerStatus } from "./workers/classify.ts";
import type { BackendKind } from "./backends/types.ts";
import { eventsPathForRun } from "./trusted.ts";

type TerminalOutcome = "completed" | "failed" | "interrupted";

function isTerminalOutcome(s: WorkerStatus): s is TerminalOutcome {
  return s === "completed" || s === "failed" || s === "interrupted";
}

/**
 * Lifecycle reconciliation: compare persisted task state against actual Rex
 * resources and worker event history, explain inconsistencies, and — only
 * with fix=true — apply safe, well-understood repairs.
 *
 * Safety rules:
 * - orphan sessions are identified, never killed
 * - orphaned test-runner processes are identified; killed only with
 *   killRunners=true (fader doctor --kill-runners) — runners own no durable
 *   state, and only provably-detached ones (no agent ancestor) are touched
 * - worktrees and branches are never touched
 * - merged tasks are never mutated
 * - ambiguous evidence is reported, never repaired
 * - "server unavailable" is distinct from "session missing"
 * - a failed inspection call is not evidence that anything stopped
 */

/** Injectable backend reality for tests; live probes by default. */
export interface ReconcileSnapshot {
  /** Is this backend probeable right now? */
  available(kind: BackendKind): boolean;
  sessionAlive(kind: BackendKind, sessionId: string): Promise<boolean>;
  /** null = inspection failed (unknown), never evidence of anything. */
  agentRunning(kind: BackendKind, sessionId: string, paneId: string): Promise<boolean | null>;
  sessions(): Promise<Array<{ sessionId: string; label: string; backend: BackendKind }>>;
}

export interface DoctorProblem {
  scope: "task" | "session" | "server" | "state" | "process";
  taskId?: string;
  /** Human-readable explanation of the inconsistency. */
  message: string;
  /** What --fix does (or did) about it; absent when report-only. */
  fix?: string;
  /** Set when the fix was applied (fix=true). */
  fixed?: boolean;
}

export interface ReconcileResult {
  rexAvailable: boolean;
  tmuxAvailable: boolean;
  problems: DoctorProblem[];
  fixedCount: number;
}

export interface ReconcileOptions {
  fix: boolean;
  /** Terminate orphaned test-runner processes (fader doctor --kill-runners). */
  killRunners?: boolean;
  /** Only reconcile the task with this id. */
  slug?: string;
  /** Test seam; when absent, backends are probed live. */
  snapshot?: ReconcileSnapshot;
  /** Test seam for the workflow supervisor spawn. */
  spawnSupervisor?: (taskId: string) => void;
  /**
   * Test seam for the orphaned-runner check; when absent, the live process
   * table is probed via lib/runners.ts.
   */
  runners?: {
    list(): Promise<Array<{ pid: number; ppid: number; command: string }>>;
    kill(pids: number[]): Promise<{ killed: number; survived: number[] }>;
  };
}

function defaultSpawnSupervisor(taskId: string): void {
  // Lazy import: reconcile stays usable in tests without process spawning.
  import("./review/supervise.ts").then((m) => m.spawnSupervisorDetached(taskId));
}

async function liveSnapshot(): Promise<ReconcileSnapshot> {
  const { rexBackend, rexListSessions, rexServerAvailable } = await import("./backends/rex.ts");
  const { tmuxAvailable, tmuxBackend } = await import("./backends/tmux.ts");
  const rexUp = await rexServerAvailable();
  const tmuxUp = await tmuxAvailable();
  const adapters: Record<BackendKind, { sessionAlive(s: string): Promise<boolean>; processState(s: string, p: string): Promise<{ reachable: boolean; running: boolean }> }> = {
    rex: rexBackend,
    tmux: tmuxBackend,
  };
  return {
    available: (kind) => (kind === "rex" ? rexUp : tmuxUp),
    sessionAlive: (kind, sessionId) => adapters[kind].sessionAlive(sessionId),
    agentRunning: async (kind, sessionId, paneId) => {
      const ps = await adapters[kind].processState(sessionId, paneId);
      return ps.reachable ? ps.running : null;
    },
    sessions: async () => {
      const out: Array<{ sessionId: string; label: string; backend: BackendKind }> = [];
      if (rexUp) out.push(...(await rexListSessions()).map((s) => ({ ...s, backend: "rex" as const })));
      if (tmuxUp) out.push(...(await tmuxBackend.listSessions()).map((s) => ({ ...s, backend: "tmux" as const })));
      return out;
    },
  };
}

function upsertTarget(task: Task, fallbackRepoRoot: string): string {
  return task.repos && task.repos.length > 0 ? task.repos[0]!.repoRoot : fallbackRepoRoot;
}

export async function reconcile(opts: ReconcileOptions): Promise<ReconcileResult> {
  const snap = opts.snapshot ?? (await liveSnapshot());
  const problems: DoctorProblem[] = [];
  const rexAvailable = snap.available("rex");
  const tmuxAvailable = snap.available("tmux");

  if (!rexAvailable && !tmuxAvailable) {
    problems.push({
      scope: "server",
      message:
        "No terminal backend available (rex server unreachable, tmux not on PATH) — " +
        "session checks skipped. This is NOT evidence that any session is missing.",
    });
  }

  const projectsDir = join(stateRoot(), "projects");
  let projectDirs: string[] = [];
  try {
    projectDirs = readdirSync(projectsDir);
  } catch {
    // no projects yet
  }

  const referencedSessions = new Set<string>();
  const taskIds = new Set<string>();

  for (const entry of projectDirs) {
    const dir = join(projectsDir, entry);

    // Strict read for diagnosis: corruption is a reported problem, never skipped.
    let repoRoot = "";
    let tasks: Task[] = [];
    try {
      const { loadProjectStrict } = await import("./state.ts");
      ({ repoRoot, tasks } = loadProjectStrict(dir));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // no tasks.json yet
      problems.push({
        scope: "state",
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    for (const task of tasks) {
      if (opts.slug && task.id !== opts.slug) continue;
      taskIds.add(task.id);
      if (task.sessionId) referencedSessions.add(task.sessionId);
      const kind: BackendKind = task.backend ?? "rex";

      const isMerged = task.status === "merged";

      // --- worktrees (report only; never touched) ---
      for (const r of task.repos ?? [{ repoRoot: repoRoot, worktree: task.worktree, branch: task.branch }]) {
        if (!existsSync(r.worktree)) {
          problems.push({
            scope: "task",
            taskId: task.id,
            message: `worktree missing: ${r.worktree} (branch ${r.branch} may still exist)`,
            fix: isMerged ? undefined : "none — run `fader clean " + task.id + "` to drop the task record if desired",
          });
        }
      }

      // --- worker run log (file-based; independent of Rex availability) ---
      const workerDir = latestWorkerDir(task);
      if (workerDir) {
        if (!existsSync(workerDir)) {
          problems.push({
            scope: "task",
            taskId: task.id,
            message: `worker log missing: ${workerDir} (no outcome evidence)`,
          });
        } else if (!existsSync(eventsPathForRun(workerDir))) {
          problems.push({
            scope: "task",
            taskId: task.id,
            message: `worker events file missing in ${workerDir} (incomplete log; no outcome evidence)`,
          });
        }
      }

      // --- sandbox gateway liveness (task-scoped) ---
      if (task.gatewayPid) {
        try {
          process.kill(task.gatewayPid, 0);
        } catch {
          problems.push({
            scope: "task",
            taskId: task.id,
            message: "sandbox gateway not running (stale pid) — network policy unenforced for future launches; relaunching the worker restarts it",
          });
        }
      }

      // --- workflow consistency (before generic session checks) ---
      if (task.workflow && !isMerged) {
        const implOutcomeRecorded = latestWorkerRun(task, "implementation")?.outcome;
        const implOutcomeEvents =
          implOutcomeRecorded ?? readWorkerOutcome(latestWorkerDir(task, "implementation"))?.status ?? null;

        // Stalled launch: implementation provably completed, review never launched.
        if (
          task.workflow.stage === "implementation" &&
          task.workflow.reviewStatus === "pending" &&
          implOutcomeEvents === "completed"
        ) {
          problems.push({
            scope: "task",
            taskId: task.id,
            message: "workflow stalled: implementation completed but review was never launched (supervisor died?)",
            fix: "relaunch workflow supervisor",
          });
          if (opts.fix) {
            (opts.spawnSupervisor ?? defaultSpawnSupervisor)(task.id);
            problems[problems.length - 1]!.fixed = true;
          }
        }

        // Crash during review creation.
        if (task.workflow.stage === "review" && task.workflow.reviewStatus === "starting") {
          problems.push({
            scope: "task",
            taskId: task.id,
            message: "review creation crashed (reviewStatus starting)",
            fix: "relaunch workflow supervisor (relaunches the review run)",
          });
          if (opts.fix) {
            (opts.spawnSupervisor ?? defaultSpawnSupervisor)(task.id);
            problems[problems.length - 1]!.fixed = true;
          }
        }

        // Review run present but its outcome never recorded.
        if (task.workflow.stage === "review" && task.workflow.reviewStatus === "running") {
          const reviewRun = latestWorkerRun(task, "review");
          if (!reviewRun) {
            problems.push({
              scope: "task",
              taskId: task.id,
              message: "workflow stage review but no review run recorded",
              fix: "relaunch workflow supervisor",
            });
            if (opts.fix) {
              (opts.spawnSupervisor ?? defaultSpawnSupervisor)(task.id);
              problems[problems.length - 1]!.fixed = true;
            }
          } else if (rexAvailable && reviewRun.sessionId && reviewRun.agentPaneId) {
            const reviewAlive = await snap.sessionAlive("rex", reviewRun.sessionId);
            const reviewRunning = reviewAlive
              ? await snap.agentRunning("rex", reviewRun.sessionId, reviewRun.agentPaneId)
              : false;
            if (reviewRunning === false) {
              // Review worker done (or its session gone) — derive + record.
              const outcome = readWorkerOutcome(latestWorkerDir(task, "review"));
              const reviewStatus = outcome?.status;
              if (outcome && (reviewStatus === "completed" || reviewStatus === "failed" || reviewStatus === "interrupted")) {
                problems.push({
                  scope: "task",
                  taskId: task.id,
                  message: `review worker exited; outcome ${reviewStatus} not recorded on workflow`,
                  fix: `record review outcome ${reviewStatus} + close workflow stage`,
                });
                if (opts.fix) {
                  mutateTaskIf(upsertTarget(task, repoRoot), task.id, () => true, (fresh) => {
                    const runs = fresh.workers ?? [];
                    for (let i = runs.length - 1; i >= 0; i--) {
                      const w = runs[i]!;
                      if (w.role === "review") {
                        w.outcome = reviewStatus;
                        w.endedAt = new Date().toISOString();
                        break;
                      }
                    }
                    fresh.workers = runs;
                    if (fresh.workflow) {
                      fresh.workflow.reviewStatus =
                        outcome.status === "completed"
                          ? "done"
                          : ("failed" as const);
                      fresh.workflow.stage = outcome.status === "completed" ? "done" : "review";
                    }
                  });
                  problems[problems.length - 1]!.fixed = true;
                }
              } else {
                problems.push({
                  scope: "task",
                  taskId: task.id,
                  message: "review worker exited with unknown outcome — findings may be incomplete",
                });
              }
            }
          }
        }
      }

      // --- Backend session checks (skipped when the task's backend is unavailable) ---
      if (!snap.available(kind)) continue;

      if (!task.sessionId) {
        if (task.status === "starting") {
          problems.push({
            scope: "task",
            taskId: task.id,
            message: "status starting but no session id — crashed during launch",
            fix: "status starting → new (relaunchable)",
          });
          if (opts.fix && !isMerged) {
            task.status = "new";
            upsertTask(upsertTarget(task, repoRoot), task);
            problems[problems.length - 1]!.fixed = true;
          }
        }
        continue;
      }

      const alive = await snap.sessionAlive(kind, task.sessionId);
      if (!alive) {
        if (task.status === "running" || task.status === "starting" || task.status === "needs_input") {
          problems.push({
            scope: "session",
            taskId: task.id,
            message: `${kind} session ${task.sessionId} is gone while task says ${task.status}`,
            fix:
              "status → stopped; clear pending needs_input (nothing is running; outcome from worker events if any)",
          });
          if (opts.fix) {
            task.status = "stopped";
            delete task.needsInput;
            recordLatestOutcome(task);
            upsertTask(upsertTarget(task, repoRoot), task);
            problems[problems.length - 1]!.fixed = true;
          }
        }
        continue;
      }

      // Session alive. Agent pane state decides.
      if (task.agentPaneId) {
        const running = await snap.agentRunning(kind, task.sessionId, task.agentPaneId);
        if (running === null) {
          problems.push({
            scope: "session",
            taskId: task.id,
            message: "agent process inspection failed (session alive) — treated as unknown, NOT as stopped",
          });
          continue;
        }
        if (running) {
          if (task.status === "stopped" || task.status === "starting") {
            problems.push({
              scope: "task",
              taskId: task.id,
              message: `agent process is running but task says ${task.status}`,
              fix: "status → running",
            });
            if (opts.fix && !isMerged) {
              task.status = "running";
              upsertTask(upsertTarget(task, repoRoot), task);
              problems[problems.length - 1]!.fixed = true;
            }
          }
          continue;
        }
        // Agent not running: derive outcome from worker events when present.
        const outcome = readWorkerOutcome(latestWorkerDir(task));
        if (task.status === "running" || task.status === "starting" || task.status === "needs_input") {
          const derived = outcome?.status ?? "unknown";
          problems.push({
            scope: "task",
            taskId: task.id,
            message: outcome
              ? `worker exited; classified outcome ${derived}${outcome.reason ? ` — ${outcome.reason}` : ""} (task still says ${task.status})`
              : "agent exited with no worker event log (interactive session?)",
            fix: "status → stopped; record outcome on worker run; clear pending needs_input",
          });
          if (opts.fix && !isMerged) {
            task.status = "stopped";
            delete task.needsInput;
            recordLatestOutcome(task);
            upsertTask(upsertTarget(task, repoRoot), task);
            problems[problems.length - 1]!.fixed = true;
          }
        } else if (outcome && outcome.status !== "unknown" && !isMerged) {
          // Task already stopped/merged; refresh recorded outcome if missing.
          const runs = task.workers ?? [];
          const last = runs[runs.length - 1];
          if (last && !last.outcome && isTerminalOutcome(outcome.status)) {
            if (opts.fix) {
              last.outcome = outcome.status;
              last.endedAt = new Date().toISOString();
              upsertTask(upsertTarget(task, repoRoot), task);
              problems.push({
                scope: "task",
                taskId: task.id,
                message: `worker run missing recorded outcome`,
                fix: `record outcome ${outcome.status}`,
                fixed: true,
              });
            } else {
              problems.push({
                scope: "task",
                taskId: task.id,
                message: `worker run missing recorded outcome (events say ${outcome.status})`,
                fix: `record outcome ${outcome.status}`,
              });
            }
          }
        }
      }
    }
  }

  // --- sandbox backend health + tmpdir probe (report only) ---
  if (process.platform === "darwin") {
    try {
      const { SeatbeltBackend, sandboxTmpProbe } = await import("./sandbox/seatbelt.ts");
      const backend = new SeatbeltBackend();
      const avail = await backend.available();
      if (!avail.ok) {
        problems.push({
          scope: "state",
          message: `sandbox backend "${backend.name}" unavailable: ${avail.reason} — sandboxed launches will fail closed`,
        });
      } else {
        // Probe the worker-crash class: profiles must allow pi's bash-tool
        // tmp log writes (os.tmpdir()).
        const probe = await sandboxTmpProbe({
          writablePaths: [join(stateRoot(), "projects")],
          readOnlyPaths: [],
          sessionStorePath: join(stateRoot(), "sessions-probe"),
          gatewayPort: 7777,
        });
        if (!probe.ok) {
          problems.push({
            scope: "state",
            message: `sandbox profile blocks pi's bash-tool tmp writes — workers will crash mid-task (${probe.detail}). Update seatbeltProfile or relaunch workers after fixing.`,
          });
        }
      }
    } catch {
      // ignore
    }
  }

  // --- orphan sessions (report only; never killed) ---
  for (const s of await snap.sessions()) {
    if (referencedSessions.has(s.sessionId)) continue;
    if (!s.label.startsWith("fader-")) continue; // not created by this tool
    const slug = s.label.slice(4).replace(/-review$/, "");
    const relation = taskIds.has(slug)
      ? `matches task "${slug}" but a different session id (task was restarted?)`
      : `label suggests a fader task "${slug}" matching no task record (crashed during creation?)`;
    problems.push({
      scope: "session",
      message:
        `orphan session ${s.sessionId} (label ${s.label}, backend ${s.backend}) — ${relation}\n` +
        `    inspect with: ${inspectHint(s.backend, s.sessionId)}\n` +
        `    remove manually if unwanted: ${killHint(s.backend, s.sessionId)}   (fader doctor never kills)`,
    });
  }

  // --- orphaned test-runner processes (report; kill only with killRunners) ---
  // The jest/vitest children agents leave behind when a run outlives its
  // session (stop, crash, missed kill on piped children). They reparent to
  // launchd and burn CPU for days. ps failure is "unknown", never evidence.
  try {
    const runners = opts.runners ?? { list: listRunnerProcesses, kill: killRunnerPids };
    const procs = await runners.list();
    const orphans = orphanedRunners(procs);
    let survived: number[] = [];
    if (opts.killRunners && orphans.length > 0) {
      survived = (await runners.kill(orphans.map((o) => o.pid))).survived;
    }
    for (const o of orphans) {
      problems.push({
        scope: "process",
        message:
          `orphaned test-runner process ${o.pid} (no agent ancestor): ${o.command.slice(0, 100)}` +
          (o.ppid === 1 ? " [reparented to launchd]" : ""),
        fix: opts.killRunners ? "terminate (SIGTERM → SIGKILL)" : "terminate manually: kill <pid> — or run: fader doctor --kill-runners",
        fixed: opts.killRunners && !survived.includes(o.pid) ? true : undefined,
      });
    }
    if (survived.length > 0) {
      problems.push({
        scope: "process",
        message: `some orphaned runners survived SIGKILL: ${survived.join(", ")} — investigate manually`,
      });
    }
  } catch {
    // ps unavailable or failed — report nothing (never evidence of anything)
  }

  return {
    rexAvailable,
    tmuxAvailable,
    problems,
    fixedCount: problems.filter((p) => p.fixed).length,
  };
}

function inspectHint(kind: BackendKind, sessionId: string): string {
  return kind === "rex" ? `rex session inspect ${sessionId}` : `tmux attach -t ${sessionId} (read-only: ctrl+b d to detach)`;
}

function killHint(kind: BackendKind, sessionId: string): string {
  return kind === "rex" ? `rex kill ${sessionId}` : `tmux kill-session -t ${sessionId}`;
}

/** Record the classified outcome (and pi session id) of the latest worker run. */
function recordLatestOutcome(task: Task): void {
  const outcome = readWorkerOutcome(latestWorkerDir(task));
  const runs = task.workers ?? [];
  const last = runs[runs.length - 1];
  if (last && outcome && isTerminalOutcome(outcome.status)) {
    last.outcome = outcome.status;
    last.endedAt = new Date().toISOString();
    attachPiSession(task, outcome);
  }
  task.workers = runs;
}
