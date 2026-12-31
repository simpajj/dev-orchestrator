import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRootFrom } from "../lib/git.ts";
import { loadConfig } from "../lib/config.ts";
import { backendForTask } from "../lib/backends/index.ts";
import { prepareSandbox } from "../lib/sandbox/launch.ts";
import { toolGrantsFromConfig } from "../lib/sandbox/grants.ts";
import { writeWorkerEnv, latestWorkerDir, resolvePiSessionResume } from "../lib/workers/store.ts";
import { relaunchInSession } from "../lib/tasks.ts";
import { conventionsDocument } from "../lib/conventions.ts";
import { writeContextDoc } from "../lib/context.ts";
import { interactiveRunSh } from "../lib/launcher.ts";
import { stopAgent } from "../lib/agent.ts";
import { refreshTaskEnvFiles } from "../lib/env-files.ts";
import { writeWorkspaceMap } from "../lib/workspace.ts";
import { stateRoot, projectKey, resolveTask, resolutionError, reposOf, upsertTask } from "../lib/state.ts";
import { spawnSupervisorDetached } from "../lib/review/supervise.ts";
import { latestReviewFixPlan } from "../lib/review/findings.ts";
import { fail, info } from "../lib/ui.ts";

export interface RestartOptions {
  slug: string;
  sandbox?: string;
  /** Start a new pi conversation instead of resuming the previous one. */
  fresh?: boolean;
  /** Seed the latest review's blocking findings as the next turn. */
  fromReview?: boolean;
  /** 1-based findings to keep (requires --from-review). */
  only?: string;
  /** 1-based findings to drop (requires --from-review). */
  ignore?: string;
}

/**
 * fader restart: relaunch the agent in the existing session, resuming the
 * previous pi conversation.
 *
 * Restart exists because the launcher regenerates its system-prompt
 * appendices (conventions, context dirs, workspace map) per launch, and pi
 * applies the current flags to a resumed session — so a restart is how
 * `fader edit`'s changes reach a live agent without losing the chat.
 * `fader stop` + `fader start` instead creates a brand-new session (fresh
 * conversation).
 *
 * Retention mechanics: pi sessions are JSONL files under the agent dir's
 * sessions/, laid out per-cwd. Which agent dir holds the previous session
 * depends on how the last run was launched: un-sandboxed runs use the
 * default agent dir (~/.pi/agent), sandboxed runs use the run's private
 * pi-agent copy. Restart locates the session file across both, and — for a
 * sandboxed relaunch — copies it into the new run's pi-agent (the sandbox
 * denies the default agent dir) preserving the relative layout. Resume then
 * happens by explicit file PATH, sidestepping agent-dir resolution.
 */
