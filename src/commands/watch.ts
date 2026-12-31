import { readdirSync } from "node:fs";
import { join } from "node:path";
import { backendForTask, backendKindOfTask } from "../lib/backends/index.ts";
import { rexEventsStream } from "../lib/backends/rex.ts";import {
  attachPiSession,
  latestWorkerDir,
  readWorkerOutcome,
} from "../lib/workers/store.ts";
import { liveSignals, describeSignals } from "../lib/workers/live.ts";
import { notifyCompletion } from "../lib/notify.ts";
import { isAwaitingHumanInput, summarizeQuestion } from "../lib/human-input.ts";
import { findTaskAnywhere, loadProjectStrict, stateRoot, upsertTask, type Task } from "../lib/state.ts";
import { runWatch, type WatchDeps } from "../lib/watch.ts";
import { info } from "../lib/ui.ts";
import { eventsPathForRun } from "../lib/trusted.ts";

export interface WatchOptions {
  slug?: string;
}

/**
 * fader watch: live monitor. One server-wide Rex event listener + one
 * completion waiter per running worker. Foreground only — no daemon; all
 * state changes persist through the normal locked state file.
 */
export async function cmdWatch(opts: WatchOptions): Promise<void> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  /** Provide rex events only when rex backs a running task. */
  const hasRunningRexTasks = (): boolean =>
    allProjectsTasks().some(
      ({ task: t }) =>
        (t.status === "running" || t.status === "starting" || isAwaitingHumanInput(t)) &&
        t.sessionId &&
        backendKindOfTask(t) === "rex",
    );

  // Scan keeps each task's owning repo root (state file location) so
  // recordCompletion can persist to the right file — single-repo tasks have
  // no `repos` array, so the scan is the only source for this.
  const allProjectsTasks = (): Array<{ task: Task; repoRoot: string }> => {
    const projectsDir = join(stateRoot(), "projects");
    const out: Array<{ task: Task; repoRoot: string }> = [];
    let entries: string[] = [];
    try {
      entries = readdirSync(projectsDir);
    } catch {
      return out;
    }
    for (const entry of entries) {
      try {
        const { repoRoot, tasks } = loadProjectStrict(join(projectsDir, entry));
        for (const task of tasks) out.push({ task, repoRoot: repoRoot || entry });
      } catch {
        // corrupt/missing project state — doctor reports it; watch skips
      }
    }
    return out;
  };

  const deps: WatchDeps = {
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    runningTasks: () =>
      allProjectsTasks()
        .filter(
          ({ task: t }) =>
            (t.status === "running" || t.status === "starting" || isAwaitingHumanInput(t)) &&
            t.sessionId &&
            t.agentPaneId &&
            (!opts.slug || t.id === opts.slug),
        )
        .map((e) => e.task),
    loadTask: (id) => findTaskAnywhere(id),
    taskBySession: (sessionId) =>
      allProjectsTasks().find((e) => e.task.sessionId === sessionId)?.task,
    recordCompletion: (taskId) => {
      const entry = allProjectsTasks().find((e) => e.task.id === taskId);
      const task = entry?.task;
      if (
        !entry ||
        !task ||
        (task.status !== "running" && task.status !== "starting" && !isAwaitingHumanInput(task))
      ) {
        return { applied: false, outcome: null }; // stale/duplicate waiter result
      }
      const outcome = readWorkerOutcome(latestWorkerDir(task));
      task.status = "stopped";
      delete task.needsInput;
      attachPiSession(task, outcome);
      const runs = task.workers ?? [];
      const last = runs[runs.length - 1];
      if (
        last &&
        outcome &&
        (outcome.status === "completed" || outcome.status === "failed" || outcome.status === "interrupted")
      ) {
        last.outcome = outcome.status;
        last.endedAt = new Date().toISOString();
      }
      task.workers = runs;
      upsertTask(entry.repoRoot, task);
      return { applied: true, outcome };
    },
    notify: (taskId, outcome) =>
      notifyCompletion(taskId, `worker ${outcome?.status ?? "unknown"}${outcome?.reason ? ` — ${outcome.reason}` : ""}`),
    events: hasRunningRexTasks() ? () => rexEventsStream(controller.signal) : undefined,
    spawnWaiter: async (task) => {
      // Signal ties the backend wait to the watch lifecycle: SIGINT/SIGTERM
      // kills pending waiters so the process can exit and flush output.
      const res = await backendForTask(task).wait(task.sessionId!, task.agentPaneId!, undefined, controller.signal);
      if (res.kind === "timeout") return { exitCode: null, failed: true };
      if (res.kind === "failed") return { exitCode: null, failed: true };
      return { exitCode: res.exitCode };
    },
    log: (line) => console.log(line),
  };

  info(
    `Watching${opts.slug ? ` task ${opts.slug}` : " all tasks"} — ctrl+c to stop. ` +
      `Completion signals via backend waits${hasRunningRexTasks() ? "; structure changes via rex events" : " (polling)"}.`,
  );

  // Stall/runaway checker: its own timer, because the rex event loop blocks
  // on the stream exactly when nothing is happening — which is when a stall
  // happens. Warns once per (task, run, signal-kind) until the state changes.
  const warned = new Map<string, string>(); // taskId -> last warned signature
  const checkStalls = (): void => {
    for (const { task } of allProjectsTasks()) {
      // A blocked ask_human call is not a stall: the human owns the delay.
      // Surface it separately (checkNeedsInput) instead of warning.
      if (isAwaitingHumanInput(task)) {
        warned.delete(task.id);
        continue;
      }
      const active = (task.status === "running" || task.status === "starting") && task.sessionId && task.agentPaneId;
      if (!active) {
        warned.delete(task.id);
        continue;
      }
      if (opts.slug && task.id !== opts.slug) continue;
      const implDir = latestWorkerDir(task);
      const signals = implDir ? liveSignals(eventsPathForRun(implDir)) : null;
      if (!signals) continue;
      const kinds = [signals.stalled && "stall", signals.runaway && "runaway"].filter(Boolean) as string[];
      if (kinds.length === 0) {
        warned.delete(task.id);
        continue;
      }
      const signature = `${kinds.sort().join("+")}@${latestWorkerDir(task)}`;
      if (warned.get(task.id) === signature) continue;
      warned.set(task.id, signature);
      info(`[watch] ⚠ task ${task.id}: ${describeSignals(signals)}`);
    }
  };
  // needs_input is a human task, not a health problem. Print it as soon as
  // it appears (and on watch startup); never warn about a "stall" while the
  // worker is blocked on a person.
  const notifiedInput = new Map<string, string>(); // taskId -> requestId
  const checkNeedsInput = (): void => {
    for (const { task } of allProjectsTasks()) {
      if (opts.slug && task.id !== opts.slug) continue;
      const pending = task.needsInput;
      if (!isAwaitingHumanInput(task) || !pending) {
        notifiedInput.delete(task.id);
        continue;
      }
      if (notifiedInput.get(task.id) === pending.requestId) continue;
      notifiedInput.set(task.id, pending.requestId);
      info(`[watch] ⏸ task ${task.id} needs input: ${summarizeQuestion(pending.question)}`);
      if (pending.context) info(`         context: ${summarizeQuestion(pending.context, 200)}`);
      if (pending.options && pending.options.length > 0) {
        info(`         options: ${pending.options.map((o, i) => `${i + 1}) ${o}`).join("  ·  ")}`);
      }
      info(`         answer: fader answer ${task.id} "<response>"  (or A in fader ui)`);
    }
  };
  const stallTimer = setInterval(checkStalls, STALL_CHECK_MS);
  const inputTimer = setInterval(checkNeedsInput, INPUT_CHECK_MS);
  checkNeedsInput();
  try {
    await runWatch(deps, { slug: opts.slug, shouldStop: () => controller.signal.aborted });
  } finally {
    clearInterval(stallTimer);
    clearInterval(inputTimer);
  }
  info("[watch] stopped.");
}

/** Stall checks are cheap (mtime + one file read); a minute is plenty. */
const STALL_CHECK_MS = 60_000;
/** Human-input alerts are time-sensitive; poll the state files more often. */
const INPUT_CHECK_MS = 5_000;
