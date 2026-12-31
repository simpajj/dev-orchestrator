import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { repoRootFrom } from "../lib/git.ts";
import { loadConfig } from "../lib/config.ts";
import { openRouterKeyPresent, piInstalled } from "../lib/pi.ts";
import { backendOfKind, configuredBackend, parseBackendFlag, resolveBackendKind } from "../lib/backends/index.ts";
import { parseContextList, validateContextDirs, writeContextDoc } from "../lib/context.ts";
import { interactiveRunSh, type LauncherOptions } from "../lib/launcher.ts";
import { latestWorkerDir, resolvePiSessionResume } from "../lib/workers/store.ts";
import { resolveTask, resolutionError, reposOf, upsertTask, type Task } from "../lib/state.ts";
import { relaunchInSession } from "../lib/tasks.ts";
import { spawnSupervisorDetached } from "../lib/review/supervise.ts";
import { latestReviewFixPlan } from "../lib/review/findings.ts";
import { refreshTaskEnvFiles } from "../lib/env-files.ts";
import { prepareSandbox } from "../lib/sandbox/launch.ts";
import { toolGrantsFromConfig } from "../lib/sandbox/grants.ts";
import { writeWorkerEnv } from "../lib/workers/store.ts";
import { writeWorkspaceMap } from "../lib/workspace.ts";
import { conventionsDocument } from "../lib/conventions.ts";
import { stateRoot, projectKey } from "../lib/state.ts";
import { fail, info } from "../lib/ui.ts";

export interface StartOptions {
  slug: string;
  model?: string;
  thinking?: string;
  /** Opt into the implementation → review workflow. */
  review?: boolean;
  /** Explicitly disable sandboxing (default: on). */
  sandbox?: string; // "off" | undefined
  /** Terminal backend for a new session (auto | rex | tmux); default config. */
  backend?: string;
  /** Read-only context dirs, colon-separated. Replaces the task's list. */
  context?: string;
  /** Skip pi-conversation resume: launch a fresh chat. */
  fresh?: boolean;
  /** Seed the latest review's blocking findings as the first turn. */
  fromReview?: boolean;
  /** 1-based findings to keep (requires --from-review). */
  only?: string;
  /** 1-based findings to drop (requires --from-review). */
  ignore?: string;
}

/**
 * Interactive launcher script: pi TUI (unchanged experience) + the
 * lifecycle-recorder extension (headless bookkeeping → outcome evidence) +
 * the LSP navigation extension (`lsp_*` TypeScript tools) + optional
 * seatbelt sandbox + gateway proxy env.
 *
 * Unlike worker run.sh there is no commit.gpgsign override: interactive
 * commits use the user's global git config — with the 1Password signing
 * grant the signing agent socket is reachable, without it git fails loudly
 * (never silently unsigned).
 */
