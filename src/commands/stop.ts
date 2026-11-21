import { repoRootFrom } from "../lib/git.ts";
import { stopAgent } from "../lib/agent.ts";
import { backendForTask, backendKindOfTask } from "../lib/backends/index.ts";
import { resolveTask, resolutionError, upsertTask } from "../lib/state.ts";
import { fail, info } from "../lib/ui.ts";

export interface StopOptions {
  slug: string;
}

/** dev stop: end the agent AND destroy the session. */
export async function cmdStop(opts: StopOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { repoRoot, task } = resolution;
  if (!task.sessionId) fail(`task "${opts.slug}" not started (dev start ${opts.slug})`);
  const backend = backendForTask(task);

  const wasRunning = task.agentPaneId
    ? await stopAgent(task)
    : false;
  info(wasRunning ? "Agent interrupted." : "Agent pane was not running.");

  if (await backend.sessionAlive(task.sessionId)) {
    await backend.killSession(task.sessionId);
    info(`${backendKindOfTask(task)} session ${task.sessionId} destroyed.`);
  } else {
    info(`Session ${task.sessionId} was already gone.`);
  }

  task.status = "stopped";
  upsertTask(repoRoot, task);
  info(`Task ${task.id} stopped. Worktree kept: ${task.worktree}`);
}
