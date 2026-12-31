# Execution

How headless workers run, how outcomes are classified, how usage and costs are tracked, and how unhealthy runs are monitored and recovered.

## Run capture and outcome classification

Each headless run is stored outside the worktree. Captures survive `fader clean` and support multi-repo tasks.

```text
~/.fader/projects/<primary-repo-key>/workers/<task-id>/<run-start>/
  monitor.jsonl  Agent-side monitor evidence (worker-writable)
  handoff.md     Model-authored progress report (worker-writable)
  input-*.json   ask_human IPC (worker-writable)

~/.fader/projects/<primary-repo-key>/workers/<task-id>/.trusted/<run-id>/
  run.sh         Generated launcher (supervisor-owned)
  env.sh         Launcher env (supervisor-owned)
  events.jsonl   Raw Pi JSON event stream (supervisor-owned)
  exit-code      Pi's exit code (supervisor-owned)
  execution.json Authoritative execution summary
  checkpoint.json
  subagent-usage.jsonl
  subagents/     Research sub-agent scratch/captures
```

The run dir remains writable by the sandboxed worker because the extension and
`ask_human` need it. Authoritative launch and evidence files live in the
sibling `.trusted` tree, which is outside every worker-writable path. The
supervisor writes temp files there and replaces run-dir mirrors atomically;
reads use `O_NOFOLLOW`, so a worker-created symlink is ignored rather than
followed. Legacy runs without a trusted launcher still read their run-dir
capture, but recovery refuses to reuse worker-writable `run.sh`/`env.sh`.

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
- Interactive `fader start` sessions do not capture the event stream; only the exit code is available.
- A blocked worker is detected through a `fader wait` timeout, not event evidence — though `fader wait` timeouts and `fader status --deep` surface how long a live worker has been silent (see below).

## Usage, cost, and liveness signals

Headless runs capture the full Pi event stream, and every assistant message
in it carries token counts and a provider-reported cost. `fader` aggregates
that evidence per run, per role, and per task:

- `fader diff <slug>` shows a `Usage:` line for the task (implementation and
  review split).
- `fader status <slug>` shows the same in single-task view.
- `fader cost` totals spend across all projects, sorted by cost.

Interactive sessions and runs captured by older pi versions record turns
but no per-message usage. That is reported as `no usage data` — never as
$0.00, because absence of evidence is not zero.

While a worker is running, two live signals are derived from the same
evidence:

- **Stalled** — no writes to `events.jsonl` for 10 minutes (`fader status
  --deep`, `fader watch`, and `fader wait` timeouts report it). A silent worker
  is not always stuck (long tool runs produce no events); the flag means
  "look", not "kill".
- **Runaway** — 8 or more tool errors in the current run of a live worker.
  Tool-error events carry no timestamps, so this is a cumulative count,
  not a per-window rate.

## Telemetry ledger and `fader retro`

`fader clean <slug>` preserves the task's execution evidence before deleting
its state and worktrees: it appends one JSON object per cleaned task to
`~/.fader/telemetry/runs.jsonl` (append-only, next to the merge audit log).
The record is deliberately replay-oriented:

- identity/config: `schemaVersion`, `taskId`, `repo`, `profile`, `model`,
  `thinking`, `createdAt`, `cleanedAt`;
- outcome: `finalStatus`, `merged`, `retryCount`;
- efficiency: `turns`, `durationSeconds`, `tokensIn`, `tokensOut`,
  `estimatedCostUsd`;
- friction: `monitorWarnings` (type → count), `toolCallCounts` (tool →
  count), `reviewSummary` (blocking/minor counts + short blocking titles),
  and a bounded `failureReason`;
- replay seed: `baseCommit`, `mergedCommit` (when merged), `issueId`, and
  the recorded `prompt`.

Fields are omitted when no evidence exists. `prompt`, `failureReason` and
review titles pass through the same secret-redaction helpers as captured
worker logs (GitHub/Linear/OpenAI tokens, Bearer headers, 1Password
references and key/value secrets). Extraction and writing are best-effort:
a failure logs a warning and cleanup proceeds.

`fader retro [--last <n>] [--repo <path>] [--json] [--analyze]` reads that
ledger. Default output is deterministic and model-free: rates, median/total
cost, median turns/duration, and the top monitor warnings, tool calls,
review blocking categories and failure reasons. Malformed lines are skipped
with a warning. `--json` prints the aggregate for scripting.

`--analyze` is additive: the filtered records and aggregate go to a
short-lived Pi process whose tools, extensions, skills, prompt templates,
context files and MCP are all disabled. It is therefore read-only by
construction — it can only reason over the supplied telemetry and return
text. The process still runs under the same Seatbelt + task-gateway sandbox
as a worker (no writable worktree, no tool grants), so analysis does not
become an unsandboxed egress path. `--analyze` necessarily sends the
selected telemetry (already redacted) to the configured model.

