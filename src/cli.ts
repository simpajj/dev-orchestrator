#!/usr/bin/env node
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { cmdInit, type InitOptions } from "./commands/init.ts";
import { cmdNew, type NewOptions } from "./commands/new.ts";
import { cmdEdit, type EditOptions } from "./commands/edit.ts";
import { cmdRestart, type RestartOptions } from "./commands/restart.ts";
import { cmdList } from "./commands/list.ts";
import { cmdUi } from "./commands/ui.ts";
import { cmdClean, type CleanOptions } from "./commands/clean.ts";
import { cmdStart, type StartOptions } from "./commands/start.ts";
import { cmdStatus, type StatusOptions } from "./commands/status.ts";
import { cmdAttach } from "./commands/attach.ts";
import { cmdLogs, type LogsOptions } from "./commands/logs.ts";
import { cmdReport } from "./commands/report.ts";
import { cmdStop, type StopOptions } from "./commands/stop.ts";
import { cmdDetach, type DetachOptions } from "./commands/detach.ts";
import { cmdDiff, type DiffOptions } from "./commands/diff.ts";
import { cmdWalkthrough, type WalkthroughOptions } from "./commands/walkthrough.ts";
import { cmdMerge, type MergeOptions } from "./commands/merge.ts";
import { cmdSpawn, type SpawnOptions } from "./commands/spawn.ts";
import { cmdPlan, type PlanOptions } from "./commands/plan.ts";
import { cmdApprove, type ApproveOptions } from "./commands/approve.ts";
import { cmdAnswer, type AnswerOptions } from "./commands/answer.ts";
import { cmdWait, DEFAULT_WAIT_TIMEOUT_SECONDS, type WaitOptions } from "./commands/wait.ts";
import { cmdDoctor, type DoctorOptions } from "./commands/doctor.ts";
import { cmdWatch, type WatchOptions as WatchCmdOptions } from "./commands/watch.ts";
import { cmdRetry, type RetryOptions } from "./commands/retry.ts";
import { cmdChallenge, type ChallengeOptions } from "./commands/challenge.ts";
import { cmdCost } from "./commands/cost.ts";
import { cmdRetro, type RetroOptions } from "./commands/retro.ts";
import { cmdReview, type ReviewOptions } from "./commands/review.ts";
import { cmdSyncPr, type SyncPrOptions } from "./commands/sync-pr.ts";
import { cmdAudit, type AuditOptions } from "./commands/audit.ts";
import { cmdSandboxTrust, type SandboxTrustOptions } from "./commands/sandbox.ts";
import { cmdSupervisor } from "./commands/_supervisor.ts";
import { cmdGateway } from "./commands/_gateway.ts";
import { parseArgs, str, bool } from "./lib/args.ts";
import { expandTilde } from "./lib/git.ts";
import { OVERVIEW_HELP, commandHelp, knownCommands } from "./lib/help.ts";
import { packageVersion } from "./lib/version.ts";

/** Warn when the pre-rename ~/.dev state exists and ~/.fader does not. */
function warnLegacyStateDir(): void {
  if (process.env.FADER_STATE_ROOT) return;
  const legacy = join(homedir(), ".dev");
  const current = join(homedir(), ".fader");
  if (!existsSync(legacy) || existsSync(current)) return;
  console.error("fader: found legacy state at ~/.dev — using ~/.fader instead.");
  console.error("       To keep your existing config and tasks, move it manually: mv ~/.dev ~/.fader");
}

