import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { join } from "node:path";
import {
  branchExists,
  defaultMergeTarget,
  hasCommits,
  headBranch,
  parseRepoPaths,
  refExists,
  repoRootFrom,
  resolveFreshBaseRef,
  siblingWorktreePath,
  worktreeBranchAt,
  worktreePathExists,
} from "../lib/git.ts";
import { loadConfig, resolveCloneDirs, resolveExecution, type Config } from "../lib/config.ts";
import { fetchIssue, slugFromIssue, substituteTemplate, type IssueRef } from "../lib/issue.ts";
import {
  parseParamArgs,
  resolveProfile,
  resolveProfileParams,
  RESERVED_PARAM_NAMES,
  type ResolvedProfile,
} from "../lib/profile.ts";
import { openRouterKeyPresent, piInstalled } from "../lib/pi.ts";
import { backendOfKind, configuredBackend, parseBackendFlag, resolveBackendKind } from "../lib/backends/index.ts";
import { parseContextList, validateContextDirs, contextDocument } from "../lib/context.ts";
import { baseForRepo, createMultiRepoTask, createTask, parseBaseEntries, relaunchInSession, validateSlug, type BaseEntries } from "../lib/tasks.ts";
import { workspaceMap } from "../lib/workspace.ts";
import { conventionsDocument, reportConventionsDocument } from "../lib/conventions.ts";
import { PLANNING_INSTRUCTION } from "../lib/plan.ts";
import { REPORT_INSTRUCTION } from "../lib/report.ts";
import { planPath, reportPath } from "../lib/state.ts";
import { latestWorkerRun, resolveTask, resolutionError, reposOf, upsertTask, type Task, type TaskRepo, type TaskResolution } from "../lib/state.ts";
import {
  latestWorkerDir,
  readWorkerOutcome,
  resolvePiSessionResume,
  workerDirPath,
  writeRunSh,
} from "../lib/workers/store.ts";
import { refreshTaskEnvFiles } from "../lib/env-files.ts";
import {
  ensureTrustedRunDir,
  trustedEventsPath,
  trustedExitCodePath,
  trustedSandboxPrefix,
} from "../lib/trusted.ts";
import { spawnSupervisorDetached } from "../lib/review/supervise.ts";
import { prepareSandbox } from "../lib/sandbox/launch.ts";
import { toolGrantsFromConfig } from "../lib/sandbox/grants.ts";
import { mergeAllowedHosts, resolveProfileAllowedHosts } from "../lib/sandbox/allowed-hosts.ts";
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
  /** Terminal backend for a new session (auto | rex | tmux); default config. */
  backend?: string;
  /** Start a fresh pi conversation even when the previous run warrants resume. */
  fresh?: boolean;
  /**
   * Force resume of the previous pi conversation even when its run was
   * classified completed (fader sync-pr follows up on a finished run).
   * --fresh still wins.
   */
  resume?: boolean;
  /**
   * Internal closing-instruction override (fader sync-pr supplies its own
   * commit-and-push instruction). Profiles and the built-in default apply
   * when omitted.
   */
  closing?: "commit" | "pr" | "none";
  /** Named workflow profile from config (repos, prompt, closing, review, model). */
  profile?: string;
  /**
   * Profile parameters: repeatable --param key=value strings from the CLI,
   * or an already-resolved map from fader retry/fader approve.
   */
  params?: string[] | Record<string, string>;
  /** Linear issue id/URL: derives the slug and substitutes prompt placeholders. */
  issue?: string;
  /**
   * Plan-first execution. true: plan-only run (read-only worktree; the final
   * response is saved as the plan and the task stops at awaiting_approval).
   * false: explicitly not a plan run (fader approve — a profile's plan: true
   * must not re-enter plan mode). undefined: fall back to the profile.
   */
  plan?: boolean;
  /** Read-only investigation/audit run (profile readOnly or --read-only). */
  readOnly?: boolean;
  /** Run fader challenge automatically when implementation completes. */
  adversarial?: boolean;
  /** Model for escalated recoveries (overrides config execution.recovery). */
  fallbackModel?: string;
  /** Thinking level for escalated recoveries. */
  fallbackThinking?: string;
  /** Disable execution monitoring + recovery for this worker (default on). */
  monitor?: string; // "off" | undefined
  /** Resolve and print the configuration and composed prompt; create nothing. */
  dryRun?: boolean;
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
 * open draft pull requests. Drafts are intentional: opening a PR publishes
 * it to the team; turning it ready-for-review is a human decision. The body
 * must carry the full ## Risk assessment (it is part of the conventions the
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
 * The exact prompt the worker receives: the resolved task prompt, plus (for
 * multi-repo tasks) the workspace map, the conventions document and the
 * profile's closing instruction (unless --raw), plus the read-only context
 * note. Shared by the real launch and `--dry-run` so the preview can never
 * drift from what runs.
 */