The analyzer input is a data-only projection. Raw worker-authored prompts,
failure reasons and finding titles are excluded — a malicious worker can
put instructions there — and replaced by deterministic categories. Its
output must be a JSON object whose targets pass a narrow allowlist. Any
output that mentions or targets sandboxing, Seatbelt, credentials,
`policy.json`, `DEFAULT_RISK_GUIDELINES`, gateways, secret redaction,
keychains or auth files is discarded in full. The prompt asks for the same,
but the host enforces it; a prompt-injected analyzer cannot surface those
recommendations. The analyzer is asked for 1-3 concrete improvements to
fader's tools, prompts, monitor heuristics or workflows.

## Execution monitoring and recovery

Headless workers are supervised by a detached process (spawned with the
worker) that watches the run's event stream and enforces reliability rules
independently of the model. Interactive sessions (`fader start`, `fader
restart`) are never monitored: a human-driven conversation legitimately
spends turns on reading and discussion (no observable change), and the
human owns the kill switch — no recovery, backstops, or run limits apply.
The in-pane worker loads a Pi extension
(`extensions/worker-monitor.ts`) that runs the same detection engine
in-process, where it can intervene directly.

What is monitored (all thresholds configurable in
`~/.fader/config.json` under `execution`):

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
- **Worktree safety** — shell commands that invoke `git stash` in any form
  (`git stash`, `git stash push`, `git stash pop`, `git stash apply`) are
  flagged as convention violations and counted in the run summary. Git
  keeps one stash stack per repository, shared by every worktree, so a
  stash can capture or overwrite another worker's changes. The agent is
  told to make a temporary commit on its task branch instead.

### Model-initiated escalation (ask_human)

A monitored worker can call `ask_human(question, context?, options?)` when a
genuine ambiguity blocks progress. The extension writes the request into the
run dir; the supervisor persists it on the task, flips the status to
`needs_input`, notifies, and PAUSES monitoring timers (`PauseClock`): the
blocked tool call must never look like a stalled command, a no-progress run,
or an exceeded duration limit. Paused time is excluded from run limits and
command backstop windows are restarted on resume. `fader answer <slug>
"<response>"` writes the answer, clears `needsInput`, and resumes the worker;
`fader status`, `fader watch` and `fader ui` (key `A`) surface waiting tasks. See
[Model-initiated escalation](workflows.md#model-initiated-escalation-ask_human).

### TypeScript navigation (LSP)

Monitored headless workers load five native Pi tools from the worker
extension. Interactive `fader start` / `fader restart` sessions get the same
tools from a dedicated `extensions/lsp-tools.ts` extension, which keeps
monitoring out of human-driven chats. Both share one implementation and
back the tools with a single warm `typescript-language-server --stdio`
child per session:

- `lsp_definition(file, line, symbol)` — where the symbol is defined.
- `lsp_references(file, line, symbol)` — workspace references, capped at
  50 results with the total count.
- `lsp_hover(file, line, symbol)` — resolved type signature and JSDoc.
- `lsp_diagnostics(file)` — current TypeScript diagnostics (line,
  severity, message).
- `lsp_symbols(file)` — compact document outline of classes, functions,
  methods and their line ranges.

`file` is relative to the task worktree; `line` is 1-indexed. The tools
locate `symbol` on that line to derive the LSP column, so agents never
need to count columns. Before querying, the file is opened or full-synced
with `textDocument/didOpen` / `didChange`, so hover and diagnostics reflect
recent edits. The child starts on the first LSP call, runs in the task
worktree under the existing sandbox, and is terminated cleanly on session
shutdown. If `typescript-language-server` is not installed or the worktree
has no `tsconfig.json`, the tool returns a clear message and the worker
continues with grep/read.

The tool definitions carry a system-prompt guideline telling the agent to
prefer `lsp_*` over grep for TypeScript navigation. Interactive sessions
and new headless runs pick this up on their next launch; an already running
session must be restarted to load the extension.

### Read-only research sub-agents (subagent_research)

A headless worker can delegate broad codebase archaeology to a short-lived
read-only sub-agent with `subagent_research(question, scope?)`. The child
runs in the same worktree with its own context window and its own Pi
process, so the intermediate reads, greps and history spelunking never
enter the parent conversation.

- **Read-only by construction** — the detached supervisor (outside the
  worker sandbox, because Seatbelt forbids nested `sandbox-exec`) launches
  the child under a dedicated Seatbelt profile: the worktree is explicitly
  write-denied, it has no writable git metadata, and its tool set is limited
  to `read`, `grep`, `find`, `ls` and `bash`. It cannot commit, push, stash
  or modify the task branch. It gets the same cross-task read isolation and
  global `.env*` deny as the parent.
- **Bounded** — each call has a hard `maxDurationSeconds` deadline
  (SIGTERM, then SIGKILL) and a per-run call budget. The tool is sequential,
  so parallel model calls cannot race the budget.
- **No recursion** — the child starts with `--no-extensions` (and a
  `FADER_SUBAGENT_DEPTH` guard), so `subagent_research` is not available
  inside a sub-agent.
- **Cited answers** — the child is instructed to return a concise answer
  (under ~30 lines) with exact `file:line` citations and symbol names.
- **Attributed cost** — the child's provider-reported token usage and
  estimated cost are appended to the parent run's trusted
  `subagent-usage.jsonl`; `fader cost`, `fader diff`, `fader status`, execution
  summaries and the estimated-cost budget include delegated work. Child
  scratch, profiles, auth copies and raw events also live in the trusted
  tree, never in the worker-writable run dir.

The tool is available whether or not execution monitoring is enabled. It
requires the task gateway (the worker must be sandboxed), because the child
also runs under Seatbelt. Configure it under `execution.subagent`:

```jsonc
{
  "execution": {
    "subagent": {
      "model": "z-ai/glm-5.3-flash",  // fast/cheap; null/absent → the task's model
      "maxDurationSeconds": 120,
      "maxCallsPerRun": 5
    }
  }
}
```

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
`fader spawn --fallback-model`); if the fallback also fails (or attempts
are exhausted), the worker stops and the task is flagged
INTERVENTION REQUIRED (`fader status` shows it; `fader watch` notifies).

