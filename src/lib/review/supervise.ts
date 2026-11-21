import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Spawn the detached workflow supervisor for a review-enabled task. The
 * child is unref'd: it survives terminal closure and orchestrator exit and
 * exits on its own when the workflow reaches a terminal state.
 */
export function spawnSupervisorDetached(taskId: string): void {
  const cliPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cli.ts");
  const child = spawn(process.execPath, [cliPath, "_workflow-supervisor", taskId], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}
