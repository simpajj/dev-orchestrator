import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { join } from "node:path";
import { repoRootFrom, parseRepoPaths } from "../lib/git.ts";
import { loadConfig, resolveCloneDirs, resolveExecution } from "../lib/config.ts";
import { fetchIssue, slugFromIssue, substitutePlaceholders, type IssueRef } from "../lib/issue.ts";
import { resolveProfile } from "../lib/profile.ts";
import { openRouterKeyPresent, piInstalled } from "../lib/pi.ts";
import { backendOfKind, configuredBackend, parseBackendFlag, resolveBackendKind } from "../lib/backends/index.ts";
import { parseContextList, validateContextDirs, contextDocument } from "../lib/context.ts";
import { createMultiRepoTask, createTask, relaunchInSession } from "../lib/tasks.ts";
import { workspaceMap } from "../lib/workspace.ts";
import { conventionsDocument } from "../lib/conventions.ts";
import { latestWorkerRun, resolveTask, resolutionError, reposOf, upsertTask, type Task } from "../lib/state.ts";
import {
  latestWorkerDir,
  readWorkerOutcome,
  resolvePiSessionResume,
  workerDirPath,
  writeRunSh,
} from "../lib/workers/store.ts";
import { refreshTaskEnvFiles } from "../lib/env-files.ts";
import { spawnSupervisorDetached } from "../lib/review/supervise.ts";
import { prepareSandbox } from "../lib/sandbox/launch.ts";
import { toolGrantsFromConfig } from "../lib/sandbox/grants.ts";
import { fail, info } from "../lib/ui.ts";

export interface SpawnOptions {
  /** Task slug; optional when --issue is given (slug derives from the issue's branch name). */
  slug?: string;
  prompt?: string;
  promptFile?: string;
  base?: string;
  model?: string;
  thinking?: string;
  /** Skip the auto-appended commit instruction. */
  raw?: boolean;
  /** Path to related work-in-progress (e.g. a sibling repo's worktree)
   *  injected into the prompt as read-only context. */
  context?: string;
  /** Colon-separated repo paths for a multi-repo task (primary first). */
  repos?: string;
  /** Opt into the implementation → review workflow. */
  review?: boolean;
  /** Explicitly disable sandboxing (default: on). */
  sandbox?: string; // "off" | undefined
  /** Terminal backend for a NEW session (auto | rex | tmux); default config. */
  backend?: string;
  /** Start a FRESH pi conversation even when the previous run warrants resume. */
  fresh?: boolean;
  /** Named workflow profile from config (repos, prompt, closing, review, model). */
  profile?: string;
  /** Linear issue id/URL: derives the slug and substitutes prompt placeholders. */
  issue?: string;
  /** Model for escalated recoveries (overrides config execution.recovery). */
  fallbackModel?: string;
  /** Thinking level for escalated recoveries. */
  fallbackThinking?: string;
  /** Disable execution monitoring + recovery for this worker (default on). */
  monitor?: string; // "off" | undefined
}

const COMMIT_INSTRUCTION = `

---

When you have finished the task, commit your work:

git add -A && git commit — follow your commit-message conventions (they are
part of your instructions). Do not push.`;

const MULTI_COMMIT_INSTRUCTION = `

---

When you have finished the task, commit in EACH worktree listed above:

git add -A && git commit — follow your commit-message conventions (they are
part of your instructions). Do not push.`;

/**
 * Closing instruction for profiles with closing: "pr" — commit, publish,
 * open DRAFT pull requests. Draft on purpose: opening a PR publishes it to
 * the team; turning it ready-for-review is a human decision. The body must
 * carry the full ## Risk assessment (it is part of the conventions the
 * worker already has).
 */
function prCloseInstruction(isMulti: boolean): string {
  return `

---

When you have finished the task and committed your work, publish it:

git push -u origin HEAD

then create a DRAFT pull request ${
    isMulti ? "in EACH worktree listed above" : "in the current worktree"
  }:

gh pr create --draft — a short imperative title; the body follows your
pull-request conventions (## Why / ## What / ## Testing / ## Risk /
## Notes — they are part of your instructions). Leave the PR as a draft:
marking it ready for review is a human decision.`;
}

