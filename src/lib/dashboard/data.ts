import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  latestWorkerRun,
  loadProjectStrict,
  projectDir,
  stateRoot,
  type Task,
} from "../state.ts";
import { liveSignals } from "../workers/live.ts";
import { eventsPathForRun } from "../trusted.ts";
import { readWorkerOutcome, taskUsage } from "../workers/store.ts";
import { latestReviewFindings } from "../review/findings.ts";
import type { DashboardEntry } from "./model.ts";

export interface DashboardLoadOptions {
  /** When set, load only this project (explicit --repo scope). */
  repoRoot?: string | null;
}

export interface DashboardLoadResult {
  entries: DashboardEntry[];
  /** Non-fatal project read errors, shown in the task pane. */
  errors: string[];
}

function errorLine(err: unknown): string {
  return err instanceof Error ? err.message.split("\n")[0]! : String(err);
}

function entryFor(task: Task, repoRoot: string, project: string): DashboardEntry {
  const run = latestWorkerRun(task);
  const outcome = run ? (readWorkerOutcome(run.dir)?.status ?? null) : null;
  const active = task.status === "running" || task.status === "starting";
  const live = active && run ? liveSignals(eventsPathForRun(run.dir)) : null;
  return {
    task,
    repoRoot: repoRoot || task.repos?.[0]?.repoRoot || process.cwd(),
    projectDir: project,
    usage: taskUsage(task),
    outcome,
    live,
    blockingFindings: latestReviewFindings(task)?.counts.blocking ?? 0,
  };
}

/**
 * Read dashboard task state without touching the TTY. With repoRoot set it is
 * scoped to that project's tasks.json; otherwise it scans every project under
 * the state root (the same source `fader list` uses). Never mutates state.
 */
export function loadDashboardEntries(opts: DashboardLoadOptions = {}): DashboardLoadResult {
  const entries: DashboardEntry[] = [];
  const errors: string[] = [];
  const repoRoot = opts.repoRoot ?? null;

  if (repoRoot) {
    const project = projectDir(repoRoot);
    try {
      // Strict reader, not loadTasks: the dashboard is read-only and must not
      // trigger loadTasks' eager schema-migration write.
      const { repoRoot: recordedRoot, tasks } = loadProjectStrict(project);
      for (const task of tasks) entries.push(entryFor(task, recordedRoot || repoRoot, project));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") errors.push(errorLine(err));
    }
  } else {
    const projectsDir = join(stateRoot(), "projects");
    let dirs: string[] = [];
    try {
      dirs = readdirSync(projectsDir);
    } catch {
      return { entries, errors };
    }
    for (const dir of dirs) {
      const project = join(projectsDir, dir);
      try {
        const { repoRoot: recordedRoot, tasks } = loadProjectStrict(project);
        for (const task of tasks) entries.push(entryFor(task, recordedRoot, project));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        errors.push(errorLine(err));
      }
    }
  }

  entries.sort((a, b) => a.task.createdAt.localeCompare(b.task.createdAt));
  return { entries, errors };
}
