/**
 * CLI help — three levels (see docs/reference.md):
 *
 * 1. OVERVIEW_HELP  — naked `fader`, `fader --help`, `fader help`: a 5-command
 *    "Core (start here)" mental model first, then the remaining commands
 *    grouped into Sessions / Observe & Review / Maintain. Also global
 *    options, state locations and doc pointers.
 * 2. COMMAND_HELP   — `fader help <command>` and `fader <command> --help`:
 *    full syntax, every flag, behavioural details (unchanged depth).
 * 3. docs/          — concepts, workflows, profiles, sandboxing, architecture.
 *
 * The overview index is rendered from CORE_COMMANDS + SECTIONS so command
 * names and summaries cannot drift from the detailed help. Internal
 * commands (__slugs, _gateway, _workflow-supervisor) are absent.
 */

/** One command in the overview index. */
export interface HelpCommand {
  name: string;
  /** Usage arguments after the name, e.g. "<slug>". */
  args?: string;
  /** One-line plain-language summary shown in the overview index. */
  summary: string;
}

export interface HelpSection {
  title: string;
  commands: HelpCommand[];
}

/** The 5-command mental model every newcomer sees first. Order matters. */
export const CORE_COMMANDS: HelpCommand[] = [
  { name: "init", summary: "detect dependencies, write ~/.fader/config.json" },
  { name: "spawn", args: "[slug]", summary: "launch a background agent (no terminal)" },
  { name: "ui", summary: "daily dashboard: tasks, previews, guided launch" },
  { name: "diff", args: "<slug>", summary: "show commits and uncommitted changes" },
  { name: "merge", args: "<slug>", summary: "merge the task locally; nothing is ever pushed" },
];

/** Remaining commands, grouped compactly under "More commands". */
const SECTIONS: HelpSection[] = [
  {
    title: "Sessions",
    commands: [
      { name: "new", args: "<slug>", summary: "create a task with its own worktree and branch" },
      { name: "start", args: "<slug>", summary: "start an interactive agent in its session" },
      { name: "restart", args: "<slug>", summary: "relaunch the agent in the live session" },
      { name: "retry", args: "<slug>", summary: "re-run the last failed/interrupted worker" },
      { name: "attach", args: "<slug>", summary: "focus the task's session (Rex app or terminal)" },
      { name: "detach", args: "<slug>", summary: "end the agent but keep the session" },
      { name: "stop", args: "<slug>", summary: "end agent + session; worktree is kept" },
      { name: "plan", args: "<slug> [--edit]", summary: "print or edit a saved plan (fader spawn --plan)" },
      { name: "approve", args: "<slug>", summary: "approve the plan and launch implementation" },
      {
        name: "answer",
        args: "<slug> [response]",
        summary: "answer a worker's question and resume it",
      },
    ],
  },
  {
    title: "Observe & Review",
    commands: [
      { name: "status", args: "[slug]", summary: "show tasks; --deep probes live agent state" },
      { name: "logs", args: "<slug>", summary: "show captured agent output" },
      { name: "report", args: "<slug>", summary: "print a read-only worker's saved Markdown report" },
      {
        name: "walkthrough",
        args: "<slug>",
        summary: "read the diff in review order; ask questions",
      },
      { name: "wait", args: "<slug>", summary: "wait for the agent to finish" },
      { name: "watch", args: "[slug]", summary: "live monitor with completion notifications" },
      { name: "cost", summary: "token and cost totals across all projects" },
      { name: "retro", args: "[options]", summary: "recurring friction from cleaned-run telemetry" },
      { name: "list", args: "[pattern]", summary: "list all tasks across all projects (alias: ls)" },
      { name: "review", args: "<slug>", summary: "show review status and findings" },
      {
        name: "challenge",
        args: "<slug>",
        summary: "adversarial: attack tests + mutation testing",
      },
      { name: "sync-pr", args: "<slug>", summary: "pull PR comments and failed CI into a worker" },
      { name: "audit", summary: "verify the integrity of the merge audit log" },
    ],
  },
  {
    title: "Maintain",
    commands: [
      { name: "edit", args: "<slug>", summary: "edit a task's inputs (read-only context dirs)" },
      { name: "clean", args: "<slug>", summary: "remove the worktree, branch and task" },
      { name: "doctor", args: "[slug] [--kill-runners]", summary: "diagnose lifecycle problems" },
      { name: "sandbox", args: "trust [--install]", summary: "trust the local MITM CA (gh stack)" },
    ],
  },
];