async function main(): Promise<void> {
  // Parse the whole argv uniformly so global flags may appear anywhere,
  // including before the command (e.g. `fader --repo X spawn a --prompt ...`).
  const { positional: allPositional, flags, lists } = parseArgs(process.argv.slice(2));
  if (bool(flags, "version")) {
    console.log(packageVersion());
    return;
  }
  const command = allPositional.shift();
  const positional = allPositional;

  // Internal subcommands are spawned by fader itself; don't repeat the warning.
  if (!command || !command.startsWith("_")) warnLegacyStateDir();

  /** Missing required argument: show that command's help (when known) and exit. */
  function usageExit(cmd: string): never {
    console.error(commandHelp(cmd) ?? OVERVIEW_HELP);
    process.exit(1);
  }

  /** Finding selection flags: preserve a bare flag as "" so it fails validation. */
  function findingSelection(name: "only" | "ignore"): string | undefined {
    return flags.has(name) ? (str(flags, name) ?? "") : undefined;
  }

  // Global --repo <path>: operate on a specific project directory instead of
  // the current working directory. All commands resolve the repo from cwd,
  // so chdir once, up front.
  const repoFlag = str(flags, "repo");
  // `fader retro --repo <path>` filters the telemetry ledger; it must not
  // chdir (the path may be a historical repo that no longer exists).
  if (repoFlag && command !== "retro") {
    // Tilde expansion: --repo=~/x (equals form) never reaches the shell's
    // word-start expansion, so expand here. --repo ~/x would already be
    // expanded by the shell; expanding again is harmless.
    const resolved = resolve(expandTilde(repoFlag));
    if (!existsSync(resolved)) {
      console.error(`fader: --repo path does not exist: ${repoFlag}`);
      process.exit(1);
    }
    process.chdir(resolved);
  }

  // Per-command help. Three entry points: `fader help <command>`, bare
  // `fader help` (the overview), and `fader <command> --help` / `-h`.
  if (command === "help") {
    const topic = positional[0];
    if (!topic) {
      console.log(OVERVIEW_HELP);
      return;
    }
    const detail = commandHelp(topic);
    if (detail) {
      console.log(detail);
      return;
    }
    console.error(
      `fader help: no help for "${topic}" — known commands:\n  ${knownCommands().join(", ")}\n`,
    );
    process.exit(1);
  }
  if (command && (flags.get("help") === true || positional[0] === "-h")) {
    const detail = commandHelp(command);
    if (detail) {
      // `fader <command> --help` prints that command's help, exit 0.
      console.log(detail);
      return;
    }
  }

  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h": {
      console.log(OVERVIEW_HELP);
      return;
    }
    case "init": {
      const opts: InitOptions = { yes: bool(flags, "yes") };
      await cmdInit(opts);
      return;
    }
    case "new": {
      const slug = positional[0];
      if (!slug) usageExit("new");
      const opts: NewOptions = {
        slug,
        base: str(flags, "base"),
        dryRun: bool(flags, "dry-run"),
        repos: str(flags, "repos"),
      };
      await cmdNew(opts);
      return;
    }
    case "start": {
      const slug = positional[0];
      if (!slug) usageExit("start");
      const opts: StartOptions = {
        slug,
        model: str(flags, "model"),
        thinking: str(flags, "thinking"),
        review: bool(flags, "review"),
        sandbox: str(flags, "sandbox"),
        backend: str(flags, "backend"),
        context: str(flags, "context"),
        fresh: bool(flags, "fresh"),
        fromReview: bool(flags, "from-review"),
        only: findingSelection("only"),
        ignore: findingSelection("ignore"),
      };
      await cmdStart(opts);
      return;
    }
    case "edit": {
      const slug = positional[0];
      if (!slug) usageExit("edit");
      const opts: EditOptions = {
        slug,
        addContext: str(flags, "add-context"),
        rmContext: str(flags, "rm-context"),
        context: str(flags, "context"),
      };
      await cmdEdit(opts);
      return;
    }
    case "restart": {
      const slug = positional[0];
      if (!slug) usageExit("restart");
      await cmdRestart({
        slug,
        sandbox: str(flags, "sandbox"),
        fresh: bool(flags, "fresh"),
        fromReview: bool(flags, "from-review"),
        only: findingSelection("only"),
        ignore: findingSelection("ignore"),
      } satisfies RestartOptions);
      return;
    }
    case "retry": {
      const slug = positional[0];
      if (!slug) usageExit("retry");
      const opts: RetryOptions = {
        slug,
        fresh: bool(flags, "fresh"),
        sandbox: str(flags, "sandbox"),
        model: str(flags, "model"),
        thinking: str(flags, "thinking"),
        fromReview: bool(flags, "from-review"),
        fromChallenge: bool(flags, "from-challenge"),
        only: findingSelection("only"),
        ignore: findingSelection("ignore"),
      };
      await cmdRetry(opts);
      return;
    }
    case "challenge": {
      const slug = positional[0];
      if (!slug) usageExit("challenge");
      const modeRaw = str(flags, "mode") ?? "all";
      if (modeRaw !== "all" && modeRaw !== "attack" && modeRaw !== "mutate") {
        console.error('fader challenge: --mode must be "all", "attack", or "mutate"');
        process.exit(1);
      }
      const opts: ChallengeOptions = {
        slug,
        focus: str(flags, "focus"),
        mode: modeRaw,
        model: str(flags, "model"),
        thinking: str(flags, "thinking"),
      };
      await cmdChallenge(opts);
      return;
    }
    case "cost": {
      await cmdCost();
      return;
    }
    case "retro": {
      const lastRaw = str(flags, "last");
      const opts: RetroOptions = {
        json: bool(flags, "json"),
        analyze: bool(flags, "analyze"),
        ...(repoFlag !== undefined ? { repo: repoFlag } : {}),
        ...(lastRaw !== undefined ? { last: Number.parseInt(lastRaw, 10) } : {}),
      };
      await cmdRetro(opts);
      return;
    }
    case "watch": {
      const opts: WatchCmdOptions = { slug: positional[0] };
      await cmdWatch(opts);
      return;
    }
    case "doctor": {
      const opts: DoctorOptions = { slug: positional[0], fix: bool(flags, "fix"), killRunners: bool(flags, "kill-runners") };
      await cmdDoctor(opts);
      return;
    }
    case "sandbox": {
      const sub = positional[0];
      if (sub !== "trust") {
        console.error("fader sandbox: use `fader sandbox trust [--install|--remove]`");
        process.exit(1);
      }
      const opts: SandboxTrustOptions = {
        install: bool(flags, "install"),
        remove: bool(flags, "remove"),
        json: bool(flags, "json"),
      };
      await cmdSandboxTrust(opts);
      return;
    }
    case "status": {
      const opts: StatusOptions = { slug: positional[0], deep: bool(flags, "deep") };
      await cmdStatus(opts);
      return;
    }
    case "logs": {
      const slug = positional[0];
      if (!slug) usageExit("logs");
      const lines = str(flags, "lines");
      const opts: LogsOptions = {
        slug,
        lines: lines !== undefined ? Number.parseInt(lines, 10) : 50,
      };
      if (!Number.isFinite(opts.lines) || opts.lines < 1) process.exit(1);
      await cmdLogs(opts);
      return;
    }
    case "report": {
      const slug = positional[0];
      if (!slug) usageExit("report");
      await cmdReport({ slug });
      return;
    }
    case "attach":
    case "stop":
    case "detach": {
      const slug = positional[0];
      if (!slug) usageExit(command === "stop" ? "stop" : "detach");
      if (command === "attach") await cmdAttach({ slug, noAttach: bool(flags, "no-attach") });
      else if (command === "stop") await cmdStop({ slug } satisfies StopOptions);
      else await cmdDetach({ slug } satisfies DetachOptions);
      return;
    }
    case "spawn": {
      const slug = positional[0];
      const issue = str(flags, "issue");
      if (!slug && !issue) {
        console.error("fader spawn: provide a task slug, or --issue <linear-id> to derive one");
        process.exit(1);
      }
      const opts: SpawnOptions = {
        slug,
        prompt: str(flags, "prompt"),
        promptFile: str(flags, "prompt-file"),
        base: str(flags, "base"),
        model: str(flags, "model"),
        thinking: str(flags, "thinking"),
        raw: bool(flags, "raw"),
        context: str(flags, "context"),
        repos: str(flags, "repos"),
        review: bool(flags, "review"),
        sandbox: str(flags, "sandbox"),
        backend: str(flags, "backend"),
        profile: str(flags, "profile"),
        params: lists.get("param") ?? [],
        issue,
        fallbackModel: str(flags, "fallback-model"),
        fallbackThinking: str(flags, "fallback-thinking"),
        monitor: str(flags, "monitor"),
        plan: bool(flags, "plan") ? true : undefined,
        readOnly: bool(flags, "read-only") ? true : undefined,
        adversarial: bool(flags, "adversarial") ? true : undefined,
        dryRun: bool(flags, "dry-run"),
      };
      await cmdSpawn(opts);
      return;
    }
    case "plan": {
      const slug = positional[0];
      if (!slug) usageExit("plan");
      const opts: PlanOptions = { slug, edit: bool(flags, "edit") };
      await cmdPlan(opts);
      return;
    }
    case "approve": {
      const slug = positional[0];
      if (!slug) usageExit("approve");
      await cmdApprove({ slug } satisfies ApproveOptions);
      return;
    }
    case "answer": {
      const slug = positional[0];
      if (!slug) usageExit("answer");
      // Unquoted multi-word responses are joined; quoting is recommended.
      const response = positional.length > 1 ? positional.slice(1).join(" ") : undefined;
      await cmdAnswer({ slug, ...(response !== undefined ? { response } : {}) } satisfies AnswerOptions);
      return;
    }
    case "wait": {
      const slug = positional[0];
      if (!slug) usageExit("wait");
      const t = str(flags, "timeout");
      const timeoutSeconds = t !== undefined ? Number.parseInt(t, 10) : DEFAULT_WAIT_TIMEOUT_SECONDS;
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1) process.exit(1);
      await cmdWait({ slug, timeoutSeconds, implOnly: bool(flags, "impl-only") } satisfies WaitOptions);
      return;
    }
    case "__slugs": {
      // Internal (completion): all task ids across projects, one per line,
      // `id:status` for zsh descriptions. Hidden from HELP.
      const { readdirSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { stateRoot, loadProjectStrict } = await import("./lib/state.ts");
      try {
        const projectsDir = join(stateRoot(), "projects");
        const rows: Array<{ id: string; status: string; createdAt: string }> = [];
        for (const entry of readdirSync(projectsDir)) {
          try {
            for (const t of loadProjectStrict(join(projectsDir, entry)).tasks) {
              rows.push({ id: t.id, status: t.status, createdAt: t.createdAt });
            }
          } catch {
            // corrupt project state: skip (doctor reports it)
          }
        }
        rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        for (const r of rows) console.log(`${r.id}:${r.status}`);
      } catch {
        // no projects yet
      }
      return;
    }
    case "_gateway": {
      // Internal: task-scoped egress gateway (spawned by the supervisor).
      const taskId = str(flags, "task");
      const logPath = str(flags, "log");
      const portFile = str(flags, "port-file");
      const linearPortFile = str(flags, "linear-port-file");
      const secretsStdin = bool(flags, "secrets-stdin");
      const sshPort = bool(flags, "ssh-port");
      const ephemeral = bool(flags, "ephemeral");
      const parentPidRaw = str(flags, "parent-pid");
      const parentPid =
        parentPidRaw !== undefined ? Number.parseInt(parentPidRaw, 10) : undefined;
      if (!taskId || !logPath) process.exit(1);
      await cmdGateway({
        taskId,
        logPath,
        portFile,
        linearPortFile,
        secretsStdin,
        sshPort,
        ephemeral,
        ...(parentPid !== undefined && Number.isFinite(parentPid) ? { parentPid } : {}),
      });
      return;
    }
    case "_workflow-supervisor": {
      // Internal: detached workflow supervisor (spawned by --review). Hidden
      // from HELP.
      const taskId = positional[0];
      if (!taskId) process.exit(1);
      await cmdSupervisor(taskId);
      return;
    }
    case "review": {
      const slug = positional[0];
      if (!slug) usageExit("review");
      const t = str(flags, "timeout");
      const timeoutSeconds = t !== undefined ? Number.parseInt(t, 10) : DEFAULT_WAIT_TIMEOUT_SECONDS;
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1) {
        console.error("fader review: --timeout must be a positive number of seconds");
        process.exit(1);
      }
      await cmdReview({
        slug,
        retry: bool(flags, "retry"),
        force: bool(flags, "force"),
        restart: bool(flags, "restart"),
        wait: bool(flags, "wait"),
        timeoutSeconds,
      } satisfies ReviewOptions);
      return;
    }
    case "sync-pr": {
      const slug = positional[0];
      if (!slug) usageExit("sync-pr");
      const opts: SyncPrOptions = {
        slug,
        ciOnly: bool(flags, "ci-only"),
        commentsOnly: bool(flags, "comments-only"),
        fresh: bool(flags, "fresh"),
        dryRun: bool(flags, "dry-run"),
      };
      await cmdSyncPr(opts);
      return;
    }
    case "audit": {
      const opts: AuditOptions = { verify: bool(flags, "verify") };
      await cmdAudit(opts);
      return;
    }
    case "diff": {
      const slug = positional[0];
      if (!slug) usageExit("diff");
      const opts: DiffOptions = { slug, statOnly: bool(flags, "stat") };
      await cmdDiff(opts);
      return;
    }
    case "walkthrough": {
      const slug = positional[0];
      if (!slug) usageExit("walkthrough");
      const widthRaw = str(flags, "width");
      const width = widthRaw !== undefined ? Number.parseInt(widthRaw, 10) : undefined;
      const diffsRaw = str(flags, "diffs");
      if (diffsRaw !== undefined && diffsRaw !== "full" && diffsRaw !== "summary") {
        console.error('fader walkthrough: --diffs must be "full" or "summary"');
        process.exit(1);
      }
      const diffIndices = (raw: string | undefined): number[] | undefined => {
        if (raw === undefined) return undefined;
        const list = raw
          .split(",")
          .map((part) => Number.parseInt(part.trim(), 10))
          .filter((n) => Number.isFinite(n) && n > 0);
        return list.length > 0 ? list : undefined;
      };
      const expandedDiffs = diffIndices(str(flags, "expand-diffs"));
      const collapsedDiffs = diffIndices(str(flags, "collapse-diffs"));
      const opts: WalkthroughOptions = {
        slug,
        refresh: bool(flags, "refresh"),
        json: bool(flags, "json"),
        cached: bool(flags, "cached"),
        color: bool(flags, "color"),
        ...(diffsRaw !== undefined ? { diffs: diffsRaw } : {}),
        ...(expandedDiffs !== undefined ? { expandedDiffs } : {}),
        ...(collapsedDiffs !== undefined ? { collapsedDiffs } : {}),
        ...(flags.has("ask") ? { ask: str(flags, "ask") ?? "" } : {}),
        ...(width !== undefined && Number.isFinite(width) && width > 0 ? { width } : {}),
      };
      await cmdWalkthrough(opts);
      return;
    }
    case "merge": {
      const slug = positional[0];
      if (!slug) usageExit("merge");
      const opts: MergeOptions = {
        slug,
        into: str(flags, "into"),
        yes: bool(flags, "yes"),
      };
      await cmdMerge(opts);
      return;
    }
    case "list":
    case "ls": {
      // Global by default (all projects); optional id-substring filter.
      await cmdList({ pattern: positional[0] });
      return;
    }
    case "ui": {
      // Interactive dashboard. Global by default like fader list; the explicit
      // --repo flag (handled above) scopes it to one project.
      await cmdUi({ scopeToRepo: repoFlag !== undefined });
      return;
    }
    case "clean": {
      const slug = positional[0];
      if (!slug) usageExit("clean");
      const opts: CleanOptions = {
        slug,
        yes: bool(flags, "yes"),
        force: bool(flags, "force"),
      };
      await cmdClean(opts);
      return;
    }
    default:
      console.error(`fader: unknown command "${command}"\n`);
      console.error(OVERVIEW_HELP);
      process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error(`fader: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
