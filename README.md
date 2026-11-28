# dev — composable developer orchestration

A local-first CLI for isolated AI coding tasks. Each task gets a Git worktree, a terminal session (Rex or tmux), and a Pi agent backed by OpenRouter.

Workers commit by default. Merges require human approval and stay local: `dev merge` never pushes. Workers can push when the `gh` tool grant is enabled and the token allows writes — or when you prompt an interactive agent to; what a worker can never do is read the token. Pushes use SSH through the audited sandbox gateway and require per-use 1Password approval.

**New here?** Follow the [Quickstart](docs/quickstart.md) to install dependencies, set up credentials, and run a first smoke test.

## Architecture

```text
dev CLI (zero runtime dependencies)
 ├── Git worktrees       → task isolation
 ├── Terminal backend    → Rex or tmux (src/lib/backends/)
 └── Pi                  → agent runtime (src/lib/pi.ts + worker extension)
      └── OpenRouter     → z-ai/glm-5.3-flash, thinking=max by default
```

- **Terminal backends:** All terminal operations use the interface in `src/lib/backends/types.ts`. Rex and tmux are adapters. The backend is selected at task creation (`--backend` or `terminal.backend` in config). `auto` selects Rex when its server is running, otherwise tmux. The choice is stored on the task and reused by later commands.
- **Agent runtime:** Pi is isolated in `src/lib/pi.ts`, making it replaceable.
- **Task state:** `~/.dev/projects/<repo-key>/tasks.json` is the source of truth. Terminal sessions are not.
- **Runtime:** Node.js 26+ runs TypeScript directly. There is no build step or runtime dependency.
- **Credentials:** Workers do not hold credentials. Network access and pushes go through orchestrator-side services. Merges require human approval.

## Install

```sh
cd dev-orchestrator
npm install
npm link
```

Requirements: Node.js 26+, Git, `pi` on `PATH`, and `OPENROUTER_API_KEY` in your login shell or a Pi-stored credential.

At session creation, either the Rex server or tmux must be available. tmux starts on first use; it does not need a server.

## Commands

`dev --help` gives a one-screen overview (concepts, quick start, command index); `dev help <command>` — or `dev <command> --help` — prints full options and behaviour for one command. The reference below mirrors that detailed level:

```text
Create
  dev new <slug> [--base <ref>[,<repo>:<ref>…]] [--dry-run] [--repos a:b]
      Create worktree(s), branch(es) named dev/<slug>, and a task.

  dev spawn [slug] --prompt "..." | --prompt-file <path> [--issue <linear-id>]
      [--profile <name>] [--base <ref>] [--model <id>] [--thinking <level>] [--raw]
      [--context <path>] [--repos a:b] [--sandbox=off] [--review]
      [--backend auto|rex|tmux]
      Create the task if needed and start a headless worker. --issue resolves
      a Linear issue (slug from its branch name, prompt placeholders);
      --profile applies a named workflow profile from ~/.dev/config.json.

  dev retry <slug> [--fresh] [--model <id>] [--thinking <level>] [--sandbox=off]
      Re-run the last headless worker with its ORIGINAL prompt, recomposed
      with current conventions/context/model. Resumes the previous pi
      conversation when the last run did not complete; --fresh starts clean.

Sessions
  dev start <slug> [--model <id>] [--thinking <level>] [--review] [--sandbox=off]
      [--backend auto|rex|tmux]
      Start an interactive Pi session.
  dev attach <slug> [--no-attach]
      Focus the task. Rex: focus in the app. tmux: take over this terminal;
      --no-attach focuses the pane without attaching.
  dev detach <slug>       End the agent but keep the session.
  dev stop <slug>         End the agent and destroy the session.

Observe
  dev status [slug] [--deep]
      Show tasks; --deep also checks live state and flags stalled or
      runaway workers; single-task view includes captured usage.
  dev logs <slug> [--lines <n>]
      Show captured output from the agent pane.
  dev diff <slug> [--stat]
      Show commits and working-tree changes (plus captured usage).
  dev wait <slug> [--timeout <s>] [--impl-only]
      Wait for the worker, or for implementation and review. On timeout,
      reports how long the worker has been silent.
  dev watch [slug]
      Monitor task completion and session changes. Notifies on completion
      (bell + macOS notification) and alerts on stalled/runaway workers.
  dev cost
      Token/cost totals across all projects, from captured run evidence.
  dev list [pattern]
      List tasks across projects; optional substring filter.

Review and merge
  dev review <slug> [--retry] [--force]
      Show review status and findings. --retry restarts a failed review;
      --force starts one regardless of implementation state.
  dev merge <slug> [--into <ref>] [--yes]
      Merge locally. Confirmation is required unless --yes is used.
  dev audit [--verify]
      Verify the merge audit log.

Maintain
  dev clean <slug> [--yes] [--force]
      Remove the worktree, branch, and task.
  dev doctor [slug] [--fix]
      Diagnose lifecycle problems; --fix applies safe repairs.
```

