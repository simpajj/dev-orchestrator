import { spawnSync } from "node:child_process";
import { repoRootFrom } from "../lib/git.ts";
import { backendForTask, backendKindOfTask } from "../lib/backends/index.ts";
import { resolveTask, resolutionError } from "../lib/state.ts";
import { fail, info } from "../lib/ui.ts";

export interface AttachOptions {
  slug: string;
  /** Skip the terminal takeover: focus the pane only (already-attached clients). */
  noAttach?: boolean;
}

/**
 * dev attach: bring the task's session to the foreground.
 *
 * Backend semantics differ by design:
 * - rex: focus the pane in the CLI, then best-effort ask the Rex app to
 *   display the session (Remote Control).
 * - tmux: focus the pane INSIDE tmux, then turn THIS terminal into the
 *   session's client (`tmux attach`). Detach with ctrl-b d. There is no GUI
 *   to push into — without a client the session is invisible, which is why
 *   `focus` alone shows nothing. Already inside tmux? switch-client instead
 *   of nesting a second attach.
 */
export async function cmdAttach(opts: AttachOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const task = resolution.task;
  if (!task.sessionId) fail(`task "${opts.slug}" not started (dev start ${opts.slug})`);

  const backend = backendForTask(task);
  const kind = backendKindOfTask(task);
  const alive = await backend.sessionAlive(task.sessionId);
  if (!alive) {
    fail(`${kind} session ${task.sessionId} is gone (status will update on next dev status)`);
  }

  // Focus the agent pane if it still exists; fall back to the shell pane.
  const target = task.agentPaneId ?? task.shellPaneId;
  if (target) {
    await backend.focus(task.sessionId, target);
    info(`Focused ${task.agentPaneId ? "agent" : "shell"} pane in ${task.sessionId}`);
  } else {
    info(`Session ${task.sessionId} is alive but has no recorded panes.`);
  }

  if (kind === "rex") {
    // Best-effort: ask the app client to display the session. Requires
    // Remote Control to be enabled in the Rex app's settings.
    try {
      await backend.displaySession?.(task.sessionId);
    } catch {
      info("Hint: enable Remote Control in the Rex app's Settings to auto-display sessions.");
    }
    return;
  }

  // tmux: a client must attach — nothing is rendered otherwise.
  if (opts.noAttach) {
    info(`Pane focused. Reattach manually with: tmux attach -t ${task.sessionId}`);
    return;
  }
  if (process.env.TMUX) {
    // Nested attach is refused by tmux; switch the current client instead.
    const switched = spawnSync("tmux", ["switch-client", "-t", task.sessionId], { stdio: "inherit" });
    if (switched.status !== 0) fail(`tmux switch-client failed: ${task.sessionId}`);
    return;
  }
  info(`Attaching to ${task.sessionId} — detach with ctrl-b d.`);
  const attached = spawnSync("tmux", ["attach", "-t", task.sessionId], { stdio: "inherit" });
  if (attached.error) fail(`tmux attach failed: ${attached.error.message}`);
}
