import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { repoRootFrom } from "../lib/git.ts";
import { loadConfig } from "../lib/config.ts";
import { backendForTask } from "../lib/backends/index.ts";
import { prepareSandbox } from "../lib/sandbox/launch.ts";
import { toolGrantsFromConfig } from "../lib/sandbox/grants.ts";
import { writeWorkerEnv, readPiSessionIdFromEvents, latestWorkerDir, findPiSessionFile } from "../lib/workers/store.ts";
import { relaunchInSession } from "../lib/tasks.ts";
import { conventionsDocument } from "../lib/conventions.ts";
import { writeContextDoc } from "../lib/context.ts";
import { interactiveRunSh } from "../lib/launcher.ts";
import { stopAgent } from "../lib/agent.ts";
import { refreshTaskEnvFiles } from "../lib/env-files.ts";
import { writeWorkspaceMap } from "../lib/workspace.ts";
import { stateRoot, projectKey, resolveTask, resolutionError, reposOf, upsertTask } from "../lib/state.ts";
import { spawnSupervisorDetached } from "../lib/review/supervise.ts";
import { fail, info } from "../lib/ui.ts";

export interface RestartOptions {
  slug: string;
  sandbox?: string;
}

/**
 * dev restart: relaunch the agent in the EXISTING session, resuming the
 * previous pi conversation.
 *
 * Why this exists: the launcher regenerates its system-prompt appendices
 * (conventions, context dirs, workspace map) per launch, and pi applies the
 * CURRENT flags to a resumed session — so a restart is how `dev edit`'s
 * changes reach a live agent WITHOUT losing the chat. `dev stop` +
 * `dev start` instead creates a brand-new session (fresh conversation).
 *
 * Retention mechanics: pi sessions are JSONL files under the agent dir's
 * sessions/, laid out per-cwd. Which agent dir holds the previous session
 * depends on how the last run was launched: un-sandboxed runs use the
 * default agent dir (~/.pi/agent), sandboxed runs use the run's private
 * pi-agent copy. Restart LOCATES the session file across both, and — for a
 * sandboxed relaunch — copies it into the new run's pi-agent (the sandbox
 * denies the default agent dir) preserving the relative layout. Resume then
 * happens by explicit FILE PATH, sidestepping agent-dir resolution.
 */
export async function cmdRestart(opts: RestartOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { repoRoot, task } = resolution;
  const repos = reposOf(task, repoRoot);
  const primaryRoot = repos[0]!.repoRoot;
  if (!task.sessionId) fail(`task "${opts.slug}" not started (dev start ${opts.slug})`);

  const backend = backendForTask(task);
  if (!(await backend.sessionAlive(task.sessionId))) {
    fail(`session ${task.sessionId} is gone — use dev start ${opts.slug} to create a new one`);
  }

  // Previous pi session id: streamed into the last run's events.jsonl by the
  // lifecycle recorder as soon as pi started.
  const prevRunDir = latestWorkerDir(task);
  const prevPiSessionId = prevRunDir ? readPiSessionIdFromEvents(join(prevRunDir, "events.jsonl")) : undefined;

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

  // Sandbox: same defaults as dev start (--sandbox=off escapes).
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

  // Locate the previous session FILE (private pi-agent first, then the
  // default agent dir) and, for sandboxed relaunches, copy it into the new
  // run's pi-agent — the sandbox would deny reads of the default location.
  const prevAgentSessions = prevRunDir ? join(prevRunDir, "pi-agent", "sessions") : "";
  const sessionHit = prevPiSessionId
    ? findPiSessionFile(
        [prevAgentSessions, join(homedir(), ".pi", "agent", "sessions")].filter(Boolean),
        prevPiSessionId,
      )
    : undefined;
  let piSessionRef: string | undefined;
  if (sessionHit) {
    if (sandboxOn && workerAgentDir) {
      const target = join(workerAgentDir, "sessions", sessionHit.rel);
      mkdirSync(join(workerAgentDir, "sessions", sessionHit.rel.split("/").slice(0, -1).join("/")), {
        recursive: true,
      });
      copyFileSync(sessionHit.path, target);
      piSessionRef = target;
      info("  pi session files carried into the new run's agent dir");
    } else if (!sandboxOn) {
      piSessionRef = sessionHit.path;
    }
  }

  // Multi-repo workspace map + conventions + context — regenerated fresh so
  // the resumed session picks up the CURRENT system-prompt appendices.
  const workspaceMapPath = repos.length > 1 ? writeWorkspaceMap(runDir, repos) : undefined;
  const conventionsPath = join(runDir, "conventions.md");
  writeFileSync(conventionsPath, conventionsDocument(config.prompts));
  const contextPath = writeContextDoc(runDir, contextDirs);

  const extPath = join(import.meta.dirname, "..", "..", "extensions", "lifecycle-recorder.ts");
  const launcher = interactiveRunSh(runDir, {
    gatewayPort,
    sandboxPrefix,
    extPath,
    worktree: task.worktree,
    agentDir: workerAgentDir,
    gitConfig: grantGitConfig,
    workspaceMapPath,
    conventionsPath,
    contextPath,
    piSessionRef,
  });
  const agentArgs = ["bash", launcher, lifecycleLog, model, thinking];

  // New worker run record. The previous implementation run entry is dropped
  // when it has no recorded outcome (this restart interrupted it mid-run).
  task.workers = [
    ...(task.workers ?? []).filter(
      (w) => (w.role ?? "implementation") !== "implementation" || w.dir !== prevRunDir || w.outcome !== undefined,
    ),
    { dir: runDir, startedAt, role: "implementation", piSessionId: prevPiSessionId },
  ];

  const agentPaneId = await relaunchInSession(task, repoRoot, agentArgs).catch((err: unknown) =>
    fail(err instanceof Error ? err.message : String(err)),
  );
  if (sandboxOn) spawnSupervisorDetached(task.id);
  upsertTask(primaryRoot, task);

  info(
    piSessionRef
      ? `Agent restarted, conversation resumed (pi session ${prevPiSessionId!.slice(0, 8)}…, pane ${agentPaneId}).`
      : "Agent restarted (no previous pi session found — fresh conversation).",
  );
  if (contextDirs.length > 0) info(`  context dirs: ${contextDirs.join(", ")}`);
  info(`Next: dev attach ${task.id}`);
}