/** Full syntax, flags and behaviour for one command. `fader help <name>`. */
const COMMAND_HELP: Record<string, string> = {
  init: `fader init — detect the environment and write ~/.fader/config.json

Usage:
  fader init [--yes]

Interactive onboarding, in three steps:

1. Environment: checks node 26+, git, pi (tested range), a terminal
   backend (rex server or tmux) and OpenRouter auth. Optional: gh,
   op (1Password CLI), typescript-language-server, FADER_GH_TOKEN and
   FADER_LINEAR_API_KEY. Missing required tools print their exact install
   command; fader init never installs anything.

2. Configuration, pre-filled from the existing ~/.fader/config.json:
   default model and thinking level, terminal backend, GitHub/Linear
   credential mode (skip / local-only, 1Password op:// refs, or env vars)
   and worktree.cloneDirs (APFS copy-on-write cloning, often node_modules).
   Existing keys such as profiles, sandbox.allowedHosts, prompts and
   execution are preserved.

3. Write and verify: config.json is written atomically with mode 0600.
   Literal secrets are never stored — credential refs must be op:// or
   come from FADER_GH_TOKEN / FADER_LINEAR_API_KEY. If gh is configured and
   the local MITM CA is not trusted yet, prints the one-line tip to run
   fader sandbox trust --install (never opens a keychain dialog itself).
   Finishes by running fader doctor.

Options:
  --yes  Skip the questions and use the existing/default values.
         Required when stdin is not a TTY.

Next steps after init:
  fader spawn my-task --prompt "..."   headless worker
  fader ui                             interactive dashboard`,

  new: `fader new — create a task with its own worktree and branch

Usage:
  fader new <slug> [--base <ref>[,<repo>:<ref>…]] [--repos <path>[:<path>…]]
            [--dry-run]

Creates branch fader/<slug> and a sibling worktree, forked from the repo's
default merge target (or --base). An existing fader/<slug> branch is adopted
rather than recreated.

Options:
  --base <ref>[,<repo>:<ref>…]
      Base ref to branch from. A bare ref applies to every repo; a
      "name:ref" entry scopes a ref to the repo whose directory basename
      matches "name".
  --repos <path>[:<path>…]
      Create a multi-repo task: one worktree per repo, primary repo first.
      Works from anywhere (no cwd repo needed).
  --dry-run
      Print what would be created without creating anything; also reports
      conflicts (missing base ref, taken worktree path).

Re-running for an already-registered task is idempotent — it reports the
existing task instead of failing.

Base freshness: before a new branch is created, fader new fetches every
configured remote of that repo (best-effort, 30s per remote). When the
local base branch is behind its remote-tracking counterpart, the worktree
forks from the remote ref instead (e.g. main → origin/main) and the task
records that as its base. Unpushed local commits still win (local ahead or
diverged). A failed fetch warns and falls back to local refs, so offline
work keeps going. --dry-run does not fetch — it resolves against the refs
currently on disk.

Worktree cloning: when the task's worktree is created, directories listed
in worktree.cloneDirs (~/.fader/config.json; a profile may override with
profiles.<name>.cloneDirs) are cloned from the main repo into the worktree
with cp -c -R — APFS copy-on-write, near-zero cost, no data duplication.
Intended for untracked dependency directories like node_modules. Entries
must be relative paths inside the repo; .env* paths are never cloned (the
sandbox denies workers read access to them). A failed clone (e.g.
cross-volume) warns and continues. --dry-run shows which directories
would be cloned.

Next: fader start <slug> (interactive) or fader spawn <slug> --prompt "..."
(headless).`,

  start: `fader start — start an interactive agent in the task's session

Resumes the previous pi conversation unless --fresh is given.

Usage:
  fader start <slug> [--model <id>] [--thinking <level>] [--review]
            [--context <dir>[:<dir>…]] [--sandbox=off]
            [--backend auto|rex|tmux] [--fresh]
            [--from-review [--only <n,…> | --ignore <n,…>]]

Launches the task's session (Rex or tmux) with Pi attached, so you can work
alongside the agent.

Options:
  --model <id> / --thinking <level>
      Override the defaults for this session (thinking: off|minimal|low|
      medium|high|xhigh|max). Defaults: config defaultModel/defaultThinking.
  --review
      Opt into the implementation → review workflow: a second agent reviews
      the work when the implementation finishes.
  --context <dir>[:<dir>…]
      Read-only directories injected into the agent; replaces the task's
      context list (see fader edit).
  --sandbox=off
      Disable the OS sandbox (on by default).
  --backend auto|rex|tmux
      Terminal backend for a NEW session; decided at session creation and
      persisted on the task (auto picks rex when its server runs, else tmux).
  --fresh
      Start a new pi conversation instead of resuming the previous one.
  --from-review
      Seed the latest review's blocking findings as the next turn in the
      interactive conversation; minor findings ride along, labeled
      non-blocking. Resumes the previous pi conversation unless --fresh.
      Refuses when no review exists, the review is running, or there are no
      blocking findings. execution.recovery.maxReviewFixAttempts is NOT
      enforced here — that cap bounds headless fader retry only.
  --only <n[,n]…> / --ignore <n[,n]…>
      With --from-review, keep or drop findings by their 1-based heading
      position in findings.md (all severities count).
      Mutually exclusive. Minor findings that are not filtered out still
      ride along as optional.

A session from an earlier run keeps its identity: fader start reuses it and
resumes the previous pi conversation. fader detach ends the agent but keeps
the session; fader restart relaunches the agent inside the live session.`,

  spawn: `fader spawn — launch a background agent without an interactive session

Usage:
  fader spawn <slug> --prompt "..." | --prompt-file <path> [options]
  fader spawn --issue <linear-id|url> --profile <name>
            [--param <key>=<value> ...]

Creates the task if needed, then runs Pi headlessly in the task's session.
New tasks fetch their repos' remotes first and fork from current upstreams
(see fader help new); existing tasks are reused as-is. The run streams into
the session pane and is captured on disk. The default
closing has the agent commit and stop; a profile's closing: "pr" pushes
and opens draft pull requests instead — and whether a push is possible at
all depends on the gh tool grant. Workers never see credentials: pushes
authenticate orchestrator-side (per-use 1Password approval). The slug is
optional with --issue: the task id is then derived from the Linear issue's
branch name.

High-risk tasks can run plan-first (--plan): a read-only worker produces a
reviewable plan and stops; fader approve launches the implementation.

Common options:
  --prompt "..."
      The task for the agent, inline.
  --prompt-file <path>
      The task for the agent, read from a file.
  --issue <linear-id|url>
      Resolve a Linear issue before the task exists: the task slug comes
      from the issue's branch name, and the {{issue}}, {{title}},
      {{slug}} and {{linearBranch}} placeholders in the prompt are
      substituted. Unknown placeholders fail the spawn.
  --profile <name>
      Apply a workflow profile from ~/.fader/config.json: repos, prompt,
      custom params, sandbox.allowedHosts, closing instruction, review
      opt-in, plan-first execution, read-only mode, model, thinking.
      Explicit flags win. See docs/workflows.md "Profiles".
  --param <key>=<value>
      Set a custom parameter declared by the profile (repeatable). Missing
      required params fail before launch (with their description); omitted
      optional params use their default. Unknown keys, reserved --issue
      names (issue/title/slug/linearBranch), and --param without --profile
      fail. {{key}} placeholders in the profile prompt/promptFile and
      sandbox.allowedHosts are substituted. Resolved values persist on the
      task, so fader retry/fader approve reuse them automatically.
  --model <id>
      Agent model; overrides the profile's and the config default.
  --thinking <level>
      off|minimal|low|medium|high|xhigh|max; overrides the profile's and
      the config default.
  --review
      Opt into the implementation → review workflow: when the worker
      completes, an agent review launches and fader wait covers both.
  --adversarial
      Run fader challenge automatically after a successful implementation:
      diff-scoped mutation testing plus an adversarial attack/matrix pass
      in disposable detached worktrees. The verdict is recorded on the
      task (broken / weak_tests / survived) for fader status, fader ui and
      fader retry --from-challenge. Profiles may set adversarial: true.
  --plan
      Plan-first execution for high-risk tasks: the worker runs READ-ONLY
      (the sandbox denies writes to the worktree) and produces a concise
      Markdown plan — files to touch, key invariants, edge cases, risk
      notes. The plan is saved to
      ~/.fader/projects/<repo-key>/plans/<task-id>.md and the task stops at
      status awaiting_approval: nothing is committed and no implementation
      starts. Review it with fader plan <slug> [--edit], then implement with
      fader approve <slug>. Profiles may set plan: true; --plan on the command
      line always wins.
  --read-only
      Investigation/audit run with no writes and no commits. The sandbox
      denies writes inside the task worktree(s), the commit/PR closing is
      disabled, and commit/PR conventions are replaced by report
      conventions (prompts.report). The worker's final response is saved
      as a Markdown report at
      ~/.fader/projects/<repo-key>/reports/<task-id>.md; print it with
      fader report <slug>. Profiles may set readOnly: true; --read-only
      implies closing: "none". Cannot be combined with --plan.
  --dry-run
      Resolve everything the spawn would resolve — profile settings merged
      with explicit flags, resolved --param values, the merged
      sandbox.allowedHosts (global + profile), the Linear issue and its
      placeholder substitution, context dirs, and the exact composed
      prompt (conventions + closing instruction, unless --raw) — print a
      summary and the prompt, then exit. Nothing is created: no worktree,
      no branch, no task state, no terminal session.

Advanced options:
  --base <ref>[,<repo>:<ref>…]
      Branch from this ref instead of the repo's default merge target.
  --repos <path>[:<path>…]
      Multi-repo task: colon-separated repo paths, primary first (two or
      more via this flag; a profile may also set a single repo).
  --context <path>[:<path>…]
      Read-only related work directories injected into the prompt;
      replaces the task's context list.
  --raw
      Do not append the conventions document or the closing instruction.
  --sandbox=off
      Disable the OS sandbox (on by default; this is the only escape).
  --backend auto|rex|tmux
      Terminal backend for a NEW session (persisted on the task).
  --fallback-model <id> / --fallback-thinking <level>
      Model used when a worker needs a recovery relaunch with escalation
      (second recovery failure). Overrides execution.recovery in config;
      persisted on the task.
  --monitor=off
      Disable execution monitoring for this worker: no loop/language
      detection, no automatic recovery, no command backstops. Outcomes
      are still recorded. Monitoring is on by default (config:
      execution.monitoring).

Runs are captured under ~/.fader/projects/<primary-repo-key>/workers/
<task-id>/<started-at>/ and classified on completion (completed, failed,
interrupted, unknown) — see docs/execution.md "Run capture". fader retry
re-runs a failed or interrupted run with its original prompt; a completed
run belongs to the task (fader spawn again for a new assignment).

Every headless worker is supervised by a detached process that watches
the run's event stream: it detects loops, unexpected-language drift and
no-progress runs, enforces command and run deadlines, and — when a run
becomes unhealthy — recovers with a fresh session and a checkpoint
(bounded attempts, optional fallback model). See docs/execution.md "Execution
monitoring and recovery"; fader status <slug> shows the run summary.

Workers that hit a genuine ambiguity can call ask_human: the run pauses at
status needs_input until fader answer <slug> "<response>" supplies a decision.
See fader help answer.`,

  plan: `fader plan — print or edit a task's saved plan

Usage:
  fader plan <slug> [--edit]

Prints the Markdown plan a plan-only worker produced (fader spawn --plan):
files to touch, key invariants, edge cases, risk notes. With --edit, opens
it in the user's editor (FADER_EDITOR, VISUAL, or EDITOR; vi as fallback).
Saving your edits changes what fader approve pins to the implementation
worker's prompt — the plan is read fresh at approval time.

Next: fader approve <slug> to implement the (possibly edited) plan.`,

  approve: `fader approve — approve a plan and launch the implementation worker

Usage:
  fader approve <slug>

Transitions a plan-first task (fader spawn --plan) out of awaiting_approval
and spawns the implementation worker with the saved plan pinned to its
prompt: the original task prompt, then the plan's full text, then the
usual conventions and closing instruction. The planning run's model,
thinking level and profile are reused.

Refuses tasks that are not awaiting approval (the planning worker may still
be running — fader status <slug> --deep), plans that were already approved,
and missing or empty plan files. If the launch fails before any resource is
created, the task stays awaiting approval and fader approve can be re-run.`,

  restart: `fader restart — relaunch the agent in its session, resuming its conversation

Usage:
  fader restart <slug> [--sandbox=off] [--fresh]
              [--from-review [--only <n,…> | --ignore <n,…>]]

Relaunches the task's agent inside its EXISTING session — this applies
changes made with fader edit (context dirs). The pi conversation resumes, so
the agent keeps its memory; --fresh starts a new conversation instead.

  --from-review
      Seed the latest review's blocking findings as the next turn (same
      validation and prompt as fader start --from-review). Refuses when no
      review exists, the review is running, or there are no blocking
      findings. The review-fix attempt cap is not enforced for interactive
      sessions (it bounds headless fader retry only).
  --only <n[,n]…> / --ignore <n[,n]…>
      With --from-review, keep or drop findings by their 1-based heading
      position in findings.md (all severities count).
      Mutually exclusive. Minor findings that are not filtered out still
      ride along as optional.`,

  edit: `fader edit — edit a task's inputs (read-only context directories)

Usage:
  fader edit <slug> [--add-context <dir>[:<dir>…]] [--rm-context <dir>…]
            [--context <dir>[:<dir>…]]
  fader edit <slug>            (bare form lists the current context dirs)

Read-only context directories are injected into every agent launch: the
agent can read them but never write. --add-context/--rm-context mutate the
list; --context replaces it entirely.

Changes apply at the NEXT launch — for a live session, run
fader restart <slug> to apply them now.`,

  retry: `fader retry — re-run the last headless worker with its original prompt

Usage:
  fader retry <slug> [--fresh] [--model <id>] [--thinking <level>]
              [--sandbox=off]
            [--from-review [--only <n,…> | --ignore <n,…>]
             | --from-challenge]

Re-runs the task's last headless run with the SAME prompt, recomposed with
the current conventions, context and model — intended for failed or
interrupted runs. The previous pi conversation is resumed so the agent
keeps its memory of partial work (--fresh starts clean). The task's profile
and resolved --param values (including its sandbox.allowedHosts) are reused
automatically. Completed runs belong to the task: use fader spawn for a new
assignment — or, after a review with blocking findings, --from-review.

Options:
  --from-review
      Re-enter the worker with the LATEST review's findings instead of the
      original prompt: every blocking finding must be addressed; minor
      findings ride along, clearly labeled non-blocking (fix only if
      trivial). Resumes the previous pi conversation by default; --fresh
      starts clean. The fix run is itself reviewed again, and each
      --from-review launch counts against a per-task cap —
      execution.recovery.maxReviewFixAttempts in ~/.fader/config.json
      (default 2) — so the review → fix → re-review loop cannot spin
      forever.

  --only <n[,n]…> / --ignore <n[,n]…>
      With --from-review, keep or drop findings by their 1-based heading
      position in findings.md (all severities count).
      Mutually exclusive. Minor findings that are not filtered out still
      ride along as optional.

  --from-challenge
      Re-enter the worker with the LATEST challenge artifacts instead of
      the original prompt: verified failing attack/matrix tests, matrix
      counterexamples, surviving-mutant file:line locations, and the
      reproduction test patch. The worker must fix the implementation and
      harden the weak tests. Refuses when there is no challenge, when the
      verdict is survived (nothing to fix), or when the worker is active.

  --from-review refuses (with the reason) when:
    - the task has no review run,
    - the review is still running or launching,
    - the review wrote no findings file,
    - there are no blocking findings (nothing to fix — fader merge if it
      looks good), or
    - the review-fix attempt cap is reached.

A failed plan-only run (fader spawn --plan) is retried as a PLAN run: the
planning worker re-runs read-only and the task returns to awaiting_approval.
A completed planning run belongs to the task: fader approve <slug> implements
it.`,

  attach: `fader attach — focus the task's session in this terminal or the Rex app

Usage:
  fader attach <slug> [--no-attach]

Rex: focuses the task in the Rex app. tmux: attaches this terminal to the
session. --no-attach focuses the pane without taking over the terminal.`,

  detach: `fader detach — end the agent but keep the session

Usage:
  fader detach <slug>

Ends the agent process; the session (Rex/tmux) and its shell pane stay
alive. A later fader start relaunches the agent in the same session.`,

  stop: `fader stop — end the agent and destroy its session (worktree and task kept)

Usage:
  fader stop <slug>

Ends the agent and destroys the Rex/tmux session. The worktree, branch and
task record are kept — use fader clean to remove those.`,

  status: `fader status — show tasks; --deep also probes live agent state

Usage:
  fader status [slug] [--deep]

Without a slug: all tasks in the current project (or --repo target). With
--deep: checks the live session and agent state and flags stalled or
runaway workers. A single-task view includes captured usage.

Tasks waiting on ask_human show status needs_input, the pending question,
its options and the exact fader answer command. They are listed first in a
banner above the table.`,

  logs: `fader logs — show captured agent output

Usage:
  fader logs <slug> [--lines <n>]

Prints the tail of the agent pane output (default 50 lines). Prefers the
live pane; falls back to the captured event stream — which also works
after the session or worktree is gone.`,

  report: `fader report — print a read-only worker's saved Markdown report

Usage:
  fader report <slug>

Prints the report saved after a fader spawn --read-only run (or a profile
with readOnly: true) completes. The file lives at
~/.fader/projects/<repo-key>/reports/<task-id>.md.

Fails when the task has no saved report: spawn it with --read-only first,
wait for a running read-only worker to finish, or re-run a failed one with
fader retry <slug>.`,

  diff: `fader diff — show commits and uncommitted changes

Usage:
  fader diff <slug> [--stat]

Per repo: the task branch's commits, the committed diff against the
merge-base, and uncommitted changes — everything fader merge would bring
in. --stat shows a summary only. Includes captured token usage.`,

  walkthrough: `fader walkthrough — read the diff in a logical review order

Usage:
  fader walkthrough <slug> [--refresh] [--json] [--width <n>]
            [--diffs=full|summary]
  fader walkthrough <slug> --ask "<question>"

Reads the task's diff against its merge-base — the same scope as fader diff —
and groups it into review steps: core design, policy and domain changes
first; wiring and callers next; tests after that; mechanical edits last.
A read-only Pi pass does the grouping inside the read-only Seatbelt
profile. No files are changed and no commits are created. Each cited file
shows the relevant diff hunks, with git-style colors on a TTY.

The result is cached at
~/.fader/projects/<repo-key>/walkthroughs/<task-id>.json, keyed by the
current HEAD commit SHA. A new commit invalidates it automatically; use
--refresh to regenerate anyway, for example after uncommitted edits.

Options:
  --refresh
      Ignore the cached walkthrough and regenerate it.
  --json
      Print raw JSON: summary, steps, and the diff patches used for context.
  --color
      Use ANSI colors for titles and diff lines even when stdout is a pipe
      (fader ui passes this). NO_COLOR still wins.
  --diffs=full|summary
      full (default) shows the selected diff hunks beside each file.
      summary shows a "[N] ▸ diff: X lines" placeholder instead. fader ui
      uses summary until you press d.
  --expand-diffs=1,3 / --collapse-diffs=2
      Per-diff overrides used by fader ui's d<N> toggle.
  --ask "<question>"
      Answer a reviewer question from the task worktree and diff. The
      answer cites exact file:line locations. This never uses the cache.
  --width <n>
      Wrap the terminal rendering at n columns (fader ui passes its pane
      width).
  --cached
      Print only the cached walkthrough. When none exists or HEAD moved,
      print the prompt to generate one. Used by the fader ui preview.

The walkthrough is review material. Revise the code with your editor or
the task's agent, then regenerate it.`,

  wait: `fader wait — wait for the agent to finish

Usage:
  fader wait <slug> [--timeout <seconds>] [--impl-only]

Blocks until the worker exits. For --review tasks it waits for the
implementation AND the review; --impl-only stops after the implementation.
On timeout it reports how long the worker has been silent. Default
timeout: 1800 seconds.`,

  watch: `fader watch — live monitor with completion notifications

Usage:
  fader watch [slug]

Streams task events and waits for completions; alerts on stalled or
runaway workers; rings the terminal bell and sends a desktop notification
on completion (config notify). A task blocked on ask_human is reported as
needs input (with the question and fader answer hint) and is never treated
as a stall.`,

  cost: `fader cost — token and cost totals across all projects

Usage:
  fader cost

Aggregates token usage and cost from captured worker runs.`,

  retro: `fader retro — surface recurring friction from cleaned-run telemetry

Usage:
  fader retro [--last <n>] [--repo <path>] [--json] [--analyze]

Reads the append-only telemetry ledger (~/.fader/telemetry/runs.jsonl) that
fader clean writes once per cleaned task. The default output is deterministic
and makes no model call: run count, completion/merge/retry rates, median and
total cost, median turns and duration, top monitor warnings and tool calls,
recurring review blocking categories and failure reasons.

Options:
  --last <n>      Most recent n records (default 20).
  --repo <path>   Only records whose primary repo matches this path.
  --json          Print the aggregated metrics as JSON.
  --analyze       Send filtered records and a summary to a read-only Pi
                  worker that clusters recurring friction patterns and
                  proposes 1-3 concrete improvements to fader (tools, prompts,
                  monitor heuristics, workflows). Raw worker-authored
                  prompts, failure reasons and finding titles are excluded,
                  and the host validates the output against allowlists.
                  This sends the selected telemetry to the configured
                  model. Seatbelt profiles, credential brokers, policy.json
                  and DEFAULT_RISK_GUIDELINES are immutable and off-limits:
                  the host discards any output that references them.

Malformed ledger lines are skipped with a warning. The ledger is written
best-effort: a telemetry failure never blocks fader clean.`,

  list: `fader list — list all tasks across all projects

Usage:
  fader list [pattern]      (alias: fader ls)

Optional substring filter on the task id.`,

  ui: `fader ui — interactive dashboard for tasks, previews and actions

Usage:
  fader ui [--repo <path>]

A thin, zero-dependency terminal dashboard and the recommended daily
homebase for Linear-first work. By default it scans all projects like fader
list; --repo scopes it to one project. The task list refreshes every 2
seconds and the selected task's preview refreshes with it. The dashboard
is a pure view/dispatcher: actions invoke the existing fader commands and
never write tasks.json directly.

First run (0 tasks) shows a centered home panel with [n] Start a new
task (Linear issue or prompt) and [h] View all shortcuts. A filter
started with / and matching nothing shows No tasks matching
"<filter>" with [Esc] Clear filter. An active filter is badged in the
task-list header.

Task cards are two lines: a color-coded state pill (RUNNING, PLAN,
BLOCKING, READY, MERGED, ...), then secondary metadata (review status,
challenge verdict when present, cost and duration). Running cards animate
a braille spinner while at least one running task exists.

The preview opens with a contextual CTA strip directly under the tab
divider:
  NEEDS INPUT        [A] Answer
  PLAN READY         [p] Edit plan  [P] Approve & run
  <N> BLOCKING FINDINGS  [f] Fix findings  [3] Review
  CHALLENGE BROKEN   [f] Fix challenge
  WEAK TESTS         [f] Fix challenge
  STALLED/FAILED     [r] Retry  [a] Attach  [c] Clean
  RUNNING            [a] Attach  [s] Stop
  READY TO MERGE     [m] Merge  [w] Walkthrough  [c] Clean
  NEW/STOPPED        [s] Start  [a] Attach  [c] Clean

The footer keeps the scannable core: j/k select, 1-4 tab, n new,
/ filter, a/m/s/r/f/c actions, x challenge, S sync PR, h help and q
quit. CTA-only recommendations (A, p/P, 3, w) join the bar so the accent
highlight is always visible; unavailable keys are dimmed and the updated
HH:MM:SS timestamp stays on the right.

Keys:
  j/k, Up/Down          move task selection
  J/K, PageUp/PageDown  scroll the preview pane
  1/2/3/4, Tab          switch preview tab
                        (Logs, Diff, Review, Walkthrough)
  n                     guided launcher: headless fader spawn (default) or
                        an interactive fader new + fader start; asks for a
                        Linear issue ID/URL or manual slug, profiles from
                        ~/.fader/config.json (with params/descriptions and
                        defaults), inline instructions, and --plan /
                        --review / --adversarial toggles; Esc/Ctrl-C cancels
  /                     live filter on the task slug or repo name;
                        Enter keeps it, Esc clears it
  a                     fader attach <slug>
  m                     fader merge <slug> (confirm in the dashboard)
  s                     start the selected task; stop it when running
  r                     fader retry <slug>
  v                     fader review <slug> --restart; show the Review tab
                        (restarts a running/stuck/finished review)
  f                     fix review findings with a checklist (blocking +
                        minor): j/k move · J/K scroll · space toggle ·
                        a all · enter dispatch · esc cancel; then fader
                        restart/retry --from-review (with --ignore for
                        unchecked findings). When there are no blocking
                        findings but the challenge verdict is broken or
                        weak_tests, f runs fader retry <slug>
                        --from-challenge instead.
  x                     fader challenge <slug>
  S                     fader sync-pr <slug>
  c                     fader clean <slug> (confirm in the dashboard)
  w                     generate/refresh the walkthrough in the preview
  d, d<N>               toggle all / one numbered walkthrough diff
  ?                     ask a cited question (inline prompt)
  A                     fader answer <slug> (inline prompt; needs input)
  p                     fader plan <slug> --edit (awaiting approval only)
  P                     fader approve <slug> (awaiting approval only)
  h                     toggle the centered help overlay (grouped by
                        category); h, Esc or q closes it
  R                     force refresh
  q, Ctrl-C             quit (with help open, q closes help first)

Mouse wheel scrolling works in the preview pane. Clicking a task card
selects it (clicks never dispatch actions). p/P outside awaiting
approval show a status message instead of dispatching. f shows a status
message instead of opening the checklist when the latest review has no
blocking findings and the challenge is not fixable. The checklist lists
blocking and minor findings with their suggested remediation; j/k moves,
J/K scrolls long suggestions, and unchecked findings are passed as
--ignore. At least one blocking finding must stay checked. The launcher,
confirmations and command output all stay inside the dashboard: commands
stream into an in-UI Activity panel (Esc cancels a running command;
Enter or Esc closes a finished one). attach and plan --edit are the
exceptions — they hand the terminal to the session or $EDITOR. A merge
whose policy sets forbidYes also uses the terminal confirmation.`,

  answer: `fader answer — answer a waiting worker's question and resume it

Usage:
  fader answer <slug> "<response>"
  fader answer <slug>

A headless worker can call the ask_human tool when a genuine ambiguity
blocks progress. The task then stops at status needs_input (with the
question persisted in tasks.json), a macOS notification fires (config
notify), and execution-monitor stall timers pause — a blocked question is
not a stalled worker.

Deliver an answer inline, or omit <response> for an interactive prompt (the
model's options are listed as a numbered menu). The answer is written to
the worker's run directory, needs_input is cleared, and the blocked tool
call resumes immediately. fader status, fader watch and fader ui surface waiting
tasks; in fader ui press A to answer the selected task.

Examples:
  fader answer fix-login "Keep the legacy field; add a migration later."
  fader answer fix-login           # interactive prompt, options included
  fader answer fix-login 2         # choose option 2`,

  challenge: `fader challenge — try to break the implementation and its tests

Usage:
  fader challenge <slug> [--focus <area>] [--mode all|attack|mutate]
            [--model <id>] [--thinking <level>]

Runs adversarial verification against the task's current HEAD in a
DISPOSABLE DETACHED worktree. The task's real worktree and branch are never
modified; the ephemeral checkout is always removed, including on error.

Modes:
  all       mutation testing, then the attack/matrix pass (default)
  mutate    deterministic diff-scoped mutation testing only
  attack    adversarial agent only, using existing evidence

Phase 1 — mutation testing (zero-dependency, deterministic):
  Parses the task's diff against its merge-base, picks added/modified
  executable lines in non-test source files, and applies one small
  single-line mutation at a time: ===/!==, >/<=, &&/||, negated if
  conditions, removed early return/throw guards, boolean flips. It runs the
  repo's own test command against each mutant and records killed (tests
  failed), survived (tests still passed — weak assertion or missing test),
  timeout, or error. Mutants are capped by execution.challenge.maxMutants
  (default 25), prioritising security/branching logic.

Phase 2 — attack & matrix (agentic):
  A sandboxed Pi worker reads the same diff (plus surviving mutants) and:
    1. writes targeted failing reproduction tests for authz bypasses,
       cross-tenant leaks, boundary conditions, state corruption and
       unhandled error paths (narrowed by --focus);
    2. writes fast cartesian-product / property tests for pure policies,
       permission checks, validators, parsers and calculations;
    3. runs them with the repo's verification commands.
  The host re-runs every reported failing command. Only commands that
  actually exit non-zero count as verified breaks; other concerns are
  reported separately as unverified.

Options:
  --focus <area>       Prioritise one risk area (e.g. "tenant isolation").
  --mode <mode>        all (default) | attack | mutate.
  --model <id>         Model for the adversarial worker.
  --thinking <level>   Thinking level for the adversarial worker.

Verdict:
  broken       at least one verified failing attack/matrix test
  weak_tests   no verified break, but at least one surviving mutant
  survived     every attack repelled and every mutant killed

Artifacts live under
~/.fader/projects/<repo-key>/challenges/<task-id>/:
  report.md, mutants.json, surviving-mutants.json,
  attack-report.json, reproduction.patch
These are host-owned, redacted, no-follow, 0600; worker scratch dirs are
removed after the run. fader clean removes the challenge tree.

Next after broken/weak_tests: fader retry <slug> --from-challenge

`,

  review: `fader review — show review status and findings; --wait blocks on it

Usage:
  fader review <slug> [--retry | --force | --restart] [--wait] [--timeout <s>]

Shows the implementation → review workflow's status and any findings
(blocking/minor) from the last review run.

  --retry       relaunch a failed review
  --force       launch a review now, bypassing implementation state
  --restart     stop any current review (including one stuck in "running")
                and launch a fresh one from any workflow state
  --wait        block until the review worker exits, then print its
                status, severity counts and findings.md to stdout
  --timeout <s> wait budget for --wait (default 1800, same as fader wait)

--wait works with --force, --retry and an already-running review. Exit
codes with --wait:
  0  review completed without blocking findings
  1  review failed, was interrupted/unknown, timed out, or wrote no
     findings file
  2  review completed with blocking findings`,

  "sync-pr": `fader sync-pr — pull PR review comments and failed CI into a worker

Usage:
  fader sync-pr <slug> [--ci-only | --comments-only] [--fresh] [--dry-run]

Finds the open pull request whose head is the task's branch (fader/<slug>)
using the orchestrator's brokered gh credential, then re-enters the task's
worker with a structured follow-up containing:

  - every UNRESOLVED review thread: file path, line, author and comment
    body;
  - every failed GitHub Actions check run and its failure log, truncated
    per check to keep the prompt within a sensible token budget.

The previous pi conversation is resumed by default, so the agent keeps the
context of the work that produced the PR. --fresh starts a new conversation.

Options:
  --ci-only        pull failed checks only
  --comments-only  pull unresolved review comments only
  --fresh          start a new pi conversation
  --dry-run        print the composed prompt and exit; launch nothing

Refuses when there is no open PR (push/open one first), when gh is not
configured (sandbox.toolGrants.ghToken / FADER_GH_TOKEN), when the task's
worker is active, or when the selected feedback is empty. The follow-up
asks the worker to fix the findings, run tests, commit, and push to the
existing PR branch — it does not open another PR or merge.

Examples:
  fader sync-pr my-feature
  fader sync-pr my-feature --comments-only --fresh
  fader sync-pr my-feature --dry-run`,

  merge: `fader merge — merge the task locally; nothing is ever pushed

Usage:
  fader merge <slug> [--into <ref>] [--yes]

Merges the task's branch into its base (--into overrides the target);
confirmation is required unless --yes is given. Uses git merge when the
target is checked out in the main worktree; otherwise attempts a
fast-forward (git fetch . src:target) for stack-style branches. Every
merge is recorded in a tamper-evident audit log (fader audit).`,

  audit: `fader audit — verify the integrity of the merge audit log

Usage:
  fader audit [--verify]

Reports the merge audit log's state. --verify exits non-zero when the log
fails verification (for scripting).`,

  clean: `fader clean — remove the worktree, branch and task

Usage:
  fader clean <slug> [--yes] [--force]

Removes the task's worktrees, branches, challenge artifacts and its record.
Refuses dirty worktrees unless --force. Stops the task's session if one is
running.`,

  doctor: `fader doctor — diagnose lifecycle problems across all projects

Usage:
  fader doctor [slug] [--fix] [--kill-runners]

Checks task records against reality: missing worktrees, dead sessions,
orphaned state. --fix applies safe repairs only. Also reports orphaned
test-runner processes (jest/vitest left behind by stopped or crashed
agents); --kill-runners terminates those (opt-in — never sessions).
Checks the installed pi version against the tested range (>=1.5.2 <2.0.0)
and prints the install command when pi is missing; --fix never installs
or upgrades pi. Also reports whether the local MITM CA is trusted (needed
by gh-stack and other Go <1.27 tools inside the sandbox).`,

  sandbox: `fader sandbox — manage the machine-local MITM CA

Usage:
  fader sandbox trust [--install | --remove] [--json]

Workers never receive your GitHub token: the gh grant makes the task
gateway terminate TLS for api.github.com/uploads.github.com and inject the
Authorization header server-side. Each task gets a short-lived leaf cert
signed by ONE machine-local CA (~/.fader/tls).

Why trust is needed: gh (Go >= 1.27) reads SSL_CERT_FILE, but gh stack
ships Go 1.26, which on macOS ignores it and asks the platform verifier —
which only trusts keychain anchors. --install adds the local CA as a
user-domain SSL trust root, ONCE per machine. macOS shows an authorization
dialog; no sudo is needed. --remove revokes it. No flags prints status.

The CA private key is mode 0600 and the Seatbelt profile denies workers
reads of ~/.fader/tls. The CA is name-constrained to the two intercepted
GitHub hosts, so a leaked key cannot impersonate arbitrary sites.`,
};

