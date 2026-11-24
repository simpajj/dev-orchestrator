#!/usr/bin/env node
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { cmdNew, type NewOptions } from "./commands/new.ts";
import { cmdEdit, type EditOptions } from "./commands/edit.ts";
import { cmdRestart, type RestartOptions } from "./commands/restart.ts";
import { cmdList } from "./commands/list.ts";
import { cmdClean, type CleanOptions } from "./commands/clean.ts";
import { cmdStart, type StartOptions } from "./commands/start.ts";
import { cmdStatus, type StatusOptions } from "./commands/status.ts";
import { cmdAttach } from "./commands/attach.ts";
import { cmdLogs, type LogsOptions } from "./commands/logs.ts";
import { cmdStop, type StopOptions } from "./commands/stop.ts";
import { cmdDetach, type DetachOptions } from "./commands/detach.ts";
import { cmdDiff, type DiffOptions } from "./commands/diff.ts";
import { cmdMerge, type MergeOptions } from "./commands/merge.ts";
import { cmdSpawn, type SpawnOptions } from "./commands/spawn.ts";
import { cmdWait, type WaitOptions } from "./commands/wait.ts";
import { cmdDoctor, type DoctorOptions } from "./commands/doctor.ts";
import { cmdWatch, type WatchOptions as WatchCmdOptions } from "./commands/watch.ts";
import { cmdRetry, type RetryOptions } from "./commands/retry.ts";
import { cmdCost } from "./commands/cost.ts";
import { cmdReview, type ReviewOptions } from "./commands/review.ts";
import { cmdAudit, type AuditOptions } from "./commands/audit.ts";
import { cmdSupervisor } from "./commands/_supervisor.ts";
import { cmdGateway } from "./commands/_gateway.ts";
import { parseArgs, str, bool } from "./lib/args.ts";
import { expandTilde } from "./lib/git.ts";

const HELP = `dev — composable developer orchestration (worktrees + Rex/tmux + Pi)

Usage:

Create:
  dev new <slug> [--base <ref>[,<repo>:<ref>…]] [--dry-run] [--repos a:b]
                                              Create isolated worktrees + task; adopts existing dev/<slug>
                                              branches (multi-repo: one per repo; --base <repo>:<ref> scopes
                                              a ref to one repo)
  dev spawn <slug> --prompt "..." | --prompt-file <path>
                 [--base <ref>[,<repo>:<ref>…]] [--model <id>] [--thinking <level>] [--raw]
                 [--context <path>] [--repos a:b] [--sandbox=off] [--backend auto|rex|tmux]
                 (a:b = multi-repo task; sandbox default-on, escape: --sandbox=off)
                                              Create (if needed) + fire-and-forget headless worker (JSON mode)

Session:
  dev start <slug> [--model <id>] [--thinking <level>] [--review] [--sandbox=off]
                 [--backend auto|rex|tmux] [--context <dir>[:<dir>…]] [--fresh]
                                              Launch session + interactive Pi agent
                                              (resumes the previous pi conversation when
                                              one exists; --fresh starts a new chat)
  dev restart <slug> [--sandbox=off]          Relaunch the agent in the live session, RESUMING the
                                              pi conversation (applies dev edit changes)
  dev edit <slug> [--add-context <dir>[:<dir>…]] [--rm-context <dir>…]
                 [--context <dir>[:<dir>…]]   Edit task inputs (read-only context dirs); bare form
                                              lists them. Applies at next launch — for a live
                                              session: dev restart <slug>
  dev retry <slug> [--fresh] [--model <id>] [--thinking <level>] [--sandbox=off]
                                              Re-run the last headless worker with its ORIGINAL prompt
                                              (current conventions/context; resumes the previous pi
                                              conversation — --fresh starts clean). For failed/interrupted
                                              runs; completed runs belong to dev spawn.
  dev attach <slug> [--no-attach]             Focus the task (Rex app) or attach this terminal (tmux)
  dev detach <slug>                           End agent, keep the session
  dev stop <slug>                             End agent + destroy session (worktree kept)

Observe:
  dev status [slug] [--deep]                  Show tasks; --deep probes live agent state
  dev logs <slug> [--lines <n>]               Tail the agent pane output
  dev diff <slug> [--stat]                    Review commits + working-tree changes
  dev wait <slug> [--timeout <seconds>] [--impl-only]
                                              Block until the worker exits (covers the whole
                                              --review workflow unless --impl-only)
  dev watch [slug]                            Live monitor (events + completion waiters; alerts on stalled
                                              or runaway workers; bell + desktop notification on completion)
  dev cost                                    Token/cost totals across all projects, from captured runs
  dev list [pattern]                          All tasks, all projects (substring filter)

Review & merge:
  dev review <slug> [--retry] [--force]       Show review status + findings; --retry relaunches a
                                              failed review; --force launches review now,
                                              bypassing implementation state
  dev merge <slug> [--into <ref>] [--yes]     Local merge; nothing is ever pushed
  dev audit [--verify]                        Verify the tamper-evident merge audit log

Maintain:
  dev clean <slug> [--yes] [--force]          Remove worktree + branch + task
  dev doctor [slug] [--fix]                   Diagnose lifecycle problems across all projects;
                                              --fix applies safe repairs only

Global state lives in ~/.dev/projects/<repo-key>/tasks.json.
Global flag: --repo <path> targets a project directory from anywhere.
Configuration: ~/.dev/config.json (defaultModel, defaultThinking,
terminal.backend — auto|rex|tmux; decided at dev start/spawn and persisted
per task; notify — bell + desktop notification on completion, default on).
`;

