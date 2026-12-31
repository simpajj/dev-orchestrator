import { repoRootFrom } from "../lib/git.ts";
import { stopAgent } from "../lib/agent.ts";
import { backendForTask } from "../lib/backends/index.ts";
import { resolveTask, resolutionError, upsertTask } from "../lib/state.ts";
import { fail, info } from "../lib/ui.ts";

export interface DetachOptions {
  slug: string;
}

/** fader detach: end the agent but keep the session (shell tab survives). */
export async function cmdDetach(opts: DetachOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { repoRoot, task } = resolution;
  if (!task.sessionId) fail(`task "${opts.slug}" not started (fader start ${opts.slug})`);

  if (!task.agentPaneId) fail(`task "${opts.slug}" has no agent pane (already detached?)`);

  const wasRunning = await stopAgent(task);
  info(wasRunning ? "Agent interrupted." : "Agent pane was not running.");

  const sessionAlive = await backendForTask(task).sessionAlive(task.sessionId);
  task.status = "stopped";
  delete task.needsInput;
  upsertTask(repoRoot, task);

  if (sessionAlive) {
    info(`Session ${task.sessionId} kept (shell tab). Reattach with: fader attach ${task.id}`);
  } else {
    info(`Session ${task.sessionId} closed with the agent (no other panes).`);
  }
}