/** Command aliases (`ls` → `list`). */
const ALIASES: Record<string, string> = { ls: "list" };

/** Detailed help for one command, or undefined when there is none. */
export function commandHelp(name: string): string | undefined {
  return COMMAND_HELP[ALIASES[name] ?? name];
}

/** All public command names, in index order (aliases excluded). */
export function knownCommands(): string[] {
  return [
    ...CORE_COMMANDS.map((c) => c.name),
    ...SECTIONS.flatMap((s) => s.commands.map((c) => c.name)),
  ];
}

/** One aligned index row; callers keep summaries short enough for 80 cols. */
function commandRow(command: HelpCommand): string {
  const left = `  fader ${command.name}${command.args ? ` ${command.args}` : ""}`;
  return `${left}${" ".repeat(Math.max(2, 31 - left.length))}${command.summary}`;
}

function renderOverview(): string {
  const more = SECTIONS.map((section) => {
    const rows = section.commands.map(commandRow);
    return `${section.title}\n${rows.join("\n")}`;
  });
  const core = CORE_COMMANDS.map(commandRow);
  return `fader — run multiple AI coding tasks in parallel

Each task gets its own Git worktree, branch and Pi agent session. Run
several at once, watch them work, then review and merge locally. Workers
hold no credentials — pushes require the gh grant, authenticated
orchestrator-side with per-use approval.

Core (start here):
${core.join("\n")}

Quick start
  fader init                              # once: dependencies and config
  fader new my-feature                    # create an isolated task
  fader spawn my-feature --prompt "..."   # or fader start my-feature
  fader watch                             # monitor progress
  fader merge my-feature                  # integrate locally — never pushes

More commands:
${more.join("\n\n")}

Concepts
  task              unit of work: worktree, branch and metadata
  worktree          the task's isolated working directory
  session           persistent terminal env (Rex or tmux) for an agent
  agent             a Pi process running inside a session
  headless worker   an agent launched without an interactive terminal
  context           read-only directories made available to the agent
  profile           named fader spawn defaults (repos, prompt, model)

Global option
  --repo <path>     operate on a project directory from anywhere

State and configuration
  ~/.fader/projects/<repo-key>/tasks.json    task state (source of truth)
  ~/.fader/config.json                       model, thinking, backend, grants
  ~/.fader/telemetry/runs.jsonl              cleaned-run telemetry (fader retro)

Details: fader help <command>  Docs: README.md and docs/ (quickstart, workflows)
`;
}

/** The naked `fader` / `fader --help` entry point. */
export const OVERVIEW_HELP: string = renderOverview();
