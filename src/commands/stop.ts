import { repoRootFrom } from "../lib/git.ts";
import { stopAgent } from "../lib/agent.ts";
import { backendForTask, backendKindOfTask } from "../lib/backends/index.ts";
import { resolveTask, resolutionError, upsertTask, latestWorkerRun } from "../lib/state.ts";
import { killTreeLive } from "../lib/proctree.ts";
import { fail, info } from "../lib/ui.ts";
import { runShPathForRun } from "../lib/trusted.ts";

export interface StopOptions {
  slug: string;
}

/** fader stop: end the agent and destroy the session. */
export async function cmdStop(opts: StopOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { repoRoot, task } = resolution;
  if (!task.sessionId) fail(`task "${opts.slug}" not started (fader start ${opts.slug})`);
  const backend = backendForTask(task);

  const wasRunning = task.agentPaneId
    ? await stopAgent(task)
    : false;
  info(wasRunning ? "Agent interrupted." : "Agent pane was not running.");

  // Orphan guard: killing the pane does not reliably kill its descendants
  // (piped children, detached grandchildren reparent to launchd). Sweep the
  // worker's process tree (run.sh → pi → children) before the session dies.
  // Best-effort and bounded: failures never block the stop.
  const run = latestWorkerRun(task, "implementation");
  if (run) {
    try {
      const { listProcessTable, pidsMatching, descendantsOf } = await import("../lib/proctree.ts");
      const table = await listProcessTable();
      const runShPids = pidsMatching(runShPathForRun(run.dir), table).filter((p) => p !== process.pid);
      const targets = new Set<number>();
      for (const pid of runShPids) {
        targets.add(pid);
        for (const d of descendantsOf(pid, table)) targets.add(d);
      }
      if (targets.size > 0) {
        let survivors = 0;
        let sweepFailed = false;
        for (const root of runShPids) {
          const result = await killTreeLive(root, { graceMs: 1_000, cleanupMs: 3_000 });
          if (!result) sweepFailed = true;
          else survivors += result.survived.length;
        }
        info(
          sweepFailed
            ? "Worker process sweep failed (process table unreadable) — check for orphaned processes."
            : survivors === 0
              ? `Worker process tree terminated (${targets.size} process${targets.size === 1 ? "" : "es"}).`
              : `Warning: ${survivors} worker process(es) survived termination — see fader doctor --kill-runners.`,
        );
      }
    } catch {
      // never block the stop over the sweep
    }
  }

  if (await backend.sessionAlive(task.sessionId)) {
    await backend.killSession(task.sessionId);
    info(`${backendKindOfTask(task)} session ${task.sessionId} destroyed.`);
  } else {
    info(`Session ${task.sessionId} was already gone.`);
  }

  task.status = "stopped";
  delete task.needsInput;
  upsertTask(repoRoot, task);
  info(`Task ${task.id} stopped. Worktree kept: ${task.worktree}`);
}
