import { backendForTask } from "./backends/index.ts";
import type { Task } from "./state.ts";

/**
 * Stop the agent in a pane: gentle interrupt first (the pi TUI treats
 * ctrl+c as interrupt), then force-close the pane. Returns true when the
 * agent was running and got interrupted.
 */
export async function stopAgent(task: Task, graceMs = 3000): Promise<boolean> {
  const sessionId = task.sessionId;
  const paneId = task.agentPaneId;
  if (!sessionId || !paneId) return false;
  const backend = backendForTask(task);

  const before = await backend.processState(sessionId, paneId);
  if (!before.reachable) return false;

  if (before.running) {
    try {
      await backend.sendKey(sessionId, paneId, "ctrl+c");
    } catch {
      // fall through to force close
    }
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      const state = await backend.processState(sessionId, paneId);
      if (!state.reachable || !state.running) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  try {
    await backend.close(sessionId, paneId);
  } catch {
    // pane may already be gone; that's fine
  }
  return before.running;
}