async function main(): Promise<void> {
  // Parse the whole argv uniformly so global flags may appear anywhere,
  // including before the command (e.g. `dev --repo X spawn a --prompt ...`).
  const { positional: allPositional, flags } = parseArgs(process.argv.slice(2));
  const command = allPositional.shift();
  const positional = allPositional;

  // Global --repo <path>: operate on a specific project directory instead of
  // the current working directory. All commands resolve the repo from cwd,
  // so chdir once, up front.
  const repoFlag = str(flags, "repo");
  if (repoFlag) {
    // Tilde expansion: --repo=~/x (equals form) never reaches the shell's
    // word-start expansion, so expand here. --repo ~/x would already be
    // expanded by the shell; expanding again is harmless.
    const resolved = resolve(expandTilde(repoFlag));
    if (!existsSync(resolved)) {
      console.error(`dev: --repo path does not exist: ${repoFlag}`);
      process.exit(1);
    }
    process.chdir(resolved);
  }

  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h": {
      console.log(HELP);
      return;
    }
    case "new": {
      const slug = positional[0];
      if (!slug) {
        console.error(HELP);
        process.exit(1);
      }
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
      if (!slug) {
        console.error(HELP);
        process.exit(1);
      }
      const opts: StartOptions = {
        slug,
        model: str(flags, "model"),
        thinking: str(flags, "thinking"),
        review: bool(flags, "review"),
        sandbox: str(flags, "sandbox"),
        backend: str(flags, "backend"),
        context: str(flags, "context"),
        fresh: bool(flags, "fresh"),
      };
      await cmdStart(opts);
      return;
    }
    case "edit": {
      const slug = positional[0];
      if (!slug) {
        console.error(HELP);
        process.exit(1);
      }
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
      if (!slug) {
        console.error(HELP);
        process.exit(1);
      }
      await cmdRestart({ slug, sandbox: str(flags, "sandbox") } satisfies RestartOptions);
      return;
    }
    case "retry": {
      const slug = positional[0];
      if (!slug) {
        console.error(HELP);
        process.exit(1);
      }
      const opts: RetryOptions = {
        slug,
        fresh: bool(flags, "fresh"),
        sandbox: str(flags, "sandbox"),
        model: str(flags, "model"),
        thinking: str(flags, "thinking"),
      };
      await cmdRetry(opts);
      return;
    }
    case "cost": {
      await cmdCost();
      return;
    }
    case "watch": {
      const opts: WatchCmdOptions = { slug: positional[0] };
      await cmdWatch(opts);
      return;
    }
    case "doctor": {
      const opts: DoctorOptions = { slug: positional[0], fix: bool(flags, "fix") };
      await cmdDoctor(opts);
      return;
    }
    case "status": {
      const opts: StatusOptions = { slug: positional[0], deep: bool(flags, "deep") };
      await cmdStatus(opts);
      return;
    }
    case "logs": {
      const slug = positional[0];
      if (!slug) {
        console.error(HELP);
        process.exit(1);
      }
      const lines = str(flags, "lines");
      const opts: LogsOptions = {
        slug,
        lines: lines !== undefined ? Number.parseInt(lines, 10) : 50,
      };
      if (!Number.isFinite(opts.lines) || opts.lines < 1) process.exit(1);
      await cmdLogs(opts);
      return;
    }
    case "attach":
    case "stop":
    case "detach": {
      const slug = positional[0];
      if (!slug) {
        console.error(HELP);
        process.exit(1);
      }
      if (command === "attach") await cmdAttach({ slug, noAttach: bool(flags, "no-attach") });
      else if (command === "stop") await cmdStop({ slug } satisfies StopOptions);
      else await cmdDetach({ slug } satisfies DetachOptions);
      return;
    }
    case "spawn": {
      const slug = positional[0];
      if (!slug) {
        console.error(HELP);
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
      };
      await cmdSpawn(opts);
      return;
    }
    case "wait": {
      const slug = positional[0];
      if (!slug) {
        console.error(HELP);
        process.exit(1);
      }
      const t = str(flags, "timeout");
      const timeoutSeconds = t !== undefined ? Number.parseInt(t, 10) : 1800;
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
      if (!taskId || !logPath) process.exit(1);
      await cmdGateway({ taskId, logPath, portFile, linearPortFile, secretsStdin, sshPort });
      return;
    }
    case "_workflow-supervisor": {
      // Internal: detached workflow supervisor (spawned by --review). Hidden
      // from HELP by design.
      const taskId = positional[0];
      if (!taskId) process.exit(1);
      await cmdSupervisor(taskId);
      return;
    }
    case "review": {
      const slug = positional[0];
      if (!slug) {
        console.error(HELP);
        process.exit(1);
      }
      await cmdReview({ slug, retry: bool(flags, "retry"), force: bool(flags, "force") } satisfies ReviewOptions);
      return;
    }
    case "audit": {
      const opts: AuditOptions = { verify: bool(flags, "verify") };
      await cmdAudit(opts);
      return;
    }
    case "diff": {
      const slug = positional[0];
      if (!slug) {
        console.error(HELP);
        process.exit(1);
      }
      const opts: DiffOptions = { slug, statOnly: bool(flags, "stat") };
      await cmdDiff(opts);
      return;
    }
    case "merge": {
      const slug = positional[0];
      if (!slug) {
        console.error(HELP);
        process.exit(1);
      }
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
    case "clean": {
      const slug = positional[0];
      if (!slug) {
        console.error(HELP);
        process.exit(1);
      }
      const opts: CleanOptions = {
        slug,
        yes: bool(flags, "yes"),
        force: bool(flags, "force"),
      };
      await cmdClean(opts);
      return;
    }
    default:
      console.error(HELP);
      process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error(`dev: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