export async function cmdRestart(opts: RestartOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { repoRoot, task } = resolution;
  const repos = reposOf(task, repoRoot);
  const primaryRoot = repos[0]!.repoRoot;

  if (!opts.fromReview && (opts.only !== undefined || opts.ignore !== undefined)) {
    fail("--only/--ignore require --from-review");
  }

  // Validate --from-review before touching the live agent: an invalid
  // review must never interrupt a working session. Interactive sessions do
  // not enforce execution.recovery.maxReviewFixAttempts (headless only).
  let reviewPrompt: string | undefined;
  if (opts.fromReview) {
    const plan = latestReviewFixPlan(task, Number.POSITIVE_INFINITY, {
      allowActive: true,
      ...(opts.only !== undefined ? { only: opts.only } : {}),
      ...(opts.ignore !== undefined ? { ignore: opts.ignore } : {}),
    });
    if (!plan.ok) fail(plan.reason);
    reviewPrompt = plan.prompt;
  }

  if (!task.sessionId) fail(`task "${opts.slug}" not started (fader start ${opts.slug})`);

  const backend = backendForTask(task);
  if (!(await backend.sessionAlive(task.sessionId))) {
    fail(`session ${task.sessionId} is gone — use fader start ${opts.slug} to create a new one`);
  }

  // Previous pi session id: streamed into the last run's events.jsonl by the
  // lifecycle recorder as soon as pi started.
  const prevRunDir = latestWorkerDir(task, "implementation");

  // Stop the agent pane (gentle interrupt; shell panes survive).
  const wasRunning = task.agentPaneId ? await stopAgent(task) : false;
  info(wasRunning ? "Agent interrupted." : "Agent pane was not running.");

  const config = loadConfig();
  const model = config.defaultModel;
  const thinking = config.defaultThinking;

  // Refresh env files (.env* copies) before relaunch.
  await refreshTaskEnvFiles(task, repoRoot);

  // New run dir (per-run artifacts: lifecycle log, conventions, context).
  const startedAt = new Date().toISOString();
  const runDir = join(
    stateRoot(),
    "projects",
    projectKey(primaryRoot),
    "workers",
    task.id,
    startedAt.replace(/[:.]/g, "-"),
  );
  mkdirSync(runDir, { recursive: true });
  const lifecycleLog = join(runDir, "events.jsonl");
  writeFileSync(lifecycleLog, "", { flag: "ax" });

  // Sandbox: same defaults as fader start (--sandbox=off escapes).
  const sandboxOn = opts.sandbox !== "off";
  const contextDirs = task.contextDirs ?? [];
  let gatewayPort: number | undefined;
  let sandboxPrefix: string[] | undefined;
  let workerAgentDir: string | undefined;
  let grantGitConfig: Array<{ k: string; v: string }> | undefined;
  if (sandboxOn) {
    const sb = await prepareSandbox({
      taskId: task.id,
      worktrees: repos.map((r) => r.worktree),
      contextDirs,
      runDir,
      toolGrants: toolGrantsFromConfig(config),
    }).catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
    gatewayPort = sb.gatewayPort;
    sandboxPrefix = sb.prefix;
    workerAgentDir = sb.agentDir;
    grantGitConfig = sb.grants?.gitConfig;
    writeWorkerEnv(runDir, sb.grants?.env);
    for (const note of sb.grants?.notes ?? []) info(`  sandbox grant: ${note}`);
  }

  // Locate the previous session file and, for sandboxed relaunches, copy it
  // into the new run's private agent dir (shared helper — also used by
  // fader start).
  const resume = opts.fresh
    ? { ref: undefined, piSessionId: undefined, carried: false }
    : resolvePiSessionResume(prevRunDir, sandboxOn ? workerAgentDir : undefined);
  const piSessionRef = resume.ref;
  const prevPiSessionId = resume.piSessionId;
  if (resume.carried) info("  pi session files carried into the new run's agent dir");
  if (reviewPrompt !== undefined) {
    info(`  seeding the latest review findings as the next turn (interactive; attempt cap not enforced)`);
  }

  // Multi-repo workspace map + conventions + context — regenerated fresh so
  // the resumed session picks up the current system-prompt appendices.
  const workspaceMapPath = repos.length > 1 ? writeWorkspaceMap(runDir, repos) : undefined;
  const conventionsPath = join(runDir, "conventions.md");
  writeFileSync(conventionsPath, conventionsDocument(config.prompts));
  const contextPath = writeContextDoc(runDir, contextDirs);

  const extPath = join(import.meta.dirname, "..", "..", "extensions", "lifecycle-recorder.ts");
  const lspExtPath = join(import.meta.dirname, "..", "..", "extensions", "lsp-tools.ts");
  const launcher = interactiveRunSh(runDir, {
    gatewayPort,
    sandboxPrefix,
    extPath,
    lspExtPath,
    worktree: task.worktree,
    agentDir: workerAgentDir,
    gitConfig: grantGitConfig,
    workspaceMapPath,
    conventionsPath,
    contextPath,
    piSessionRef,
    ...(reviewPrompt !== undefined ? { prompt: reviewPrompt } : {}),
  });
  const agentArgs = ["bash", launcher, lifecycleLog, model, thinking];

  // New worker run record. The previous implementation run entry is dropped
  // when it has no recorded outcome (this restart interrupted it mid-run).
  task.workers = [
    ...(task.workers ?? []).filter(
      (w) => (w.role ?? "implementation") !== "implementation" || w.dir !== prevRunDir || w.outcome !== undefined,
    ),
    { dir: runDir, startedAt, role: "implementation", piSessionId: prevPiSessionId, mode: "interactive" },
  ];

  const agentPaneId = await relaunchInSession(task, repoRoot, agentArgs).catch((err: unknown) =>
    fail(err instanceof Error ? err.message : String(err)),
  );
  if (sandboxOn) spawnSupervisorDetached(task.id);
  upsertTask(primaryRoot, task);

  info(
    opts.fresh === true
      ? `Agent restarted (fresh conversation, pane ${agentPaneId}).`
      : piSessionRef
        ? `Agent restarted, conversation resumed (pi session ${prevPiSessionId!.slice(0, 8)}…, pane ${agentPaneId}).`
        : "Agent restarted (no previous pi session found — fresh conversation).",
  );
  if (contextDirs.length > 0) info(`  context dirs: ${contextDirs.join(", ")}`);
  info(`Next: fader attach ${task.id}`);
}