function composeWorkerPrompt(opts: {
  prompt: string;
  taskRepos: TaskRepo[];
  raw: boolean;
  config: Config;
  closing: "commit" | "pr" | "none";
  contextDirs: string[];
  /** Plan-only run: the closing slot carries the planning instruction —
   *  never suppressed, not even by --raw (without it there is no plan). */
  planOnly?: boolean;
  /** Read-only report run: the closing slot carries the report instruction,
   *  never suppressed by --raw (without it there is no report contract). */
  readOnly?: boolean;
}): string {
  const isMulti = opts.taskRepos.length > 1;
  const closeText = opts.planOnly
    ? PLANNING_INSTRUCTION
    : opts.readOnly
      ? REPORT_INSTRUCTION
      : opts.closing === "pr"
      ? prCloseInstruction(isMulti)
      : opts.closing === "commit"
        ? isMulti
          ? MULTI_COMMIT_INSTRUCTION
          : COMMIT_INSTRUCTION
        : "";
  const conventionsBlock = opts.raw
    ? ""
    : `\n\n---\n\n${
        opts.readOnly
          ? reportConventionsDocument(opts.config.prompts)
          : conventionsDocument(opts.config.prompts)
      }`;
  const closeBlock =
    opts.planOnly || opts.readOnly || !opts.raw
      ? closeText
        ? `\n\n---\n\n${closeText}`
        : ""
      : "";
  return (
    opts.prompt +
    (isMulti ? workspaceMap(opts.taskRepos) : "") +
    conventionsBlock +
    closeBlock +
    contextDocument(opts.contextDirs)
  );
}

/**
 * Fire-and-forget headless worker: worktree + Rex session + pi in JSON mode.
 * The prompt runs to completion on its own; review with fader logs / fader diff.
 */
