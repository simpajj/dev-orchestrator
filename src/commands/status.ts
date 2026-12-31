import { existsSync } from "node:fs";
import { join } from "node:path";
import { hasUncommittedChanges, repoRootFrom } from "../lib/git.ts";
import { backendForTask, backendKindOfTask } from "../lib/backends/index.ts";
import { resolveTask, resolutionError, latestWorkerRun, loadTasks, reposOf, upsertTask, type Task } from "../lib/state.ts";
import { attachPiSession, latestWorkerDir, readWorkerOutcome, taskUsage, usageForRole } from "../lib/workers/store.ts";
import { liveSignals, describeSignals } from "../lib/workers/live.ts";
import { readExecutionSummary, describeExecution } from "../lib/execution.ts";
import { formatCost, formatUsage } from "../lib/workers/usage.ts";
import { summarizeQuestion } from "../lib/human-input.ts";
import { fail, info } from "../lib/ui.ts";
import { table } from "../lib/table.ts";
import { eventsPathForRun } from "../lib/trusted.ts";

interface LiveData {
  backend: "rex" | "tmux" | "-";
  session: "alive" | "gone" | "-";
  agent:
    | "running"
    | "waiting"
    | "gone"
    | "-"
    | `exit ${string}`
    | "completed"
    | "failed"
    | "interrupted"
    | "unknown";
  dirty: boolean | "-";
  repoCount: number;
  /** Live liveness signals — set only in --deep mode for running agents. */
  signals?: ReturnType<typeof liveSignals>;
}

async function inspect(repoRoot: string, task: Task, deep: boolean): Promise<LiveData> {
  const repos = reposOf(task, repoRoot);
  const repoCount = repos.length;
  const existing = repos.filter((r) => existsSync(r.worktree));
  if (existing.length === 0) return { backend: "-", session: "-", agent: "-", dirty: "-", repoCount };

  const dirties = await Promise.all(
    existing.map((r) => hasUncommittedChanges(r.worktree).catch((): "-" => "-")),
  );
  const dirty: boolean | "-" = dirties.some((d) => d === true)
    ? true
    : dirties.some((d) => d === "-")
      ? "-"
      : false;

  if (!task.sessionId) return { backend: "-", session: "-", agent: "-", dirty, repoCount };

  const backend = backendForTask(task);
  const sessionAlive = await backend.sessionAlive(task.sessionId);

  // Reconcile: a live status whose session disappeared is stopped. A
  // needs_input question without a worker is stale — clear it too.
  if (!sessionAlive) {
    if (task.status === "running" || task.status === "needs_input") {
      task.status = "stopped";
      delete task.needsInput;
      upsertTask(repos[0]!.repoRoot, task);
    }
    return { backend: backendKindOfTask(task), session: "gone", agent: "gone", dirty, repoCount };
  }

  let agent: LiveData["agent"] = "-";
  let signals: LiveData["signals"];
  if (deep && task.agentPaneId) {
    const ps = await backend.processState(task.sessionId, task.agentPaneId);
    if (!ps.reachable) {
      agent = "gone";
    } else if (ps.running) {
      // Waiting on a human is a distinct live state, not a stalled worker.
      agent = task.status === "needs_input" ? "waiting" : "running";
      // Stall/runaway evidence for LIVE workers: last write age of the
      // implementation run's event stream + its tool-error count. Never
      // computed while the worker waits for input.
      if (task.status !== "needs_input") {
        const implDir = latestWorkerDir(task);
        signals = implDir ? liveSignals(eventsPathForRun(implDir)) : undefined;
      }
    } else {
      // Prefer the classified outcome over the bare exit code.
      const outcome = readWorkerOutcome(latestWorkerDir(task));
      agent = outcome ? outcome.status : `exit ${ps.lastExit ?? "?"}`;
      // Reconcile coarse task status once the worker process is done.
      if (task.status === "running" || task.status === "needs_input") {
        task.status = "stopped";
        delete task.needsInput;
        attachPiSession(task, outcome);
        upsertTask(repos[0]!.repoRoot, task);
      }
    }
  } else if (task.agentPaneId) {
    agent =
      task.status === "running"
        ? "running"
        : task.status === "needs_input"
          ? "waiting"
          : "gone";
  }
  return { backend: backendKindOfTask(task), session: "alive", agent, dirty, repoCount, signals };
}

export interface StatusOptions {
  slug?: string;
  deep?: boolean;
}