Use `--repo <path>` to target a project from anywhere:

```sh
dev --repo ~/projects/core status
```

### Typical workflow

```sh
dev new fix-login
dev start fix-login
dev status fix-login --deep
dev diff fix-login
dev merge fix-login
dev clean fix-login
```

`dev detach` ends the agent but keeps the session and shell pane. A later `dev start` relaunches the agent in that session.

`dev merge` uses `git merge` when the target is checked out in the main worktree. Otherwise, it attempts a fast-forward with `git fetch . src:target`, which supports stack-style branches. Non-fast-forward merges into branches that are not checked out are refused with instructions.

`dev clean` refuses dirty worktrees unless `--force` is used. It deletes the branch and stops the task's session if one is running.

## Headless workers

`dev spawn` runs Pi in JSON mode, streams events into the pane, and exits when the run finishes. The default closing instruction asks the worker to commit with `git add -A && git commit` and stop; a profile's `closing: "pr"` pushes and opens draft pull requests instead. Whether a worker can push at all depends on the `gh` tool grant and the token's write access — workers never see credentials; pushes authenticate orchestrator-side.

Workers branch from the default merge target, or from `--base` when supplied.

```sh
dev spawn fix-login --prompt-file prompts/login.md

# Each worker gets its own worktree, branch, and session.
dev spawn bug-1 --prompt "Fix the off-by-one in quota.ts and add a test."
dev spawn bug-2 --prompt "Fix the stale cache in user.ts."

dev status --deep
dev wait bug-1
dev diff bug-1
dev merge bug-1 --yes
```

Workers can be merged independently when their changes do not overlap.

### Profiles

A profile is a named workflow preset in `~/.dev/config.json` that turns a
repeatable headless flow into one command:

```sh
dev spawn --issue acme-123 --profile bug-fix
```

```jsonc
// ~/.dev/config.json (profile shown with all fields; every field is
// optional and explicit CLI flags win over profile values)
{
  "profiles": {
    "bug-fix": {
      "repos": ["~/projects/core", "~/projects/web-app"],
      "promptFile": "~/.dev/profiles/bug-fix.md",
      "closing": "pr",
      "review": false,
      "model": "z-ai/glm-5.3-flash",
      "thinking": "max"
    }
  }
}
```

| Field | Meaning |
|---|---|
| `repos` | Repo paths, primary first — equivalent to `--repos a:b`. Also works with a single repo (then no cwd repo is needed). |
| `prompt` / `promptFile` | Prompt template; exactly one. `promptFile` is read fresh on every spawn. |
| `closing` | Closing instruction appended after the conventions document: `commit` (default) commits and stops; `pr` commits, pushes and opens **draft** pull requests; `none` omits the closing (the profile's prompt handles closure itself). |
| `review` | Opt into the implementation → review workflow (like `--review`). |
| `model` / `thinking` | Defaults for tasks spawned with this profile. |

`--issue <linear-id>` resolves a Linear issue with the host's `linear` CLI
before the task exists: the task slug comes from the issue's **branch name**
(what "copy branch name" yields — so PRs still auto-link to the issue), and
the prompt template gets these placeholders substituted:

| Placeholder | Value |
|---|---|
| `{{issue}}` | Canonical identifier (e.g. `ACME-123`) |
| `{{title}}` | Issue title |
| `{{slug}}` | Derived task slug |
| `{{linearBranch}}` | Linear's own branch name |

Unknown placeholders fail the spawn — typos in a prompt that runs headless
must not silently change meaning. A slug passed explicitly always wins over
the issue-derived one. The resolved identifier is stored on the task record.

The issue lookup, the prompt, and the closing instruction are complementary:
the profile's prompt file drives the WORK (look up the bug via the `linear`
CLI — the sandbox grants workers brokered linear access — fix it, then update
the Linear issue with a summary comment; treat that last step as best-effort
and never fail the run over it), while `closing` handles the publish step.
The `pr` closing requires the `gh` tool grant (push + api.github.com via the
sandbox gateway); the draft state is deliberate — marking a PR ready for
review is a human decision.

