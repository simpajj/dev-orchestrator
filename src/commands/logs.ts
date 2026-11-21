import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRootFrom } from "../lib/git.ts";
import { backendForTask } from "../lib/backends/index.ts";
import { resolveTask, resolutionError } from "../lib/state.ts";
import { assistantTextFromStream, latestWorkerDir } from "../lib/workers/store.ts";
import { fail, info } from "../lib/ui.ts";

export interface LogsOptions {
  slug: string;
  lines: number;
}

export async function cmdLogs(opts: LogsOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const task = resolution.task;
  if (!task.sessionId) fail(`task "${opts.slug}" not started (dev start ${opts.slug})`);

  const paneId = task.agentPaneId ?? task.shellPaneId;
  const backend = backendForTask(task);

  // Prefer the live pane; fall back to the captured event stream (works
  // after the session/worktree is gone, and for multi-repo review).
  let text = "";
  if (paneId) {
    text = await backend.capture(task.sessionId, paneId).catch(() => "");
  }
  if (text.trim() === "") {
    const workerDir = latestWorkerDir(task);
    if (workerDir) {
      try {
        const raw = readFileSync(join(workerDir, "events.jsonl"), "utf8");
        const assistant = assistantTextFromStream(raw);
        if (assistant) {
          info(`(from captured events: ${workerDir})`);
          process.stdout.write(assistant + "\n");
          return;
        }
      } catch {
        // fall through to error
      }
    }
    fail(`no output available for task "${opts.slug}"`);
  }
  const lines = text.split("\n");
  const tail = lines.slice(-opts.lines);
  process.stdout.write(tail.join("\n"));
}