export async function cmdSpawn(opts: SpawnOptions): Promise<void> {
  const config = loadConfig();
  const dryRun = opts.dryRun === true;
  const profile = opts.profile
    ? (() => {
        try {
          return resolveProfile(config, opts.profile!);
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err));
        }
      })()
    : undefined;
  // Custom profile params: parse --param key=value, validate against the
  // profile declaration, and apply defaults before any task/prompt work.
  let resolvedParams: Record<string, string>;
  try {
    const suppliedParams = Array.isArray(opts.params)
      ? parseParamArgs(opts.params)
      : (opts.params ?? {});
    resolvedParams = resolveProfileParams(profile, suppliedParams);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  const model = opts.model ?? profile?.model ?? config.defaultModel;
  const thinking = opts.thinking ?? profile?.thinking ?? config.defaultThinking;
  // Execution modes come from the profile unless an explicit CLI option wins.
  // Validate the combination before creating or mutating any task.
  const planMode = opts.plan === true || (opts.plan === undefined && (profile?.plan ?? false));
  const readOnly = opts.readOnly === true || (opts.readOnly === undefined && (profile?.readOnly ?? false));
  const adversarial =
    opts.adversarial === true || (opts.adversarial === undefined && (profile?.adversarial ?? false));
  if (planMode && readOnly) {
    fail("--plan and --read-only are mutually exclusive — a plan run is already read-only");
  }
  if (adversarial && (planMode || readOnly)) {
    fail("--adversarial needs an implementation run; it cannot be combined with --plan or --read-only");
  }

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
  const templateValues: Record<string, string> = { ...resolvedParams };
  if (issueRef) {
    Object.assign(templateValues, {
      issue: issueRef.identifier,
      title: issueRef.title,
      slug,
      linearBranch: issueRef.branchName ?? slugFromIssue(issueRef),
    });
  }
  if (prompt !== undefined) {
    try {
      prompt = substituteTemplate(prompt, templateValues, [
        ...RESERVED_PARAM_NAMES,
        ...Object.keys(profile?.params ?? {}),
      ]);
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

  // Per-profile egress allowlist: interpolate with the same resolved values,
  // validate strictly, and keep it separate from the global list (the
  // gateway unions global + task entries for this task only).
  let profileAllowedHosts: string[];
  try {
    profileAllowedHosts = resolveProfileAllowedHosts(
      profile?.name,
      profile?.sandbox?.allowedHosts,
      templateValues,
    );
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  const mergedAllowedHosts = mergeAllowedHosts(config.sandbox?.allowedHosts, profileAllowedHosts);

  const cwdRepoRoot = await repoRootFrom(process.cwd());

  // Launch-only preconditions: a dry run launches nothing, so a missing pi
  // binary or API key must not block inspection.
  if (!dryRun) {
    if (!(await piInstalled())) fail("`pi` not found on PATH");
    if (!(await openRouterKeyPresent())) {
      info("Warning: OPENROUTER_API_KEY not found in login shell env; worker will fail to authenticate.");
    }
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
  // Dry run: everything above (and everything the report resolves) is
  // read-only — resolution never reaches task creation, env refresh, or any
  // backend/session code below.
  if (dryRun) {
    await spawnDryRunReport({
      slug,
      opts,
      config,
      profile,
      model,
      thinking,
      prompt,
      issueRef,
      resolution,
      repoList,
      cwdRepoRoot,
      params: resolvedParams,
      mergedAllowedHosts,
      profileAllowedHosts,
    });
    return;
  }
  if (resolution.kind === "found") {
    task = resolution.task;
    repoRoot = resolution.repoRoot;
    if (!existsSync(task.worktree)) fail(`worktree missing: ${task.worktree} (fader clean ${slug} first)`);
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
  // --context replaces the task's list; absent → the task's existing dirs.
  // Injected into this run's prompt and persisted so later interactive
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

  // Refresh env files (.env* copies) before every launch — picks up edits
  // made to the main repo's env files after the task was created.
  const envRefreshed = await refreshTaskEnvFiles(task, repoRoot);
  if (envRefreshed.length > 0) info(`  env files refreshed: ${envRefreshed.join(", ")}`);

  const taskRepos = reposOf(task, repoRoot);
  // Persist the profile name, resolved params and profile allowlist for
  // telemetry, replay, fader retry and the task-scoped gateway (the plan
  // record already carries the name for plan-first runs; this covers
  // ordinary spawns too).
  if (
    opts.profile &&
    applyProfileToTask(task, opts.profile, resolvedParams, profileAllowedHosts)
  ) {
    upsertTask(taskRepos[0]!.repoRoot, task);
  }
  // --adversarial (or a profile's adversarial: true) is persisted so the
  // detached supervisor runs fader challenge after implementation completes.
  // An explicit absence leaves an existing setting intact (fader retry
  // --from-challenge must not silently disable the next challenge).
  if (adversarial && task.adversarial !== true) {
    task.adversarial = true;
    upsertTask(taskRepos[0]!.repoRoot, task);
  } else if (opts.adversarial === false && task.adversarial) {
    delete task.adversarial;
    upsertTask(taskRepos[0]!.repoRoot, task);
  }
  const review = opts.review === true || (profile?.review ?? false);
  // Plan-first execution: --plan wins over the profile; an explicit --plan
  // absence (plan: false, from fader approve) defeats a profile's plan: true.
  // Closing instruction: profiles may swap the built-in commit-and-stop for
  // commit-push-draft-PR (closing: "pr") or omit it entirely (closing:
  // "none"). --raw still skips conventions and the closing instruction.
  // Plan-only and read-only runs carry their own instruction instead (never
  // suppressed). Read-only always implies closing: "none".
  const closing = readOnly ? "none" : opts.closing ?? profile?.closing ?? "commit";
  const fullPrompt = composeWorkerPrompt({ prompt, taskRepos, raw: opts.raw === true, config, closing, contextDirs, planOnly: planMode, readOnly });

  // Worker run artifacts live outside the worktree (survive fader clean) under
  // the primary repo's state key. The pane gets the live stream via tee; the
  // raw JSONL is preserved on disk; pi's own exit code is captured by the
  // wrapper so the pipeline cannot mask it.
  const primaryRoot = taskRepos[0]!.repoRoot;
  const startedAt = new Date().toISOString();
  const workerDir = workerDirPath(primaryRoot, task.id, startedAt);
  mkdirSync(workerDir, { recursive: true });
  const trustedDir = ensureTrustedRunDir(workerDir);
  const eventsPath = trustedEventsPath(workerDir);
  const exitCodePath = trustedExitCodePath(workerDir);

  // Plan-first: record the plan intent before the launch so a crash still
  // leaves a reviewable plan (the supervisor finalizes it on completion).
  // Re-planning an already-approved task resets the approval gate.
  const planFile = planPath(primaryRoot, task.id);
  const reportFile = reportPath(primaryRoot, task.id);
  if (planMode && task.plan?.file !== planFile) {
    task.plan = {
      file: planFile,
      ...(opts.profile !== undefined ? { profile: opts.profile } : {}),
      ...(review ? { review: true } : {}),
    };
    upsertTask(primaryRoot, task);
  }

  // The worker extension always loads: ask_human (model-initiated human
  // escalation) is not monitoring. When monitoring is ON it additionally
  // observes the run in-process (loops, language drift, repo-convention
  // bypasses, supervised command execution) and the detached supervisor
  // tails the same evidence. Both run the same engine; thresholds come
  // from config.
  const exec = resolveExecution(config.execution);
  const monitorOn = opts.monitor !== "off" && exec.monitoring.enabled;
  const subagentConfig = {
    model: exec.subagent.model ?? model,
    maxDurationSeconds: exec.subagent.maxDurationSeconds,
    maxCallsPerRun: exec.subagent.maxCallsPerRun,
  };
  const workerEnv: Record<string, string> = {
    FADER_MONITOR_EXTENSION: join(import.meta.dirname, "..", "..", "extensions", "worker-monitor.ts"),
    FADER_RUN_DIR: workerDir,
    FADER_TASK_ID: task.id,
    FADER_MODEL: model,
    FADER_SUBAGENT_CONFIG: JSON.stringify(subagentConfig),
  };
  if (monitorOn) {
    Object.assign(workerEnv, {
      FADER_MONITOR_LOG: join(workerDir, "monitor.jsonl"),
      FADER_MONITOR_CONFIG: JSON.stringify({
        thresholds: exec.monitoring.thresholds,
        language: exec.language,
        process: {
          commandTimeoutMs: exec.process.commandTimeoutSeconds !== null ? exec.process.commandTimeoutSeconds * 1_000 : null,
          terminationGraceMs: exec.process.terminationGraceSeconds * 1_000,
          cleanupTimeoutMs: exec.process.cleanupTimeoutSeconds * 1_000,
        },
        conventions: true,
      }),
    });
  }
  if (!monitorOn) info("  monitoring: OFF");

  // Sandbox (default ON; --sandbox=off disables): OS-enforced filesystem +
  // network policy around the whole worker process tree. Plan-only and
  // read-only runs get read-only worktrees: no worktree is writable, the
  // run dir is; Seatbelt gets an explicit file-write deny for each.
  const sandboxOn = opts.sandbox !== "off";
  const lockWorktrees = planMode || readOnly;
  let runShPath: string;
  let sandboxAgentDir: string | undefined;
  if (sandboxOn) {
    const sb = await prepareSandbox({
      taskId: task.id,
      worktrees: lockWorktrees ? [] : taskRepos.map((r) => r.worktree),
      readOnlyPaths: lockWorktrees ? taskRepos.map((r) => r.worktree) : undefined,
      contextDirs,
      runDir: workerDir,
      toolGrants: toolGrantsFromConfig(config),
    }).catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
    workerEnv.FADER_SUBAGENT_CONFIG = JSON.stringify({
      ...subagentConfig,
      gatewayPort: sb.gatewayPort,
      sandboxed: true,
    });
    runShPath = writeRunSh(
      trustedDir,
      sb.gatewayPort,
      trustedSandboxPrefix(sb.prefix, workerDir),
      sb.agentDir,
      sb.grants
        ? {
            // sb.env is the same launcherEnv object (sb.grants.env aliases
            // it); use the top-level field so the env applies even when a
            // task has no grants (telemetry/version-check disable).
            env: { ...sb.env, ...workerEnv },
            signCommits: sb.grants.signCommits,
            gitConfig: sb.grants.gitConfig,
          }
        : { env: workerEnv },
    );
    sandboxAgentDir = sb.agentDir;
    for (const note of sb.grants?.notes ?? []) info(`  sandbox grant: ${note}`);
    info(`  sandbox: seatbelt (gateway [::1]:${sb.gatewayPort})`);
  } else {
    workerEnv.FADER_SUBAGENT_CONFIG = JSON.stringify({ ...subagentConfig, sandboxed: false });
    runShPath = writeRunSh(trustedDir, undefined, undefined, undefined, { env: workerEnv });
    info("  sandbox: OFF (--sandbox=off)");
  }
  // Resume the previous pi conversation when recovering from a run that did
  // not complete (crash recovery, fader retry): the agent keeps its memory of
  // partial work — the worktree state matches it. A completed previous run
  // means this prompt is a new assignment: fresh conversation. --fresh
  // (fader retry) always skips resume.
  const prevImplRun = latestWorkerRun(task, "implementation");
  const prevOutcome = prevImplRun
    ? readWorkerOutcome(latestWorkerDir(task, "implementation"))?.status ?? prevImplRun.outcome ?? null
    : null;
  const shouldResume =
    opts.fresh !== true &&
    (opts.resume === true || (prevOutcome !== null && prevOutcome !== "completed"));
  const resumeRef = shouldResume
    ? resolvePiSessionResume(latestWorkerDir(task, "implementation"), sandboxOn ? sandboxAgentDir : undefined).ref
    : undefined;

  const workerArgs = [
    "bash", runShPath,
    task.worktree, eventsPath, exitCodePath,
    model, thinking,
    fullPrompt,
    ...(resumeRef ? [resumeRef] : []),
  ];

  // Crash recovery: a task whose session survived a launch crash gets
  // its worker relaunched in that session (new run artifacts, same session).
  // The run entry is recorded here too: without it, outcome classification
  // would read the previous run's events.jsonl and misattribute results
  // (the old relaunch path returned before persisting).
  if (task.sessionId) {
    try {
      const relaunched = await relaunchInSession(task, primaryRoot, workerArgs, "Worker");
      task.workers = [
        ...(task.workers ?? []),
        {
          dir: workerDir,
          startedAt,
          role: "implementation",
          prompt: prompt || undefined,
          model,
          thinking,
          ...(planMode ? { planOf: planFile } : {}),
          ...(readOnly ? { reportOf: reportFile } : {}),
        },
      ];
      applyExecutionOverrides(task, opts, review);
      if (review && !planMode && !task.workflow) {
        task.workflow = { review: true, stage: "implementation", reviewStatus: "pending" };
      }
      upsertTask(primaryRoot, task);
      info(`Relaunched worker in existing session ${task.sessionId} (pane ${relaunched}).`);
      if (resumeRef) info("  resuming the previous pi conversation");
      info(`  events file: ${eventsPath}`);
      if (planMode) {
        info(`  plan-only run: the worktree is read-only${sandboxOn ? " (sandbox denies writes)" : ""}; the final response becomes the plan`);
        info(`  plan file: ${planFile}`);
        info(`Next: fader plan ${task.id} [--edit] to review the plan · fader approve ${task.id} to implement it`);
      } else if (readOnly) {
        info(`  read-only run: the worktree is read-only${sandboxOn ? " (sandbox denies writes)" : ""}; no commits or PRs`);
        info(`  report file: ${reportFile}`);
        info(`Next: fader report ${task.id} after the worker completes`);
      }
      // The supervisor now owns outcome recording and execution monitoring
      // for every headless worker (not only sandboxed/reviewed ones).
      spawnSupervisorDetached(task.id);
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("already running")) fail(`${msg} (fader status ${opts.slug})`);
      info(`Session unusable (${msg}); starting fresh.`);
      task.sessionId = undefined;
      task.agentPaneId = undefined;
      task.shellPaneId = undefined;
    }
  }

  // Backend choice happens here, at session creation, and is persisted on
  // the task — every later command routes by this field.
  const kind = await resolveBackendKind(
    opts.backend !== undefined
      ? parseBackendFlag(opts.backend)
      : configuredBackend(),
  ).catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
  const backend = backendOfKind(kind);

  // Persist "starting" before creating external resources so a crash during
  // launch leaves a recoverable record (fader doctor resets to "new").
  task.status = "starting";
  upsertTask(primaryRoot, task);

  // Shell tab first so the session survives worker exit; the Worker pane
  // runs the wrapper: pi JSON mode, stream teed to the pane + events file.
  const session = await backend.newSession(`fader-${task.id}`, task.worktree, "Workspace");

  // Persist session identity immediately; a crash before worker launch is
  // then recoverable instead of leaving an unexplained orphan session.
  task.backend = backend.kind;
  task.sessionId = session.sessionId;
  task.shellPaneId = session.shellPaneId;
  upsertTask(primaryRoot, task);

  // Split view: worker runs beside the shell in the same window.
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
    {
      dir: workerDir,
      startedAt,
      role: "implementation",
      prompt: prompt || undefined,
      model,
      thinking,
      ...(planMode ? { planOf: planFile } : {}),
      ...(readOnly ? { reportOf: reportFile } : {}),
    },
  ];
  applyExecutionOverrides(task, opts, review);
  if (review && !planMode) {
    task.workflow = { review: true, stage: "implementation", reviewStatus: "pending" };
  }
  upsertTask(primaryRoot, task);

  // Detached supervisor: survives terminal closure. Owns outcome recording
  // for every headless worker, plus execution monitoring (loop/language
  // recovery, command backstops, limits) and the review launch when
  // --review is on (idempotent, CAS-gated).
  spawnSupervisorDetached(task.id);

  if (review && !planMode) {
    info("  review: enabled (launches automatically when implementation completes)");
  }
  if (monitorOn) {
    info(`  monitoring: on (recovery max ${exec.recovery.maxAttempts}, fallback ${exec.recovery.fallbackModel ?? "none"})`);
  }

  info(`Worker launched (model ${model}, thinking ${thinking})`);
  info(`  ${backend.kind} session: ${session.sessionId}`);
  info(`  worker pane: ${workerPaneId}`);
  info(`  events file: ${eventsPath}`);
  if (planMode) {
    info(`  plan-only run: the worktree is read-only${sandboxOn ? " (sandbox denies writes)" : ""}; the final response becomes the plan`);
    info(`  plan file: ${planFile}`);
    info(`Next: fader plan ${task.id} [--edit] to review the plan · fader approve ${task.id} to implement it`);
  } else if (readOnly) {
    info(`  read-only run: the worktree is read-only${sandboxOn ? " (sandbox denies writes)" : ""}; no commits or PRs`);
    info(`  report file: ${reportFile}`);
    info(`Next: fader report ${task.id} after the worker completes`);
  } else {
    info(`Next: fader wait ${task.id}  ·  fader logs ${task.id}  ·  fader diff ${task.id}`);
  }
}

/**
 * `fader spawn --dry-run`: resolve everything a real spawn resolves (profile
 * merged with flags, Linear issue + placeholder substitution, context dirs,
 * repos, base refs, the exact composed prompt) and print it — then return
 * without creating worktrees, branches, task state, run artifacts, sandbox
 * profiles or terminal sessions. Every step here is read-only.
 */
interface SpawnDryRunInput {
  slug: string;
  opts: SpawnOptions;
  config: Config;
  profile?: ResolvedProfile;
  model: string;
  thinking: string;
  prompt: string;
  issueRef?: IssueRef;
  resolution: TaskResolution;
  repoList?: string[];
  cwdRepoRoot: string | null;
  params: Record<string, string>;
  /** Global + profile allowlist union, shown exactly as resolved. */
  mergedAllowedHosts: string[];
  /** Profile-only entries, after interpolation and normalization. */
  profileAllowedHosts: string[];
}

async function spawnDryRunReport(input: SpawnDryRunInput): Promise<void> {
  const {
    slug,
    opts,
    config,
    profile,
    model,
    thinking,
    prompt,
    issueRef,
    resolution,
    repoList,
    cwdRepoRoot,
    params,
    mergedAllowedHosts,
    profileAllowedHosts,
  } = input;
  const exec = resolveExecution(config.execution);
  const review = opts.review === true || (profile?.review ?? false);
  const planMode = opts.plan === true || (opts.plan === undefined && (profile?.plan ?? false));
  const readOnly = opts.readOnly === true || (opts.readOnly === undefined && (profile?.readOnly ?? false));
  const adversarial =
    opts.adversarial === true || (opts.adversarial === undefined && (profile?.adversarial ?? false));
  const closing = readOnly ? "none" : opts.closing ?? profile?.closing ?? "commit";
  const sandboxOn = opts.sandbox !== "off";
  const monitorOn = opts.monitor !== "off" && exec.monitoring.enabled;
  const fallbackModel = opts.fallbackModel ?? exec.recovery.fallbackModel ?? null;
  const fallbackThinking = opts.fallbackThinking ?? exec.recovery.fallbackThinking ?? null;
  const cloneDirs = resolveCloneDirs(config, profile);
  const promptSource = opts.promptFile
    ? `--prompt-file ${opts.promptFile}`
    : opts.prompt !== undefined
      ? "--prompt"
      : profile?.promptFile
        ? `profile promptFile: ${profile.promptFile}`
        : profile?.prompt !== undefined
          ? "profile prompt (inline)"
          : "--prompt";

  // Resolve repos and context dirs first (read-only) — a dry run fails
  // exactly where the real spawn would fail, before any output.
  let repoPlans: Array<TaskRepo & { notes: string[] }>;
  let contextDirs: string[];
  const notes: string[] = [];
  if (resolution.kind === "found") {
    const task = resolution.task;
    // Same precondition as a real spawn: a registered task with a missing
    // worktree fails there, so the dry run fails here.
    if (!existsSync(task.worktree)) fail(`worktree missing: ${task.worktree} (fader clean ${slug} first)`);
    repoPlans = reposOf(task, resolution.repoRoot).map((r) => ({ ...r, notes: [] }));
    contextDirs = opts.context !== undefined ? validatedContextDirs(opts.context) : (task.contextDirs ?? []);
    if (task.sessionId) {
      notes.push(`existing session ${task.sessionId} — the worker would relaunch inside it`);
    }
  } else {
    repoPlans = await plannedRepos(slug, opts, repoList, cwdRepoRoot);
    contextDirs = opts.context !== undefined ? validatedContextDirs(opts.context) : [];
  }
  const taskRepos: TaskRepo[] = repoPlans;
  if (planMode && readOnly) {
    fail("--plan and --read-only are mutually exclusive — a plan run is already read-only");
  }
  const fullPrompt = composeWorkerPrompt({ prompt, taskRepos, raw: opts.raw === true, config, closing, contextDirs, planOnly: planMode, readOnly });

  info("fader spawn (dry run) — nothing will be created and no session started");
  info("");
  field(
    "task:",
    resolution.kind === "found"
      ? `${slug} — EXISTS (would reuse the task and worktree)`
      : `${slug} — NEW (worktree + branch would be created)`,
  );
  if (issueRef) field("issue:", `${issueRef.identifier} — ${issueRef.title}`);
  if (profile) field("profile:", profile.name);
  field(
    "params:",
    Object.keys(params).length > 0
      ? Object.entries(params)
          .map(([key, value]) => `${key}=${value}`)
          .join(", ")
      : "(none)",
  );
  field("prompt:", promptSource);
  field("model:", `${model} (thinking ${thinking})`);
  field(
    "closing:",
    planMode
      ? "none (superseded by the plan-only instruction)"
      : readOnly
        ? "none (superseded by the read-only report instruction)"
        : closing === "pr"
        ? "pr (commit, push, open DRAFT pull requests)"
        : closing === "commit"
          ? "commit (agent commits and stops)"
          : "none (no closing instruction)",
  );
  field("review:", review ? "on (review launches when implementation completes)" : "off");
  field(
    "plan:",
    planMode
      ? "on (plan-only run: read-only worktree; the final response is saved as the plan and the task stops at awaiting_approval)"
      : "off",
  );
  field(
    "read-only:",
    readOnly
      ? "on (worktree writes denied; final response saved as a report; no commits or PRs)"
      : "off",
  );
  field(
    "adversarial:",
    adversarial
      ? "on (fader challenge runs automatically after implementation completes)"
      : "off",
  );
  const reportFile = reportPath(repoPlans[0]!.repoRoot, slug);
  if (readOnly) field("report file:", reportFile);
  field("sandbox:", sandboxOn ? "on (seatbelt + network gateway)" : "off (--sandbox=off)");
  field(
    "allowedHosts:",
    mergedAllowedHosts.length > 0
      ? mergedAllowedHosts.join(", ") +
          (profileAllowedHosts.length > 0
            ? ` (profile adds: ${profileAllowedHosts.join(", ")})`
            : "")
      : "(none)",
  );
  field("monitoring:", monitorOn ? `on (recovery max ${exec.recovery.maxAttempts})` : "off");
  field(
    "fallback:",
    fallbackModel ? `${fallbackModel}${fallbackThinking ? ` (thinking ${fallbackThinking})` : ""}` : "(none)",
  );
  field("backend:", opts.backend ?? configuredBackend());
  field("context:", contextDirs.length > 0 ? contextDirs.join(", ") : "(none)");
  field("cloneDirs:", cloneDirs.length > 0 ? cloneDirs.join(", ") : "(none)");
  field("fetch:", "remotes would be fetched before creation (best-effort; this dry run does not fetch)");

  info("");
  info("  repos:");
  for (const r of repoPlans) {
    info(`    ${basename(r.repoRoot)} (${r.repoRoot})`);
    info(`      worktree: ${r.worktree}`);
    info(`      branch:   ${r.branch}${r.base ? ` from ${r.base}` : ""}`);
    for (const n of r.notes) info(`      ${n}`);
  }
  for (const n of notes) field("note:", n);

  info("");
  info("--- composed prompt (exact) ---");
  info(fullPrompt);
  info("--- end of prompt ---");
}

/** Parse + validate a --context value exactly like the real spawn path. */
function validatedContextDirs(value: string): string[] {
  const dirs = parseContextList(value);
  try {
    validateContextDirs(dirs);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  return dirs;
}

/**
 * Read-only repo plan for a new task: resolve each repo root, the standard
 * worktree path, and the base ref the way createTask/createMultiRepoTask
 * would (scoped --base entries, upstream default, remote fallback, unborn
 * HEAD), and collect the conflicts creation would surface.
 */
async function plannedRepos(
  slug: string,
  opts: SpawnOptions,
  repoList: string[] | undefined,
  cwdRepoRoot: string | null,
): Promise<Array<TaskRepo & { notes: string[] }>> {
  // The same validation task creation performs, so a dry run fails exactly
  // where the spawn would fail.
  try {
    validateSlug(slug);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  if (repoList) {
    if (opts.repos && repoList.length < 2) {
      fail("--repos expects two or more colon-separated repo paths (single-repo: run from the repo, or set repos in the profile)");
    }
  } else if (!cwdRepoRoot) {
    fail(
      "not inside a git repository — creating a task needs a repo " +
        "(run from your project, or set repos via --repos or the profile)",
    );
  }
  let baseSpecs: BaseEntries;
  try {
    baseSpecs = parseBaseEntries(opts.base);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const roots: string[] = [];
  if (repoList) {
    for (const p of repoList) {
      const root = await repoRootFrom(p);
      if (!root) fail(`not a git repository: ${p}`);
      if (!roots.includes(root)) roots.push(root); // dedupe on resolved roots, like creation
    }
  } else {
    roots.push(cwdRepoRoot!);
  }

  const isSingle = !repoList;
  const repos: Array<TaskRepo & { notes: string[] }> = [];
  for (const root of roots) {
    const branch = `fader/${slug}`;
    const worktree = siblingWorktreePath(root, slug);
    const scoped = baseForRepo(root, baseSpecs!);
    const unborn = !(await hasCommits(root));
    let raw: string;
    let target: string;
    if (unborn) {
      raw = (await headBranch(root)) ?? "main";
      target = raw;
    } else {
      raw = scoped ?? (await defaultMergeTarget(root).catch(() => "<default merge target>"));
      target = raw === "<default merge target>" ? raw : ((await resolveFreshBaseRef(root, raw).catch(() => null)) ?? raw);
    }
    const notes: string[] = [];
    if (await branchExists(root, branch)) {
      notes.push(`note: branch ${branch} already exists — it will be adopted`);
    }
    if (await worktreePathExists(root, worktree)) {
      const at = await worktreeBranchAt(root, worktree);
      notes.push(
        at === branch
          ? `note: worktree path already exists on ${branch} — it will be adopted`
          : `CONFLICT: worktree path already exists: ${worktree}`,
      );
    }
    if (unborn) {
      if (scoped) {
        notes.push(`CONFLICT: --base ${scoped}: repo has no commits yet — omit --base for it; the branch starts empty`);
      } else if (isSingle && opts.base) {
        notes.push(`CONFLICT: --base ${opts.base}: repo has no commits yet — omit --base; the branch starts empty`);
      }
    } else if (target !== "<default merge target>" && !(await refExists(root, target))) {
      notes.push(`CONFLICT: base ${raw} does not exist locally or on remotes (git fetch --all may help)`);
    }
    repos.push({ repoRoot: root, worktree, branch, base: target, notes });
  }
  return repos;
}

function field(label: string, value: string): void {
  info(`  ${label}${" ".repeat(Math.max(1, 13 - label.length))}${value}`);
}

/**
 * Persist a profile application on the task record. Resolved params are
 * stored verbatim so fader retry/fader approve can reuse them without asking
 * again; the normalized profile allowlist is stored separately from global
 * config (the gateway unions both at decision time). Returns whether the
 * record changed so callers avoid a redundant write.
 */
export function applyProfileToTask(
  task: Task,
  profileName: string,
  params: Record<string, string>,
  allowedHosts: readonly string[],
): boolean {
  const before = JSON.stringify({
    profile: task.profile,
    params: task.params,
    sandboxAllowedHosts: task.sandboxAllowedHosts,
  });
  task.profile = profileName;
  if (Object.keys(params).length > 0) task.params = { ...params };
  else delete task.params;
  if (allowedHosts.length > 0) task.sandboxAllowedHosts = [...new Set(allowedHosts)];
  else delete task.sandboxAllowedHosts;
  const after = JSON.stringify({
    profile: task.profile,
    params: task.params,
    sandboxAllowedHosts: task.sandboxAllowedHosts,
  });
  return before !== after;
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