### Run capture and outcome classification

Each headless run is stored outside the worktree. Captures survive `dev clean` and support multi-repo tasks.

```text
~/.dev/projects/<primary-repo-key>/workers/<task-id>/<run-start>/
  events.jsonl   Raw Pi JSON event stream
  exit-code      Pi's exit code
  run.sh         Generated launcher
```

The event stream is parsed on demand using Pi 1.5.2 semantics.

| Outcome | Evidence |
|---|---|
| `completed` | Final `turn_end` has `stopReason: "stop"`, `agent_settled.aborted` is false, and exit code is 0 |
| `interrupted` | `stopReason: "aborted"` or `agent_settled.aborted: true` |
| `failed` | `stopReason: "error"` (including Pi's `errorMessage`) or `"length"` (truncated) |
| `unknown` | Evidence is missing or contradictory: no `turn_end`, non-zero exit despite apparent completion, or empty/corrupt capture |

The terminal `stopReason` is authoritative. Pi can exit 0 with `agent_settled.aborted: false` after a failure, such as a provider 400 response. Exit codes and settled flags alone are not enough to determine the outcome.

Tool-level `isError` values are counted in `toolErrorCount` but do not affect classification. Malformed lines, incomplete final lines, and unknown event types are tolerated and counted.

Limitations:

- Classification happens on demand, not live.
- A worker killed between events is classified as `unknown`.
- Interactive `dev start` sessions do not capture the event stream; only the exit code is available.
- A blocked worker is detected through a `dev wait` timeout, not event evidence — though `dev wait` timeouts and `dev status --deep` surface how long a live worker has been silent (see below).

## Usage, cost, and liveness signals

Headless runs capture the full Pi event stream, and every assistant message
in it carries token counts and a provider-reported cost. `dev` aggregates
that evidence per run, per role, and per task:

- `dev diff <slug>` shows a `Usage:` line for the task (implementation and
  review split).
- `dev status <slug>` shows the same in single-task view.
- `dev cost` totals spend across all projects, sorted by cost.

Interactive sessions and runs captured by older pi versions record turns
but no per-message usage. That is reported as `no usage data` — never as
$0.00, because absence of evidence is not zero.

While a worker is running, two live signals are derived from the same
evidence:

- **Stalled** — no writes to `events.jsonl` for 10 minutes (`dev status
  --deep`, `dev watch`, and `dev wait` timeouts report it). A silent worker
  is not always stuck (long tool runs produce no events); the flag means
  "look", not "kill".
- **Runaway** — 8 or more tool errors in the current run of a live worker.
  Tool-error events carry no timestamps, so this is a cumulative count,
  not a per-window rate.

## Execution monitoring and recovery

Headless workers are supervised by a detached process (spawned with the
worker) that watches the run's event stream and enforces reliability rules
independently of the model. The in-pane worker loads a Pi extension
(`extensions/worker-monitor.ts`) that runs the same detection engine
in-process, where it can intervene directly.

What is monitored (all thresholds configurable in
`~/.dev/config.json` under `execution`):

- **Loops** — repeated identical tool calls (warn at 3, recover at 5),
  repeated identical failing commands, repeated edits of the same file
  without any verification between. Read-only inspection is never a loop.
- **No progress** — turns without observable change (first-time file
  reads, first-time successful commands, successful edits, test outcomes
  count as progress; more text does not). A progress report is requested
  at 5 turns (its answer is kept as a handoff); recovery triggers at 8.
- **Language drift** — assistant prose substantially in an unexpected
  language (default: anything non-Latin for `en`). Tool calls proposed by
  a drifted response are blocked and one correction is requested;
  persistent drift (2 messages) triggers recovery. Source code, terminal
  output and legitimate multilingual content are never flagged — only
  assistant prose is scanned, with code/URLs/paths stripped first.
- **Repository conventions** — package.json scripts, the package manager
  (lockfiles), Makefile targets and AGENTS.md are discovered at session
  start. Direct runner invocations that bypass an established script
  (`npx jest` when `npm test` exists) are noted once, then blocked when
  repeated. Direct invocations are legal when the repo defines no
  wrapping script.

What the harness enforces OUTSIDE the agent (never model-dependent):

- **Command deadlines** — every bash command the worker runs is executed
  by a supervised executor in its own process group. The agent's timeout
  is advisory (honored when shorter, capped when longer); the harness
  deadline is authoritative. A stalled command tree is terminated
  SIGTERM → SIGKILL with bounded cleanup; survivors are reported, never
  hidden. A supervisor backstop kills stalled command subtrees the
  extension cannot see (per-pid, never the agent process itself).
- **Run limits** — optional max duration and estimated-cost budget per
  run; exceeding either stops the worker and flags intervention.

Recovery (bounded by `execution.recovery.maxAttempts`, default 1):

When a run becomes unhealthy (persistent loop, persistent language drift,
no-progress threshold, agent-side recovery markers), the supervisor
stops the worker, verifies its process tree is gone, writes a
checkpoint (`checkpoint.json` — observed evidence + live git state; a
model-authored `handoff.md` when one was captured), and relaunches a
FRESH pi conversation in the same session with a recovery prompt that
instructs the agent to inspect the existing diff first and continue from
current state. Worktrees and branches are never reset, cleaned or
discarded. Recovery runs live inside the original run directory so the
prepared sandbox stays valid.

If a recovery run fails again, the ladder escalates to the fallback
model (`execution.recovery.fallbackModel`, or per-task
`dev spawn --fallback-model`); if the fallback also fails (or attempts
are exhausted), the worker stops and the task is flagged
INTERVENTION REQUIRED (`dev status` shows it; `dev watch` notifies).

Every run records an execution summary (`execution.json` in the run
dir): model, provider, turns, tool calls, command timeouts, recoveries,
escalations, language anomalies, loop detections, convention
deviations, token usage, estimated cost and final status.
`dev status <slug>` shows the concise form. Estimated cost comes from
provider-reported usage in the captured stream — it is an estimate, not
billing data.

```jsonc
// ~/.dev/config.json — execution block (all optional, shown with defaults)
{
  "execution": {
    "monitoring": { "enabled": true, "thresholds": { "identicalToolCallWarn": 3 } },
    "recovery": { "enabled": true, "maxAttempts": 1, "fallbackModel": null },
    "language": { "enabled": true, "expectedLanguage": "en" },
    "process": { "commandTimeoutSeconds": 600, "terminationGraceSeconds": 5, "cleanupTimeoutSeconds": 10 },
    "limits": { "maxDurationMinutes": null, "maxEstimatedCostUsd": null }
  }
}
```

`dev spawn --monitor=off` disables monitoring for one worker (outcomes
are still recorded). Recovery metadata lives on the task record
(`execution.recoveries` etc.) — `dev doctor` never mutates it.

Worker completion triggers a terminal bell and a macOS notification from
`dev watch`, `dev wait`, and the review supervisor (reviews only — watch
and wait already cover implementation). Set `"notify": false` in
`~/.dev/config.json` to disable both channels.

## Retrying failed workers

`dev retry <slug>` re-runs the implementation worker with the prompt
recorded at spawn time, recomposed fresh: current commit conventions,
current context dirs, current model defaults. When the previous run did
not complete, the worker RESUMES the previous pi conversation — the agent
remembers its partial work, which matches the worktree state it left
behind. `--fresh` starts a clean conversation instead.

Retry is for recovery: it refuses completed runs (use `dev spawn` for new
work), merged tasks, active workers, and tasks whose review is running.
Prompts are recorded since this feature; older runs are named in the error
with the `dev spawn` command to re-issue.

Headless `dev spawn` applies the same resume rule on its own: spawning onto
a task whose last run failed resumes the conversation; spawning onto a
task whose last run completed starts fresh.

## Review workflow

Use `--review` with `dev spawn` or `dev start` to run implementation followed by automated review.

- Review starts only when implementation is classified as `completed`. For `spawn`, that is when the worker exits; for `start`, it is when you exit Pi.
- A detached supervisor launches the reviewer. An atomic compare-and-swap under the state lock prevents duplicate launches after repeated events, restarts, or `dev doctor --fix`.
- Failed, interrupted, and unknown implementation runs are not reviewed.
- The reviewer gets a frozen snapshot of each repo: committed state plus copies of uncommitted and untracked files as they were at launch. It can run read-only checks such as tests and typechecks, but can only modify `findings.md`.
- Findings use one section per issue: `### [blocking | minor | info] <title>`. Cross-repo inconsistencies are blocking.
- Findings are stored at `~/.dev/reviews/<task-id>/<run-start>/findings.md`. `dev review <slug>` shows the stage, status, and severity counts.
- Review workers use the sandbox but receive no tool grants, gateway MITM, broker access, or tokens.
- Failed reviews stay failed. Use `dev review <slug> --retry` to retry, or `--force` to start a review regardless of implementation state.
- `dev wait` waits for both implementation and review unless `--impl-only` is supplied.

Set `requireReview: true` in `~/.dev/policy.json` to prevent merges without a completed review workflow.

## Context dirs (read-only reference material)

Give agents read-only reference to code outside the task's worktrees — a
sibling change they depend on, API docs, generated schemas:

```sh
dev start fix-login --context ~/projects/core.worktrees/fix-api:~/docs/api
dev edit fix-login --add-context ~/projects/core.worktrees/fix-api-2
dev edit fix-login                # list
dev edit fix-login --rm-context ~/docs/api
```

Context dirs are injected as a system-prompt appendix (READ-only reference —
agents must not modify anything there; top-level `.env*` files inside them
are unreadable to agents, same as in worktrees) and persist on the task
record. Headless workers get the same note in their prompt.

To apply `dev edit` changes to a live session:

```sh
dev restart fix-login
```

`dev restart` relaunches the agent pane in the SAME session and RESUMES the
pi conversation — the chat survives (pi sessions are files; restart copies
the session file into the new run's agent dir when sandboxing is on). Use
`dev stop` + `dev start` only when you want a deliberately fresh
conversation.

## Multiple repositories

Task state is stored per repo. Use the global `--repo` flag to target a project.

### One agent across several repos

Pass a colon-separated `--repos` list, with the primary repo first. One agent works through the repos in order and receives a workspace map and per-repo commit instructions.

```sh
dev spawn fix-login --repos ~/projects/core:~/projects/web-app \
  --prompt-file prompts/login.md

dev wait fix-login
dev diff fix-login
dev merge fix-login --yes
dev clean fix-login --yes
```

The first repo is where the agent starts and the first one merged. Put dependencies first (for example, `core` before `web-app`).

All repos are validated before any worktrees are created. In an interactive session, Pi occupies the right half of the window; the left half contains one unsandboxed shell pane per repo. Seatbelt applies only to the agent pane.

#### Per-repo base refs

In a multi-repo task a stacked branch often exists in only one repo. Scope a `--base` ref to a repo by its directory basename; repos without a match keep their default merge target:

```sh
dev new acme-1234-move-totals-to-sql \
  --repos ~/projects/core:~/projects/web-app \
  --base core:dev/acme-1200-update-dashboard-values
```

Comma-separate entries to scope several repos (`--base core:dev/x,web-app:dev/y`). Every repo's resolved base is validated before any worktree is created — an invalid ref fails atomically with a per-repo report instead of leaving earlier worktrees half-created with no task record for `dev clean` to find.

#### Adopting existing branches

`dev new` adopts an existing `dev/<slug>` branch instead of failing: a missing worktree is checked out from the branch, and a worktree already at the standard path is registered as-is. The recorded diff base is the explicit `--base` when given, otherwise the merge base with the default merge target (pass `--base` explicitly for stacked branches). Re-running `dev new` for an already-registered task reports it instead of erroring. This also recovers partial multi-repo runs: an orphan branch in one repo is adopted while missing branches are created fresh in the others.

Merges run sequentially and stop on the first failure. If the second repo conflicts, the first remains merged and the conflict must be resolved manually. If a worker fails partway through, earlier repos may be committed while later ones are incomplete. `dev diff` shows each repo's state.

### Independent workers in separate repos

Create one task per repo. `--repo` selects the project where the task lives; it does not accept a list. Use `--context` to give a worker read-only access to another task's worktree through its prompt.

```sh
# Task 1: fix-api in core. Its worktree is ~/projects/core.worktrees/fix-api.
dev --repo ~/projects/core spawn fix-api --prompt-file prompts/api.md

# Task 2: fix-ui in web-app. --context adds the other worktree path to the
# prompt as a read-only reference. This worker can read API shapes but cannot
# modify the core worktree.
dev --repo ~/projects/web-app spawn fix-ui --prompt-file prompts/ui.md \
  --context ~/projects/core.worktrees/fix-api
```

Run the first task before the second so the referenced worktree exists. Review, merge, and clean each task separately.

If a worker needs to build against an unreleased sibling (for example, with `npm install file:~/projects/core.worktrees/fix-api`), put the setup instructions in its prompt. It can install the dependency in its own worktree without modifying the other repo.

Commands such as `dev diff`, `dev merge`, and `dev start` search all project state directories for a task. If a slug is ambiguous, specify `--repo`.

## Configuration and persistence

Task state lives in `~/.dev/projects/<repo-key>/tasks.json` (schema v5). `<repo-key>` is `<repo-name>-<hash8>`, based on the repo root. Delete a project's state directory to remove its task history.

### Commit and PR conventions

Configure orchestrator-owned prompts in `~/.dev/config.json`:

```json
{
  "prompts": {
    "commit": "...",
    "pullRequest": "..."
  }
}
```

Each configured key replaces its built-in section. Unset keys use the defaults in `lib/conventions.ts`:

- Commit subjects are imperative, at most 50 characters, with no Conventional Commit prefix.
- Bodies wrap at 72 characters and explain why rather than restating the diff.
- Commits include `Refs: <task id>` and no tool or AI footers.
- PR descriptions lead with why and use `## Why`, `## What`, `## Testing`, `## Risk`, and `## Notes`.
- `## Testing` records what CI cannot show: significant test changes (new, changed, or deleted coverage and why) and manual verification outside the CI suites — never a tally of which suites ran, since CI already shows green/red.
- `## Risk` is the audit trail for the risk assessment and the review decision: the verdict ("Human review required" or "No human review needed") first, then the substance — impact, affected state and systems, blast radius, reversibility, and uncertainty. The full rules live in the Risk assessment guidelines section of the conventions document, which is always appended — config overrides replace the commit/PR style sections only, never the risk assessment. Trading (trade orders, rebalancing, any change to portfolio state), authentication/authorization (including any change to access rights on a resource), and data migrations always require human review; schema-only changes are not data migrations but are still assessed.

Repository `AGENTS.md` instructions take precedence when they specify a different format.

### State-file safety

State updates use a lock and atomic writes:

- Every read-modify-write uses `tasks.json.lock`, created with exclusive file creation. State is re-read while holding the lock, which is released in `finally`.
- Lock acquisition times out after five seconds and reports the lock path. Locks held by dead processes or older than 30 seconds are removed automatically.
- Corrupt state files produce an error with the path and a recovery command. They are never treated as empty or overwritten.
- Schema migrations run eagerly and create timestamped `.vN-*.bak` backups. Unsupported future versions cause an error.
- Writes use a temporary file, `fsync`, and atomic rename. On failure, the previous file remains intact and temporary files and locks are cleaned up.

Optional defaults in `~/.dev/config.json`:

```json
{
  "defaultModel": "z-ai/glm-5.3-flash",
  "defaultThinking": "max",
  "notify": true
}
```

`notify` controls the completion bell + macOS notification (default on).

## Approval policy, audit, and sandbox

The default policy is permissive. Configure stricter merge rules in `~/.dev/policy.json`:

```json
{
  "requireReview": true,
  "forbidYes": true
}
```

- `requireReview` blocks merges without a completed review workflow.
- `forbidYes` blocks `dev merge --yes` and requires interactive confirmation.

### Merge audit

Each successful `dev merge` appends a signed, hash-chained entry to `~/.dev/audit/merges.jsonl`. Run `dev audit --verify` to verify the log.

The signing key is stored at `~/.dev/audit/key`. This protects against casual tampering, not an attacker with full access to the user account.

### Network sandbox

Workers run under macOS Seatbelt by default. Use `--sandbox=off` to disable it.

All network traffic goes through a task-scoped localhost proxy. Unknown destinations trigger a macOS approval dialog:

- **Allow for this run** — allow in memory for the current run.
- **Always (this task)** — save the decision in task state.
- **Always (all tasks)** — add the host to `sandbox.allowedHosts` in `config.json`.
- **Deny** — block the connection.

The gateway displays the dialog outside the worker sandbox. If there is no response within 60 seconds, the connection is denied. A denied host is not prompted for again during that run.

Decisions are recorded in `net-log.jsonl`, including cases where no approval UI is available during manual gateway runs.

For HTTPS CONNECT, the dialog sees only the host and port. The request path stays inside the encrypted tunnel.

### Keychain isolation

The Seatbelt profile blocks reads of keychain databases and access to the `securityd` XPC service. File-read restrictions alone are insufficient because keychain access can use Mach RPC.

Credential helpers such as `osxkeychain` therefore cannot read or store secrets from the worker. Allowing a host such as `github.com` does not expose credentials in the login keychain. TLS through the gateway is unaffected.

### Tool grants

Tool grants are configured in `~/.dev/config.json` and are enabled by default. Workers receive capability pointers, not credentials; secrets stay in orchestrator-side services.

```json
{
  "sandbox": {
    "toolGrants": {
      "gh": true,
      "linear": true,
      "onePasswordSigning": true,
      "ghToken": "op://Dev/GitHub/orchestrator-pat",
      "linearToken": "op://Dev/Linear/orchestrator-key"
    }
  }
}
```

- **`gh`** — The task gateway terminates TLS for `api.github.com` and `uploads.github.com` using a per-run CA with a two-day expiry, then adds the real `Authorization` header server-side. Workers receive a dummy `GH_TOKEN`; the PAT never enters worker memory. The public CA certificate is stored in the run directory and trusted through `SSL_CERT_FILE`. The leaf key is passed to the gateway over a one-time stdin handshake, never to disk or the environment.

  Each run gets a private `GH_CONFIG_DIR` because the host `~/.config/gh` is inaccessible inside the sandbox. GitHub HTTPS remotes are redirected to SSH, and a per-run SSH config routes connections through the gateway's CONNECT proxy. Connections are logged. Host keys are pinned from the host's `known_hosts`; unpinnable hosts are rejected.

  SSH authentication uses the 1Password agent socket through `IdentityAgent`, with per-use approval. No `~/.ssh` files or `SSH_AUTH_SOCK` are exposed.

  The token comes from `DEV_GH_TOKEN` or `ghToken` (an op-read reference or literal; references are preferred). There is no fallback to `gh auth token`, which would expose the user's full CLI token to a compromised worker. Without a token, `gh` runs unauthenticated. SSH pushes can still work when the grant and agent socket are available.

- **`linear`** — `LINEAR_GRAPHQL_ENDPOINT` points the CLI to a localhost credential broker. The broker forwards requests to `api.linear.app` with the real key; the worker receives a dummy `LINEAR_API_KEY`. A per-run `XDG_CONFIG_HOME` avoids startup failures caused by the inaccessible host `credentials.toml`. Forwarded calls are logged in `net-log.jsonl`. The key comes from `DEV_LINEAR_API_KEY` or `linearToken`.

- **`onePasswordSigning`** — Allows access only to the 1Password agent socket, enabling `op-ssh-sign` commit signing without exposing the private key. Signing and SSH authentication follow the user's 1Password approval settings.

A compromised worker can still make GitHub or Linear calls through the gateway or broker. That access is required by the granted tools. It cannot extract credentials for offline use or use them outside the sandbox. Access can be revoked at the gateway or broker.

Secrets are resolved by the orchestrator and passed to those services over a one-time stdin handshake. Workers see only dummy tokens, port numbers, and certificate paths.

Review workers receive no grants, brokers, MITM gateway, or dummy tokens. The sandbox also blocks reads of Linear's plaintext credentials at `~/.config/linear/credentials.toml`.

### Log redaction

Worker event logs (`events.jsonl`) and gateway audit logs (`net-log.jsonl`) redact common secret patterns, including API keys, tokens, passwords, and private keys. Redaction limits exposure; it does not replace the network gateway.

## Lifecycle recovery

Before creating backend resources, `dev` records the task as `starting` and saves each resource ID as it is created. This allows recovery after a crash during startup.

`dev doctor` compares task state (schema v5) with backend sessions and worker event history. It checks each task against its configured backend: Rex tasks require the Rex server; tmux tasks require tmux on `PATH`.

It reports:

- Tasks marked running or starting whose session is gone. `--fix` resets them to `stopped` and records worker outcomes where available.
- Workers whose event logs show completion or failure while the task still says running. `--fix` updates the task.
- Tasks stuck in `starting` without a session. `--fix` resets them to `new` so they can be retried.
- Missing or incomplete worker logs. Report only; there is no outcome evidence to repair.
- Orphan `dev-*` sessions on either backend. Report only; inspection and kill commands are printed, but sessions are never killed automatically.
- Corrupt state files. Report only, with recovery instructions.

Backend unavailability is reported separately and is not treated as evidence that sessions are missing. Failed process inspection is treated as unknown, not stopped.

`--fix` never changes worktrees or branches, never mutates merged tasks, and does not repair ambiguous cases.

## Event-driven lifecycle

`dev wait` and `dev watch` use backend process-wait support and workspace events.

- **Process wait:** One wait per running worker blocks until its child process exits. It is safe to attach late, so completion cannot be missed. Rex uses `rex wait`; tmux polls `pane_dead` on dead-but-persisted panes (`remain-on-exit`). `dev wait` classifies outcomes from the worker's Pi event log; the backend exit code is secondary evidence.
- **Workspace events:** `rex events --json` reports session creation and destruction, not child-process exits. It does not determine worker completion. tmux has no event stream; when no running task uses Rex, `dev watch` polls state every two seconds.

`dev watch` combines these signals and reports completion and session changes while filtering unrelated events. Rex reconnects use a 1–10 second backoff; failed waiters restart after five seconds.

State updates are idempotent. Event processing is rate-limited to one reseed every five seconds because Rex emits frequent events.

The watcher runs in the foreground; there is no daemon. `dev status` and `dev wait` work without it.

## Testing

The lifecycle is tested manually in a scratch repo:

```sh
mkdir -p /tmp/dev-test && cd /tmp/dev-test
git init -q -b main && git commit -q --allow-empty -m init

dev new smoke --dry-run
dev new smoke && dev list
dev start smoke
dev status smoke --deep
dev logs smoke --lines 10

# In the agent pane, ask Pi to create a file.
dev diff smoke --stat
dev merge smoke --yes
dev stop smoke && dev clean smoke --yes
git log --oneline
```

Test detach/relaunch and stack merges:

```sh
dev start smoke && dev detach smoke && dev start smoke

git branch parent main
dev new t2 --base parent
# After committing in t2's worktree:
dev merge t2 --into parent --yes
```

Cleanup:

```sh
dev stop <slug>
dev clean <slug> --yes
rm -rf /tmp/dev-test /tmp/dev-test.worktrees
rm -rf ~/.dev/projects/dev-test-*
```

Run the typecheck:

```sh
npm run typecheck
```

### Zsh completion

Add this to `~/.zshrc` after `compinit`:

```sh
source ~/dev-orchestrator/completions/dev.zsh
```

Commands, flags, and task slugs (with status) complete on Tab. Slugs come from `dev __slugs`, a fast listing across projects sorted by most recent. Corrupt state files are skipped.

## Known limitations

- Rex is preview software. Its adapter is in `src/lib/backends/rex.ts`; tmux uses `src/lib/backends/tmux.ts` and the same interface. Pure tmux command builders are unit-tested.
- `dev logs` captures the pane with `rex capture` or `tmux capture-pane`. Output can be lossy for full-screen TUIs and is limited by the backend's scrollback buffer.
- Selecting a session in the Rex app requires Remote Control in Settings. `rex focus` works without it. With tmux, `dev attach` focuses the pane inside tmux; use `tmux attach -t dev-<slug>` to attach a terminal.
- Worktrees do not include untracked files such as `.env` or `node_modules`. Install dependencies in each worktree before building or testing. Developers can copy `.env` files into worktrees to start services, but the sandbox prevents agents from reading them. Agents test against services started by developers, not the environment values.
- Available OpenRouter models depend on the API key's access.