Every run records an execution summary in the authoritative
`.trusted/<run-id>/execution.json` (with a best-effort run-dir mirror):
model, provider, turns, tool calls, command timeouts, recoveries,
escalations, language anomalies, loop detections, convention
deviations, token usage, estimated cost and final status.
`fader status <slug>` shows the concise form. Estimated cost comes from
provider-reported usage in the captured stream — it is an estimate, not
billing data.

```jsonc
// ~/.fader/config.json — execution block (all optional, shown with defaults)
{
  "execution": {
    "monitoring": { "enabled": true, "thresholds": { "identicalToolCallWarn": 3 } },
    "recovery": { "enabled": true, "maxAttempts": 1, "fallbackModel": null, "maxReviewFixAttempts": 2 },
    "language": { "enabled": true, "expectedLanguage": "en" },
    "process": { "commandTimeoutSeconds": 600, "terminationGraceSeconds": 5, "cleanupTimeoutSeconds": 10 },
    "limits": { "maxDurationMinutes": null, "maxEstimatedCostUsd": null },
    "subagent": { "model": null, "maxDurationSeconds": 120, "maxCallsPerRun": 5 },
    "challenge": {
      "maxMutants": 25,
      "mutantTimeoutSeconds": 120,
      "attackTimeoutSeconds": 900
      // "testCommand": "npm run test:unit"
    }
  }
}
```

`fader spawn --monitor=off` disables monitoring for one worker (outcomes
are still recorded). Recovery metadata lives on the task record
(`execution.recoveries` etc.) — `fader doctor` never mutates it.

Worker completion triggers a terminal bell and a macOS notification from
`fader watch`, `fader wait`, and the review supervisor (reviews only — watch
and wait already cover implementation). Set `"notify": false` in
`~/.fader/config.json` to disable both channels.

## Retrying failed workers

`fader retry <slug>` re-runs the implementation worker with the prompt
recorded at spawn time, recomposed fresh: current commit conventions,
current context dirs, current model defaults. The task's profile and
resolved `--param` values (including its per-profile
`sandbox.allowedHosts`) are reused automatically. When the previous run
did not complete, the worker RESUMES the previous pi conversation — the
agent remembers its partial work, which matches the worktree state it
left behind. `--fresh` starts a clean conversation instead.

Retry is for recovery: it refuses merged tasks, active workers, tasks
whose review is running, and completed runs — with two explicit
exceptions. `--from-review` re-enters a completed run to address the
latest review's blocking findings, bounded by
`execution.recovery.maxReviewFixAttempts` (default 2). `--from-challenge`
re-enters with the verified breaks or surviving mutants found by
`fader challenge`. Prompts are recorded since this feature; older runs are
named in the error with the `fader spawn` command to re-issue.

Headless `fader spawn` applies the same resume rule on its own: spawning onto
a task whose last run failed resumes the conversation; spawning onto a
task whose last run completed starts fresh.