function readPromptFile(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch (err) {
    fail(`cannot read prompt file: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Fire-and-forget headless worker: worktree + Rex session + pi in JSON mode.
 * The prompt runs to completion on its own; review with dev logs / dev diff.
 */
export async function cmdSpawn(opts: SpawnOptions): Promise<void> {
  const config = loadConfig();
  const profile = opts.profile
    ? (() => {
        try {
          return resolveProfile(config, opts.profile!);
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err));
        }
      })()
    : undefined;
  const model = opts.model ?? profile?.model ?? config.defaultModel;
  const thinking = opts.thinking ?? profile?.thinking ?? config.defaultThinking;

  // Prompt resolution: explicit CLI --prompt/--prompt-file, else the
  // profile's template (promptFile wins over inline), else nothing.
  let prompt: string | undefined = opts.prompt;
  if (opts.promptFile) {
    prompt = readPromptFile(opts.promptFile);
  } else if (!prompt && profile?.promptFile) {
    prompt = readPromptFile(profile.promptFile);
  } else if (!prompt && profile?.prompt !== undefined) {
    prompt = profile.prompt;
  }

  // --issue: resolve the Linear issue orchestrator-side (the worker gets it
  // via its own linear grant, but the SLUG must exist before the task does:
  // it is derived from Linear's branch name — what the workflow copies today).
  let slug = opts.slug;
  let issueRef: IssueRef | undefined;
  if (opts.issue) {
    issueRef = await fetchIssue(opts.issue).catch((err: unknown) =>
      fail(err instanceof Error ? err.message : String(err)),
    );
    if (!slug) slug = slugFromIssue(issueRef);
  }
  if (!slug) {
    fail("provide a task slug, or --issue <linear-id> to derive one");
  }
  if (issueRef) {
    try {
      prompt = substitutePlaceholders(prompt ?? "", {
        issue: issueRef.identifier,
        title: issueRef.title,
        slug,
        linearBranch: issueRef.branchName ?? slugFromIssue(issueRef),
      });
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }
  if (!prompt) {
    fail(
      `provide --prompt "..." or --prompt-file <path>` +
        (profile && !profile.promptFile && profile.prompt === undefined
          ? ` — profile "${profile.name}" sets no prompt`
          : ` or use --profile <name>`),
    );
  }

  const cwdRepoRoot = await repoRootFrom(process.cwd());

  if (!(await piInstalled())) fail("`pi` not found on PATH");
  if (!(await openRouterKeyPresent())) {
    info("Warning: OPENROUTER_API_KEY not found in login shell env; worker will fail to authenticate.");
  }

  // Reuse an existing task (cwd repo first, then a global scan — spawn works
  // from anywhere for existing tasks), or create one. Creation needs repos:
  // an explicit --repos flag or the profile's repos list (multi-repo tasks,
  // any count — a single-repo profile therefore works from anywhere too),
  // otherwise the cwd repo.
  const repoList = opts.repos
    ? parseRepoPaths(opts.repos)
    : profile?.repos && profile.repos.length > 0
      ? profile.repos
      : undefined;
  const resolution = resolveTask(slug, cwdRepoRoot);
  let task: Task | undefined;
  let repoRoot: string;
  if (resolution.kind === "ambiguous") fail(resolutionError(slug, resolution)!);
  if (resolution.kind === "found") {
    task = resolution.task;
    repoRoot = resolution.repoRoot;
    if (!existsSync(task.worktree)) fail(`worktree missing: ${task.worktree} (dev clean ${slug} first)`);
    info(`Reusing task ${task.id} (worktree ${task.worktree})`);
    if (issueRef && task.issue !== issueRef.identifier) {
      task.issue = issueRef.identifier;
      upsertTask(repoRoot, task);
    }
  } else {
    if (!cwdRepoRoot && !repoList) {
      fail(
        "not inside a git repository — creating a task needs a repo " +
          "(run from your project, or set repos via --repos or the profile)",
      );
    }
    repoRoot = cwdRepoRoot ?? "";
    if (repoList) {
      if (opts.repos && repoList.length < 2) {
        fail("--repos expects two or more colon-separated repo paths (single-repo: run from the repo, or set repos in the profile)");
      }
      try {
        task = await createMultiRepoTask(repoList, slug, opts.base, resolveCloneDirs(config, profile));
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
      info(`Created multi-repo task ${task.id}:`);
      for (const r of task.repos ?? []) info(`  ${basename(r.repoRoot)}: ${r.worktree} (${r.branch})`);
    } else {
      try {
        task = await createTask(repoRoot, slug, opts.base, resolveCloneDirs(config, profile));
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
      info(`Created task ${task.id} (branch ${task.branch} from ${task.base})`);
    }
    if (issueRef) task.issue = issueRef.identifier;
  }

  // Context dirs: colon-separated (single path still works). Explicit
  // --context REPLACES the task's list; absent → the task's existing dirs.
  // Injected into this run's prompt AND persisted so later interactive
  // starts/restarts carry it forward.
  let contextDirs: string[];
  if (opts.context !== undefined) {
    contextDirs = parseContextList(opts.context);
    try {
      validateContextDirs(contextDirs);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  } else {
    contextDirs = task.contextDirs ?? [];
  }
  if (JSON.stringify(task.contextDirs ?? []) !== JSON.stringify(contextDirs)) {
    task.contextDirs = contextDirs;
    upsertTask(reposOf(task, repoRoot)[0]!.repoRoot, task);
  }
  const contextNote = contextDocument(contextDirs);

  // Refresh env files (.env* copies) before every launch — picks up edits
  // made to the main repo's env files after the task was created.
  const envRefreshed = await refreshTaskEnvFiles(task, repoRoot);
  if (envRefreshed.length > 0) info(`  env files refreshed: ${envRefreshed.join(", ")}`);

  const taskRepos = reposOf(task, repoRoot);
  const isMulti = taskRepos.length > 1;
  const review = opts.review === true || (profile?.review ?? false);
  // Closing instruction: profiles may swap the built-in commit-and-stop for
  // commit-push-draft-PR (closing: "pr") or omit it entirely (closing:
  // "none"). --raw still skips conventions AND the closing instruction.
  const closing = profile?.closing ?? "commit";
  const closeText =
    closing === "pr"
      ? prCloseInstruction(isMulti)
      : closing === "commit"
        ? isMulti
          ? MULTI_COMMIT_INSTRUCTION
          : COMMIT_INSTRUCTION
        : "";
  const fullPrompt =
    prompt +
    (isMulti ? workspaceMap(taskRepos) : "") +
    (opts.raw === true ? "" : `\n\n---\n\n${conventionsDocument(config.prompts)}` + closeText) +
    contextNote;

  // Worker run artifacts live OUTSIDE the worktree (survive dev clean) under
  // the primary repo's state key. The pane gets the live stream via tee; the
  // raw JSONL is preserved on disk; pi's own exit code is captured by the
  // wrapper so the pipeline cannot mask it.
  const primaryRoot = taskRepos[0]!.repoRoot;
  const startedAt = new Date().toISOString();
  const workerDir = workerDirPath(primaryRoot, task.id, startedAt);
  mkdirSync(workerDir, { recursive: true });
  const eventsPath = join(workerDir, "events.jsonl");
  const exitCodePath = join(workerDir, "exit-code");

  // Execution monitoring: the worker extension observes the run in-process
  // (loops, language drift, repo-convention bypasses, supervised command
  // execution) and the detached supervisor tails the same evidence. Both
  // run the same engine; thresholds come from config.
  const exec = resolveExecution(config.execution);
  const monitorOn = opts.monitor !== "off" && exec.monitoring.enabled;
  const monitorEnv: Record<string, string> = monitorOn
    ? {
        DEV_MONITOR_EXTENSION: join(import.meta.dirname, "..", "..", "extensions", "worker-monitor.ts"),
        DEV_MONITOR_LOG: join(workerDir, "monitor.jsonl"),
        DEV_RUN_DIR: workerDir,
        DEV_TASK_ID: task.id,
        DEV_MONITOR_CONFIG: JSON.stringify({
          thresholds: exec.monitoring.thresholds,
          language: exec.language,
          process: {
            commandTimeoutMs: exec.process.commandTimeoutSeconds !== null ? exec.process.commandTimeoutSeconds * 1_000 : null,
            terminationGraceMs: exec.process.terminationGraceSeconds * 1_000,
            cleanupTimeoutMs: exec.process.cleanupTimeoutSeconds * 1_000,
          },
          conventions: true,
        }),
      }
    : {};
  if (!monitorOn) info("  monitoring: OFF");

  // Sandbox (default ON; --sandbox=off disables): OS-enforced filesystem +
  // network policy around the whole worker process tree.
  const sandboxOn = opts.sandbox !== "off";
  let runShPath: string;
  let sandboxAgentDir: string | undefined;
  if (sandboxOn) {
    const sb = await prepareSandbox({
      taskId: task.id,
      worktrees: taskRepos.map((r) => r.worktree),
      contextDirs,
      runDir: workerDir,
      toolGrants: toolGrantsFromConfig(config),
    }).catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
    runShPath = writeRunSh(
      workerDir,
      sb.gatewayPort,
      sb.prefix,
      sb.agentDir,
      sb.grants
        ? {
            // sb.env is the same launcherEnv object (sb.grants.env aliases
            // it); use the top-level field so the env applies even when a
            // task has no grants (telemetry/version-check disable).
            env: { ...sb.env, ...monitorEnv },
            signCommits: sb.grants.signCommits,
            gitConfig: sb.grants.gitConfig,
          }
        : { env: monitorEnv },
    );
    sandboxAgentDir = sb.agentDir;
    for (const note of sb.grants?.notes ?? []) info(`  sandbox grant: ${note}`);
    info(`  sandbox: seatbelt (gateway [::1]:${sb.gatewayPort})`);
  } else {
    runShPath = writeRunSh(workerDir, undefined, undefined, undefined, { env: monitorEnv });
    info("  sandbox: OFF (--sandbox=off)");
  }
  // Resume the previous pi conversation when recovering from a run that did
  // NOT complete (crash recovery, dev retry): the agent keeps its memory of
  // partial work — the worktree state matches it. A COMPLETED previous run
  // means this prompt is a new assignment: fresh conversation. --fresh
  // (dev retry) always skips resume.
  const prevImplRun = latestWorkerRun(task, "implementation");
  const prevOutcome = prevImplRun
    ? readWorkerOutcome(latestWorkerDir(task, "implementation"))?.status ?? prevImplRun.outcome ?? null
    : null;
  const resumeRef =
    opts.fresh === true || prevOutcome === null || prevOutcome === "completed"
      ? undefined
      : resolvePiSessionResume(latestWorkerDir(task, "implementation"), sandboxOn ? sandboxAgentDir : undefined).ref;

  const workerArgs = [
    "bash", runShPath,
    task.worktree, eventsPath, exitCodePath,
    model, thinking,
    fullPrompt,
    ...(resumeRef ? [resumeRef] : []),
  ];

  // Crash recovery: a task whose session survived a launch crash gets
  // its worker relaunched in that session (new run artifacts, same session).
  // The run entry is recorded HERE too: without it, outcome classification
  // would read the PREVIOUS run's events.jsonl and misattribute results
  // (verified gap — the old relaunch path returned before persisting).
  if (task.sessionId) {
    try {
      const relaunched = await relaunchInSession(task, primaryRoot, workerArgs, "Worker");
      task.workers = [
        ...(task.workers ?? []),
        { dir: workerDir, startedAt, role: "implementation", prompt: prompt || undefined, model, thinking },
      ];
      applyExecutionOverrides(task, opts, review);
      if (review && !task.workflow) {
        task.workflow = { review: true, stage: "implementation", reviewStatus: "pending" };
      }
      upsertTask(primaryRoot, task);
      info(`Relaunched worker in existing session ${task.sessionId} (pane ${relaunched}).`);
      if (resumeRef) info("  resuming the previous pi conversation");
      info(`  events file: ${eventsPath}`);
      // The supervisor now owns outcome recording AND execution monitoring
      // for every headless worker (not only sandboxed/reviewed ones).
      spawnSupervisorDetached(task.id);
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("already running")) fail(`${msg} (dev status ${opts.slug})`);
      info(`Session unusable (${msg}); starting fresh.`);
      task.sessionId = undefined;
      task.agentPaneId = undefined;
      task.shellPaneId = undefined;
    }
  }

  // Backend choice happens HERE, at session creation, and is persisted on
  // the task — every later command routes by this field.
  const kind = await resolveBackendKind(
    opts.backend !== undefined
      ? parseBackendFlag(opts.backend)
      : configuredBackend(),
  ).catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
  const backend = backendOfKind(kind);

  // Persist "starting" BEFORE creating external resources so a crash during
  // launch leaves a recoverable record (dev doctor resets to "new").
  task.status = "starting";
  upsertTask(primaryRoot, task);

  // Shell tab first so the session survives worker exit; the Worker pane
  // runs the wrapper: pi JSON mode, stream teed to the pane + events file.
  const session = await backend.newSession(`dev-${task.id}`, task.worktree, "Workspace");

  // Persist session identity immediately; a crash before worker launch is
  // then recoverable instead of leaving an unexplained orphan session.
  task.backend = backend.kind;
  task.sessionId = session.sessionId;
  task.shellPaneId = session.shellPaneId;
  upsertTask(primaryRoot, task);

  // Split view: worker runs beside the shell in the SAME window.
  const workerPaneId = session.shellPaneId
    ? await backend.split(session.sessionId, {
        cwd: task.worktree,
        anchorPaneId: session.shellPaneId,
        label: "Worker",
        keepOpen: true,
        args: workerArgs,
        ratio: 50,
      })
    : await backend.run(session.sessionId, { cwd: task.worktree, label: "Worker", keepOpen: true, args: workerArgs });
  if (!workerPaneId) fail("backend returned no pane id");

  task.agentPaneId = workerPaneId;
  task.status = "running";
  task.workers = [
    ...(task.workers ?? []),
    { dir: workerDir, startedAt, role: "implementation", prompt: prompt || undefined, model, thinking },
  ];
  applyExecutionOverrides(task, opts, review);
  if (review) {
    task.workflow = { review: true, stage: "implementation", reviewStatus: "pending" };
  }
  upsertTask(primaryRoot, task);

  // Detached supervisor: survives terminal closure. Owns outcome recording
  // for every headless worker, plus execution monitoring (loop/language
  // recovery, command backstops, limits) and the review launch when
  // --review is on (idempotent, CAS-gated).
  spawnSupervisorDetached(task.id);

  if (review) {
    info("  review: enabled (launches automatically when implementation completes)");
  }
  if (monitorOn) {
    info(`  monitoring: on (recovery max ${exec.recovery.maxAttempts}, fallback ${exec.recovery.fallbackModel ?? "none"})`);
  }

  info(`Worker launched (model ${model}, thinking ${thinking})`);
  info(`  ${backend.kind} session: ${session.sessionId}`);
  info(`  worker pane: ${workerPaneId}`);
  info(`  events file: ${eventsPath}`);
  info(`Next: dev wait ${task.id}  ·  dev logs ${task.id}  ·  dev diff ${task.id}`);
}

/**
 * Persist task-level execution overrides from spawn flags (fallback model
 * for escalated recoveries, monitoring opt-out). Idempotent: flags only
 * overwrite when explicitly provided; --monitor=off always wins.
 */
function applyExecutionOverrides(task: Task, opts: SpawnOptions, review: boolean): void {
  const wantsExecutionState =
    opts.fallbackModel !== undefined ||
    opts.fallbackThinking !== undefined ||
    opts.monitor === "off" ||
    review;
  if (!wantsExecutionState) return;
  task.execution = {
    ...task.execution,
    ...(opts.fallbackModel !== undefined ? { fallbackModel: opts.fallbackModel } : {}),
    ...(opts.fallbackThinking !== undefined ? { fallbackThinking: opts.fallbackThinking } : {}),
    ...(opts.monitor === "off" ? { monitoring: false as const } : {}),
  };
}