export async function cmdStatus(opts: StatusOptions): Promise<void> {
  const cwdRepoRoot = await repoRootFrom(process.cwd());
  let repoRoot: string;
  let tasks: Task[];
  if (opts.slug) {
    // A slug resolves globally — status works from any directory.
    const resolution = resolveTask(opts.slug, cwdRepoRoot);
    if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
    repoRoot = resolution.repoRoot;
    tasks = [resolution.task];
  } else {
    // Listing is repo-scoped: outside a repo there is nothing to list.
    if (!cwdRepoRoot) fail("not inside a git repository (run from your project)");
    repoRoot = cwdRepoRoot;
    tasks = loadTasks(repoRoot);
  }
  if (tasks.length === 0) {
    info(opts.slug ? `No task "${opts.slug}".` : "No tasks. Create one with: fader new <slug>");
    return;
  }

  // Rows are collected first (inspect is async per task) so the table can
  // size its columns to the widest cell — fixed pads break on long ids.
  const rows: Array<{ task: Task; cells: string[]; live: LiveData }> = [];
  for (const task of tasks) {
    const live = await inspect(repoRoot, task, opts.deep ?? false);
    const branch = live.repoCount > 1 ? `${task.branch} (${live.repoCount} repos)` : task.branch;
    rows.push({
      task,
      live,
      cells: [
        task.id,
        task.status,
        live.backend,
        live.session,
        live.agent,
        live.dirty === true ? "yes" : live.dirty === false ? "no" : String(live.dirty),
        branch,
      ],
    });
  }
  // Prominent banner: waiting-on-human is the one state where the system is
  // blocked on the developer rather than making progress.
  const waiting = rows.filter((r) => r.task.status === "needs_input" || r.task.needsInput !== undefined);
  if (waiting.length > 0) {
    info(
      `⚠ ${waiting.length} task${waiting.length === 1 ? "" : "s"} waiting for input: ` +
        waiting.map((r) => r.task.id).join(", "),
    );
    info(
      `  Answer: fader answer <slug> "<response>"` +
        (waiting.length === 1 ? `  ·  or press A in fader ui` : `  ·  A in fader ui for the selected task`),
    );
  }
  info(table(["ID", "STATUS", "BACKEND", "SESSION", "AGENT", "DIRTY", "BRANCH"], rows.map((r) => r.cells)));
  for (const { task, live } of rows) {
    // The pending question is the actionable content — show it before the
    // workflow/execution summaries (and even if a stale record has status
    // needs_input without a question).
    if (task.needsInput) {
      const pending = task.needsInput;
      info(`  Needs input     ${summarizeQuestion(pending.question, 200)}`);
      if (pending.context) info(`  Context         ${summarizeQuestion(pending.context, 200)}`);
      if (pending.options && pending.options.length > 0) {
        info(`  Options         ${pending.options.map((o, i) => `${i + 1}) ${o}`).join("  ·  ")}`);
      }
      info(`  Answer          fader answer ${task.id} "<response>"  ·  A in fader ui`);
    } else if (task.status === "needs_input") {
      info(`  Needs input     (question record missing — fader answer ${task.id} or fader doctor)`);
    }
    if (task.workflow) {
      const wf = task.workflow;
      const implRun = latestWorkerRun(task, "implementation");
      const reviewRun = latestWorkerRun(task, "review");
      info(`  Implementation  ${implRun?.outcome ?? (task.status === "running" ? "running" : "in progress")}`);
      info(
        `  Review          ${wf.reviewStatus === "done" && reviewRun ? `${reviewRun.outcome ?? "done"}` : wf.reviewStatus}`,
      );
      info(`  Workflow        ${wf.stage === "done" ? "implement → review → done" : `implement → ${wf.stage}`}`);
    }
    // Adversarial challenge verdict (fader challenge / --adversarial).
    if (task.challenge) {
      const c = task.challenge;
      const m = c.mutants;
      const a = c.attack;
      info(
        `  Challenge       ${c.verdict}` +
          (a ? ` · ${a.verified} verified break(s), ${a.unverified} unverified` : "") +
          (m ? ` · ${m.survived} surviving mutant(s)` : ""),
      );
      info(`  Challenge file  ${c.report}`);
      if (c.verdict !== "survived") {
        info(`  Challenge fix   fader retry ${task.id} --from-challenge`);
      }
    }
    // Plan-first: the decision point (and only it) gets an actionable hint.
    if (task.plan && task.status === "awaiting_approval") {
      info(`  Plan            ${task.plan.file}`);
      info(`  Approval        pending — fader plan ${task.id} [--edit] to review · fader approve ${task.id} to implement`);
    }
    // Live liveness warnings (deep mode): a running worker silent for a
    // long time, or one flailing through tool errors.
    if (live.signals && (live.signals.stalled || live.signals.runaway)) {
      info(`  Worker          ${describeSignals(live.signals)}`);
    }
    // Execution evidence (monitoring/recovery summary) — concise;
    // the full record is execution.json in the run dir.
    const execDir = latestWorkerDir(task);
    const execution = execDir ? readExecutionSummary(execDir) : null;
    if (execution && (execution.turns > 0 || execution.recoveries > 0 || execution.interventionRequired)) {
      info(`  Execution       ${describeExecution(execution)}`);
    }
    // Usage line in single-task mode: cheap (a few file reads), and this is
    // where a human decides whether to keep, merge, or kill a task.
    if (opts.slug) {
      const usage = taskUsage(task);
      if (usage && (usage.costUsd > 0 || usage.turns > 0)) {
        const implCost = usageForRole(task, "implementation")?.costUsd ?? 0;
        const reviewCost = usageForRole(task, "review")?.costUsd ?? 0;
        const roleSplit =
          implCost > 0 && reviewCost > 0 ? ` (impl ${formatCost(implCost)} · review ${formatCost(reviewCost)})` : "";
        info(`  Usage           ${formatUsage(usage)}${roleSplit}`);
      }
    }
  }
}