export async function cmdStart(opts: StartOptions): Promise<void> {
  const config = loadConfig();
  const model = opts.model ?? config.defaultModel;
  const thinking = opts.thinking ?? config.defaultThinking;

  // cwd repo first (preserves scoping when inside a repo), then a global
  // scan across every project — start works from any directory since tasks
  // carry their own repo roots. Ambiguity is surfaced, never guessed.
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { repoRoot, task } = resolution;
  if (!existsSync(task.worktree)) fail(`worktree missing: ${task.worktree} (fader clean to reset)`);

  if (!opts.fromReview && (opts.only !== undefined || opts.ignore !== undefined)) {
    fail("--only/--ignore require --from-review");
  }

  // Interactive --from-review: same latest-review validation and prompt
  // composition as `fader retry --from-review`, but the attempt cap is NOT
  // enforced — that cap bounds the headless retry loop only.
  let reviewPrompt: string | undefined;
  if (opts.fromReview) {
    const plan = latestReviewFixPlan(task, Number.POSITIVE_INFINITY, {
      allowActive: true,
      ...(opts.only !== undefined ? { only: opts.only } : {}),
      ...(opts.ignore !== undefined ? { ignore: opts.ignore } : {}),
    });
    if (!plan.ok) fail(plan.reason);
    reviewPrompt = plan.prompt;
    info(`Seeding the latest review findings for ${task.id} as the next turn (interactive; attempt cap not enforced).`);
  }

  if (!(await piInstalled())) fail("`pi` not found on PATH");
  if (!(await openRouterKeyPresent())) {
    info("Warning: OPENROUTER_API_KEY not found in login shell env; agent may fail to list models.");
    info("         Set it or run `pi auth` once, then retry.");
  }

  // Context dirs: explicit --context replaces the task's list; absent flag
  // keeps whatever the task already carries (fader edit manages it).
  let contextDirs = task.contextDirs ?? [];
  if (opts.context !== undefined) {
    contextDirs = parseContextList(opts.context);
    try {
      validateContextDirs(contextDirs);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    task.contextDirs = contextDirs;
    upsertTask(repoRoot, task);
  }

  // start.ts sits in src/commands → repo-root extensions/ is two levels up.
  const extPath = join(import.meta.dirname, "..", "..", "extensions", "lifecycle-recorder.ts");
  const lspExtPath = join(import.meta.dirname, "..", "..", "extensions", "lsp-tools.ts");
  // Refresh env files (.env* copies) before every launch.
  const envRefreshed = await refreshTaskEnvFiles(task, repoRoot);
  if (envRefreshed.length > 0) info(`  env files refreshed: ${envRefreshed.join(", ")}`);

  const repos = reposOf(task, repoRoot);
  const primaryRoot = repos[0]!.repoRoot;
  const sandboxOn = opts.sandbox !== "off";

  // Interactive sessions always get a worker run dir now: the lifecycle
  // recorder writes outcome evidence there (classification for free), and
  // the sandbox gateway artifacts live beside it.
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
    info(`  sandbox: seatbelt (gateway [::1]:${gatewayPort})`);
  } else {
    info("  sandbox: OFF (--sandbox=off)");
  }

  // Multi-repo: give the agent a workspace map (system-prompt appendix).
  // Without it, an interactive agent lands in the primary worktree with no
  // idea the other writable worktrees exist. Single-repo tasks skip the file
  // entirely.
  const workspaceMapPath = repos.length > 1 ? writeWorkspaceMap(runDir, repos) : undefined;
  // Commit/PR conventions — same document headless workers get, so message
  // style is consistent across modes and runs. Config prompts.* overrides.
  const conventionsPath = join(runDir, "conventions.md");
  writeFileSync(conventionsPath, conventionsDocument(config.prompts));
  const contextPath = writeContextDoc(runDir, contextDirs);

  // Resume the previous pi conversation by default (same mechanics as fader
  // restart): locate the session file, carry it into this run's private
  // agent dir when sandboxed. --fresh skips for a new chat.
  const prevRunDir = latestWorkerDir(task, "implementation");
  const resume = opts.fresh
    ? { ref: undefined, piSessionId: undefined, carried: false }
    : resolvePiSessionResume(prevRunDir, workerAgentDir);
  if (resume.carried) info("  pi session carried over — conversation resumes");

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
    piSessionRef: resume.ref,
    ...(reviewPrompt !== undefined ? { prompt: reviewPrompt } : {}),
  });
  const agentArgs = ["bash", launcher, lifecycleLog, model, thinking];

  if (opts.review) {
    task.workers = [
      ...(task.workers ?? []).filter((w) => (w.role ?? "implementation") === "implementation"),
      { dir: runDir, startedAt, role: "implementation", mode: "interactive" },
    ];
    task.workflow = { review: true, stage: "implementation", reviewStatus: "pending" };
  }

  // A stopped (or crash-recovered "starting") task whose session is
  // still alive gets its agent relaunched in that session.
  if (task.sessionId) {
    try {
      const agentPaneId = await relaunchInSession(task, repoRoot, agentArgs);
      // Record the run: the relaunch writes its events into this run dir,
      // so outcome classification needs the entry (and resume-on-next-start
      // reads the pi session id from it).
      if (!task.workers?.some((w) => w.dir === runDir)) {
        task.workers = [
          ...(task.workers ?? []),
          { dir: runDir, startedAt, role: "implementation", piSessionId: resume.piSessionId, mode: "interactive" },
        ];
      }
      upsertTask(repoRoot, task);
      info(`Relaunched agent in existing session ${task.sessionId} (pane ${agentPaneId}).`);
      if (opts.review || sandboxOn) spawnSupervisorDetached(task.id);
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("already running")) fail(`${msg} (fader attach ${opts.slug})`);
      info(`Session unusable (${msg}); creating a new one.`);
      task.sessionId = undefined;
      task.agentPaneId = undefined;
      task.shellPaneId = undefined;
    }
  }

  info(`Starting task ${task.id}`);
  info(`  worktree: ${task.worktree}`);
  info(`  model:    ${model} (thinking: ${thinking})`);

  // Backend choice: explicit flag > config > auto-detect. Persisted on the
  // task so every later command routes without re-detecting.
  const kind = await resolveBackendKind(
    opts.backend !== undefined ? parseBackendFlag(opts.backend) : configuredBackend(),
  ).catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
  const backend = backendOfKind(kind);

  // Persist "starting" before creating external resources so a crash during
  // launch leaves a recoverable record (fader doctor resets or relaunches).
  task.status = "starting";
  upsertTask(repoRoot, task);

  // Session opens one window, split: shell left, agent right.
  const session = await backend.newSession(`fader-${task.id}`, task.worktree, "Workspace");
  info(`  ${backend.kind} session: ${session.sessionId}`);

  // Persist session identity immediately; a crash before agent launch is
  // then recoverable instead of leaving an unexplained orphan session.
  task.backend = backend.kind;
  task.sessionId = session.sessionId;
  task.shellPaneId = session.shellPaneId;
  upsertTask(repoRoot, task);

  const agentPaneId = (task.shellPaneId
    ? await backend.split(session.sessionId, {
        cwd: task.worktree,
        anchorPaneId: task.shellPaneId,
        label: "Agent",
        keepOpen: true,
        args: agentArgs,
        ratio: 50,
      })
    : await backend.run(session.sessionId, {
        cwd: task.worktree,
        label: "Agent",
        keepOpen: true,
        args: agentArgs,
      }));
  if (!agentPaneId) fail("backend returned no pane id");

  // Multi-repo tasks: split the shell column below so every repo gets a
  // plain shell pane, equal heights, in the left half; Pi keeps the right
  // half (50%) where most of the work happens. Plain = unsandboxed — the
  // seatbelt wraps only the agent pane; these panes are for the human.
  // Adding shell j of k splits the current bottom shell with the ratio
  // that makes all k shells end up equal height. The agent split above
  // happens first: after the column splits, the primary shell is no longer
  // full-height and a right-split beside it would shrink Pi.
  if (repos.length > 1) {
    const userShell = process.env.SHELL ?? "/bin/bash";
    let anchor = task.shellPaneId;
    for (let j = 2; j <= repos.length; j++) {
      const r = repos[j - 1]!;
      if (!anchor) break;
      const ratio = Math.round(((repos.length - j + 1) / (repos.length - j + 2)) * 100);
      const block = await backend.split(session.sessionId, {
        cwd: r.worktree,
        anchorPaneId: anchor,
        label: `Shell: ${basename(r.repoRoot)}`,
        keepOpen: true,
        direction: "below",
        ratio,
        args: [userShell],
      }).catch(() => undefined);
      if (!block) break; // layout degraded; agent unaffected
      info(`  shell: ${basename(r.repoRoot)} → ${r.worktree}`);
      anchor = block;
    }
    await backend.focus(session.sessionId, agentPaneId).catch(() => {});
  }

  task.agentPaneId = agentPaneId;
  task.status = "running";
  if (!task.workers?.some((w) => (w.role ?? "implementation") === "implementation" && w.dir === runDir)) {
    task.workers = [
      ...(task.workers ?? []),
      { dir: runDir, startedAt, role: "implementation", piSessionId: resume.piSessionId, mode: "interactive" },
    ];
  }
  upsertTask(repoRoot, task);

  if (opts.review || sandboxOn) {
    // Detached supervisor: drives the review workflow after the user exits
    // pi (CAS-gated) and owns the sandbox gateway's lifetime.
    spawnSupervisorDetached(task.id);
    if (opts.review) {
      info("  review: enabled (launches automatically after you exit pi, if implementation completed)");
    }
  }

  info(`  agent pane:  ${agentPaneId}${backend.kind === "rex" ? " (focused — type to chat)" : ""}`);
  info(`Next: fader attach ${task.id}${backend.kind === "tmux" ? "  (opens it in this terminal)" : ""}`);
}
