# dev — composable developer orchestration

Local-first CLI for running isolated AI coding tasks: one git worktree + one
terminal-backend session (Rex or tmux) + one interactive
[Pi](https://github.com/earendil-works/pi-coding-agent) agent per task, backed
by OpenRouter. Merging is human-approved and local
(`dev merge` never pushes); workers commit their output by default. Workers
*can* push when the `gh` tool grant is on — but only over SSH through the
audited sandbox gateway, with per-use 1Password approval on your screen.

## Architecture

```
dev CLI (this repo, zero runtime deps)
 ├── git worktrees   → isolation (sibling dir: ../<repo>.worktrees/<slug>)
 ├── terminal backend → rex (GUI app) or tmux, behind one interface
 │                     (src/lib/backends/ — zellij evaluated, skipped)
 └── Pi (TUI/JSON)   → agent runtime (swappable)
       └── OpenRouter (z-ai/glm-5.3-flash, thinking max by default)
```

Principles:

1. The orchestrator is independent of the multiplexer — every backend call
   goes through one interface in `src/lib/backends/types.ts` with adapters
   `backends/rex.ts` and `backends/tmux.ts`. The backend is chosen at
   session creation (`dev start` / `dev spawn`, `--backend` flag or
   `terminal.backend` in config, default `auto`: rex if its server is up,
   else tmux) and persisted per task — later commands never re-detect.
2. Agent runtimes are replaceable — Pi is built in `src/lib/pi.ts`.
3. Task state lives in `~/.dev/projects/<repo-key>/tasks.json` (global, keyed
   per repo). The multiplexer is never the source of truth.
4. Existing CLIs over reinvented functionality. Node ≥26 runs TypeScript
   natively, so there is no build step and no runtime dependencies.
5. Human approval gates every merge; worker egress and pushes go through
   orchestrator-side services that hold the credentials, never the worker.

## Install

```sh
cd dev-orchestrator
npm install
npm link          # puts `dev` on your PATH
```

Requirements: Node ≥26, git, `pi` on PATH, and `OPENROUTER_API_KEY` in your
login shell env (or a Pi-stored credential). One backend must be available at
session creation: the Rex server, or tmux (no server needed — it boots on
first use).

## Commands

```
Create:
dev new <slug> [--base <ref>] [--dry-run] [--repos a:b]
                                            Worktree(s) + branch(es) dev/<slug> + task
dev spawn <slug> --prompt "..." | --prompt-file <path>
                 [--base <ref>] [--model <id>] [--thinking <level>] [--raw]
                 [--context <path>] [--repos a:b] [--sandbox=off] [--review]
                 [--backend auto|rex|tmux]   Create (if needed) + fire-and-forget headless worker

Session:
dev start <slug> [--model <id>] [--thinking <level>] [--review] [--sandbox=off]
                 [--backend auto|rex|tmux]   Session + interactive Pi agent
dev attach <slug> [--no-attach]             Focus the task (Rex app); tmux: take over this
                                            terminal (--no-attach focuses only)
dev detach <slug>                           End agent, keep the session
dev stop <slug>                             End agent + destroy session

Observe:
dev status [slug] [--deep]                  Task table; --deep probes live state
dev logs <slug> [--lines <n>]               Tail the agent pane
dev diff <slug> [--stat]                    Review commits + working-tree changes
dev wait <slug> [--timeout <s>] [--impl-only]
                                            Block until the worker exits (whole
                                            --review workflow unless --impl-only)
dev watch [slug]                            Live monitor: completion + session structure
dev list [pattern]                          All tasks, all projects (substring filter)

Review & merge:
dev review <slug> [--retry] [--force]       Show review status + findings; --retry
                                            relaunches a failed review; --force
                                            launches now, bypassing impl state
dev merge <slug> [--into <ref>] [--yes]     Local merge (confirmation required)
dev audit [--verify]                        Verify the tamper-evident merge audit log

Maintain:
dev clean <slug> [--yes] [--force]          Remove worktree + branch + task
dev doctor [slug] [--fix]                   Diagnose lifecycle problems (all projects);
                                            --fix applies safe repairs only
```

Global flag: `--repo <path>` targets a project from anywhere
(`dev --repo ~/projects/core status`).

Typical loop:

```sh
dev new fix-login            # sandbox + task
dev start fix-login          # agent + shell side-by-side in one window
dev status fix-login --deep  # check on it
dev diff fix-login           # review what it did
dev merge fix-login          # approve + local merge
dev clean fix-login          # dispose of the sandbox
```

Notes:

- `dev detach` keeps the session (shell tab) alive; a later `dev start`
  relaunches the agent in that same session.
- `dev merge` uses a real `git merge` when the target is checked out in your
  main worktree, and a fast-forward (`git fetch . src:target`) when it isn't
  (e.g. gh-stack parent branches). Non-fast-forward merges into a branch you
  don't have checked out are refused with instructions.
- `dev clean` refuses dirty worktrees (`--force` overrides) and deletes the
  branch; it also kills the task's session if one is alive.

## Headless workers

`dev spawn` runs pi in JSON mode (one run, streaming activity into the pane,
exits when done) and appends a commit instruction to the prompt (`git add -A
&& git commit`, no push) unless `--raw` is given, so output arrives already
committed. Workers branch from the default merge target, or `--base` for
stack-style flows. Concurrent workers merge cleanly when their changes don't
overlap.

```sh
dev spawn fix-login --prompt-file prompts/login.md
# or several at once — each gets its own worktree + branch + session:
dev spawn bug-1 --prompt "Fix the off-by-one in quota.ts, add a test."
dev spawn bug-2 --prompt "Fix the stale cache in user.ts."

dev status --deep        # AGENT column shows running / exit N / outcome
dev wait bug-1           # block until it exits
dev diff bug-1 && dev merge bug-1 --yes
```

### Run capture and outcome classification

Each spawn records a durable run outside the worktree (survives `dev clean`,
works for multi-repo tasks):

```
~/.dev/projects/<primary-repo-key>/workers/<task-id>/<run-start>/
├── events.jsonl   # raw Pi JSON event stream, byte-for-byte
├── exit-code      # pi's own exit code (pipeline cannot mask it)
└── run.sh         # generated launcher: pi --mode json … | tee events.jsonl
```

The stream is parsed on demand and classified (pi 1.5.2 semantics):

| Outcome | Requires |
|---|---|
| `completed` | last `turn_end` stopReason `"stop"` + `agent_settled{aborted:false}` + exit code 0 |
| `interrupted` | stopReason `"aborted"` or `settled.aborted:true` (aborts win over everything) |
| `failed` | stopReason `"error"` (with pi's `errorMessage`) or `"length"` (truncated) |
| `unknown` | missing/contradictory evidence — no `turn_end`, exit≠0 despite "completed" events, empty/corrupt capture |

Key fact: pi can **exit 0 with `agent_settled{aborted:false}` on a total
failure** (e.g. a 400 from the provider) — so exit codes and settled flags
are reported but never trusted alone; the terminal `stopReason` is the
authoritative signal. Tool-level `isError` is counted (`toolErrorCount`),
never classifying. Malformed lines, partial final lines, and unknown future
event types are tolerated and counted, never fatal.

Known limitations: classification parses on demand (no live streaming yet);
a worker killed between events classifies as `unknown`; interactive `dev
start` sessions capture nothing (exit code only); "blocked" workers are only
visible via `dev wait` timeouts, not event evidence.

## Review workflow (`--review`)

`dev spawn --review` / `dev start --review` opt a task into an
implementation → review workflow:

- When the implementation outcome is a trustworthy `completed` (from the
  classifier — for `dev spawn` when the worker exits, for `dev start` after
  you exit pi), a detached supervisor launches a **review worker**
  automatically. Launch is gated by an atomic compare-and-swap under the
  state lock — duplicate events, restarted supervisors, and `dev doctor
  --fix` cannot double-launch. Failed/interrupted/unknown impl outcomes
  never trigger review.
- The reviewer gets one **frozen snapshot per repo** (committed state plus a
  copy of uncommitted/untracked files at launch time), a prompt with the diff
  commands and review rules, and writes `findings.md` — one `### [blocking |
  minor | info] <title>` section per finding, cross-repo inconsistencies are
  blocking. It may run read-only commands (tests, typechecks) but may not
  modify anything but the findings file.
- Findings land in `~/.dev/reviews/<task-id>/<run-start>/findings.md`;
  `dev review <slug>` shows stage, status, and severity counts.
- Review workers are sandboxed like workers but receive **no tool grants**
  (no gateway MITM, no broker, no tokens).
- A failed review stays failed; retry explicitly with `dev review <slug>
  --retry`. `--force` launches a review now, bypassing implementation state.
- `dev wait` drives the whole workflow (impl → review) unless `--impl-only`.

With `requireReview: true` in `~/.dev/policy.json` (below), `dev merge`
refuses tasks without a completed review workflow.

## Multiple repos

State is keyed per repo, but every command accepts the global `--repo` flag.

### One agent across several repos (recommended)

Give one task a *workspace* of several worktrees with `--repos`
(colon-separated, primary first). One agent works through them sequentially;
its prompt gets a workspace map and per-repo commit instructions:

```sh
dev spawn fix-login --repos ~/projects/core:~/projects/web-app \
  --prompt-file prompts/login.md

dev wait fix-login
dev diff fix-login            # per-repo sections
dev merge fix-login --yes     # one gate, merges each repo in listed order
dev clean fix-login --yes     # tears down both worktrees + session
```

Order matters: the first repo is where the agent starts and the first one
merged — put the dependency upstream (core before web-app).

- All repos are validated before any worktree is created.
- Interactive start layout: Pi at 50% (full height, right); the other half
  stacks a plain shell pane per repo worktree. Shells are unsandboxed — the
  seatbelt wraps only the agent pane.
- Merge is sequential and stop-on-failure: if repo 2 conflicts, repo 1 stays
  merged and you resolve repo 2 by hand. A worker failing halfway leaves
  repo 1 committed and repo 2 partial — `dev diff` shows where it stopped.

### Independent workers per repo (alternative)

Two independent tasks, one per repo — no shared task, no `--repos`. Each
spawn creates its own task (spawn auto-creates). The **global `--repo` flag**
(singular — it targets which project's state the task lives in, same flag as
`dev --repo <path> status`) picks the repo; it does not list repos.

```sh
# Task 1: `fix-api` in core — its worktree becomes
# ~/projects/core.worktrees/fix-api
dev --repo ~/projects/core spawn fix-api --prompt-file prompts/api.md

# Task 2: `fix-ui` in web-app. --context (a spawn flag) injects the OTHER
# repo's worktree path into the prompt as read-only reference — the UI
# worker can read the API shapes but never modify them.
dev --repo ~/projects/web-app spawn fix-ui --prompt-file prompts/ui.md \
  --context ~/projects/core.worktrees/fix-api
```

Run task 1 first: task 2's `--context` needs task 1's worktree to exist.
Review, merge, and clean each task separately (`dev merge fix-api`,
`dev merge fix-ui`).

For dependencies that must build against the unreleased sibling (e.g.
`npm install file:~/projects/core.worktrees/fix-api`), put those instructions
in the prompt file — the worker can do it inside its own worktree without
touching the other repo.

Task records resolve globally: `dev diff/merge/start` find a task from any
repo by scanning `~/.dev/projects/` (ambiguous slugs error with a `--repo`
hint).

## Configuration & persistence

Task state lives at `~/.dev/projects/<repo-key>/tasks.json` (schema v4),
where `<repo-key>` is `<repo-name>-<hash8>` of the repo root. Delete a
project's state directory to forget it.

- **Commit & PR conventions** (orchestrator-owned; both interactive and
  headless agents get the same document — interactive via
  `--append-system-prompt`, headless in the prompt):
  ```json
  { "prompts": { "commit": "...", "pullRequest": "..." } }
  ```
  Setting a key replaces that built-in section entirely; unset keys use the
  built-in defaults (lib/conventions.ts): imperative subjects ≤50 chars, no
  Conventional-Commit prefixes, body wrapped at 72 explaining WHY (not a
  diff restatement), `Refs: <task id>` footer, no tool/AI footers; PR
  descriptions lead with WHY (## Why / ## What / ## Testing / ## Notes).
  Repository AGENTS.md still wins where it defines a different format — a
  repo's history is the repo's.
- **Single-writer lock**: every read-modify-write holds `tasks.json.lock`
  (O_EXCL create, atomic on POSIX), re-reads state inside the lock, releases
  in a `finally`. Bounded wait (5s) then an actionable error naming the lock
  path. Stale locks (dead holder PID or >30s old) are broken automatically.
- **Corruption is loud**: a corrupt state file throws an error with the path
  and a recovery command (`mv … .corrupt-$(date +%s)`); it is never silently
  treated as empty and never modified by failed reads.
- **Schema evolution**: explicit version field; migrations run eagerly with
  a timestamped `.vN-*.bak` backup. Unsupported future versions error out
  instead of guessing.
- **Write atomicity**: tmp file + `fsync` + atomic rename; on failure the
  previous file is untouched and no tmp/lock residue remains.

`~/.dev/config.json` (optional):

```json
{ "defaultModel": "z-ai/glm-5.3-flash", "defaultThinking": "max" }
```

## Approval policy, audit, and sandbox

The default is intentionally permissive, but you can harden merge decisions
and network egress.

### Approval policy (`~/.dev/policy.json`)

```json
{ "requireReview": true, "forbidYes": true }
```

`requireReview` blocks `dev merge` unless the task has a completed review
workflow. `forbidYes` blocks merges made with `--yes`, forcing an
interactive confirmation.

### Tamper-evident merge audit

Every successful `dev merge` appends a hash-chained, signed entry to
`~/.dev/audit/merges.jsonl`. Verify with `dev audit --verify`. The signing
key lives at `~/.dev/audit/key`; it protects against casual tampering, not
an attacker with full user access.

### Sandbox egress gateway

Workers run under Seatbelt by default (`--sandbox=off` escapes). All network
traffic is forced through a task-scoped localhost proxy. Unknown
destinations trigger a macOS approval dialog with four choices: *Allow for
this run* (in-memory), *Always (this task)* (persisted in task state),
*Always (all tasks)* (appended to `config.json` `sandbox.allowedHosts`), or
*Deny* (fail closed). The dialog runs in the gateway process, outside the
worker sandbox; no answer within 60s denies, and a denied host is not
re-prompted for the rest of the run. Decisions (including "no approval
surface available" for manual gateway runs) are recorded in `net-log.jsonl`.
HTTPS CONNECT tunnels expose only host:port to the dialog — the path is
inside the encrypted tunnel by design.

### Workers cannot touch the keychain

The Seatbelt profile denies the `securityd` XPC service (`mach-lookup`), on
top of file-read denies for the keychain databases — without the `securityd`
deny, keychain access worked inside the sandbox despite the file denies (mach
RPC bypasses file-read rules). Credential helpers (e.g. git's `osxkeychain`)
can neither read nor store secrets; granting a host like `github.com` does
not expose the token in your login keychain. TLS through the gateway is
unaffected.

### Tool grants — zero-secret workers

`~/.dev/config.json`, all default **on**. Workers hold no credentials at
all — only capability pointers; secrets live in orchestrator-side services:

```json
{ "sandbox": { "toolGrants": { "gh": true, "linear": true, "onePasswordSigning": true,
    "ghToken": "op://Dev/GitHub/orchestrator-pat", "linearToken": "op://Dev/Linear/orchestrator-key" } } }
```

- `gh` — the task gateway **TLS-terminates `api.github.com` and
  `uploads.github.com`** with a per-run task CA (2-day expiry) and rewrites
  the `Authorization` header server-side; workers send a dummy `GH_TOKEN`,
  so the real PAT never enters worker memory. The CA cert (public) lands in
  the run dir, trusted via `SSL_CERT_FILE`; the leaf key reaches the gateway
  via a one-time stdin handshake — never disk, never env. Workers also get a
  per-run `GH_CONFIG_DIR` because the host `~/.config/gh` is file-read
  denied and gh must boot from a private dir. **Git push/fetch**: env config
  redirects `https://github.com/` remotes to SSH (`url.<ssh>:..insteadOf`),
  and a per-run `ssh.config` (`core.sshCommand`) routes that SSH through the
  **gateway's CONNECT proxy** — no direct egress hole, every connection in
  the net-log, host keys pinned per-run from the host's `known_hosts`
  (fail closed when unpinable). SSH auth goes through the 1Password agent
  socket via `IdentityAgent` (per-use approval on your screen — consider a
  dedicated key for agent pushes). No `~/.ssh` reads, no `SSH_AUTH_SOCK`.
  Token source: `DEV_GH_TOKEN` or the `ghToken` ref (op-read or literal;
  prefer refs). No fallback to `gh auth token` — that would put your full
  CLI token within reach of worker compromise. No token configured → gh runs
  unauthenticated + a note tells you how; ssh pushes still work (gated on
  the grant + agent socket, not the token).
- `linear` — the linear CLI's `LINEAR_GRAPHQL_ENDPOINT` override points
  workers at a localhost **credential broker** that forwards GraphQL to
  `api.linear.app` with the real key attached server-side; workers send a
  dummy `LINEAR_API_KEY`. A per-run `XDG_CONFIG_HOME` keeps the
  denied-but-existing host `credentials.toml` from breaking CLI startup. The
  broker audits every forwarded call to `net-log.jsonl`. Key source:
  `DEV_LINEAR_API_KEY` or the `linearToken` ref.
- `onePasswordSigning` — the profile allows connecting to exactly the
  1Password agent socket, so `op-ssh-sign` commit signing works (the
  private key never leaves 1Password; every sign goes through your
  1Password approval setting). The same socket allow covers SSH auth for
  `gh`-grant pushes.

A compromised worker can still *use* the broker/gateway to make Linear and
GitHub API calls — that is inherent (the work requires them). What it cannot
do is steal a credential for offline replay or use outside the sandbox;
revocation is immediate at the gateway/broker. Secrets are resolved
orchestrator-side and handed to the gateway/broker over a one-time stdin
handshake; the worker only ever sees dummies, port numbers, and cert paths.
Review workers never receive any of this (no grants → no MITM, no broker, no
dummy tokens). The linear CLI's own plaintext credentials
(`~/.config/linear/credentials.toml`) are file-read denied in the sandbox.

### Log redaction

Captured worker events (`events.jsonl`) and gateway audit logs
(`net-log.jsonl`) are run through secret-pattern redaction (API keys,
tokens, passwords, private keys). This reduces the blast radius if an agent
reads a credential, but it is not a substitute for the egress gateway.

## Testing

Unit-free by design; the test surface is the live lifecycle. Use a scratch
repo (`/tmp/dev-test`) so nothing real is touched:

```sh
mkdir -p /tmp/dev-test && cd /tmp/dev-test
git init -q -b main && git commit -q --allow-empty -m init

dev new smoke --dry-run                 # 1. plan only, no side effects
dev new smoke && dev list               # 2. worktree + task recorded
dev start smoke                         # 3. Rex session + pi TUI appears
dev status smoke --deep                 # 4. running/alive/running
dev logs smoke --lines 10               # 5. TUI captured

# talk to the agent in the Rex pane; ask it to create a file, then:
dev diff smoke --stat                   # 6. review
dev merge smoke --yes                   # 7. local merge
dev stop smoke && dev clean smoke --yes # 8. teardown
git log --oneline                       # merged locally; push yourself
```

Detachment/relaunch and stack merges:

```sh
dev start smoke && dev detach smoke && dev start smoke   # relaunch in-session
git branch parent main && dev new t2 --base parent
# commit in t2's worktree, then:
dev merge t2 --into parent --yes         # fast-forward, no checkout
```

Cleanup after testing: `dev stop <slug>` + `dev clean <slug> --yes`, then
`rm -rf /tmp/dev-test /tmp/dev-test.worktrees` and
`rm -rf ~/.dev/projects/dev-test-*`.

Typecheck: `npm run typecheck`.

### Zsh completion

Task slugs (with status), commands, and flags complete on TAB:

```sh
# add to ~/.zshrc (after compinit):
source ~/dev-orchestrator/completions/dev.zsh
```

Slugs come from a hidden fast listing (`dev __slugs` — all projects, sorted
most-recent-first; corrupt state files are skipped, never fatal).

## Lifecycle reconciliation

Launches persist a `starting` status before creating backend resources and
each resource id as soon as it exists, so crashes during startup leave
recoverable records instead of unexplained orphans.

`dev doctor` compares every project's task state (schema v5) against actual
backend sessions and worker event history, probing each task's own backend
(rex tasks need the rex server; tmux tasks just need tmux on PATH). It
reports:

- tasks marked running/starting whose session is gone (`--fix` resets to a
  neutral `stopped`; worker-event outcomes are recorded)
- workers whose event log proves completion/failure while the task still
  says running (`--fix`)
- tasks stuck in `starting` with no session (`--fix` resets to `new` so a
  retry works)
- missing or incomplete worker logs (report-only — no outcome evidence)
- orphan `dev-*` sessions on either backend (report-only: inspect/kill
  commands printed, **never killed automatically**)
- corrupt state files (report-only, with recovery instructions)

Backend unavailability is reported distinctly — it is never treated as
evidence that sessions are missing — and a failed process inspection is
treated as unknown, never as "stopped". Worktrees and branches are never
touched by `--fix`; merged tasks are never mutated; ambiguous evidence is
reported, never repaired.

## Event-driven lifecycle (`dev wait`, `dev watch`)

Two primitives, each covering what the other can't:

- **backend wait** (one per running worker): blocks until the worker's child
  process exits and returns its exit status, idempotent on late attach — a
  missed event is structurally impossible. rex implements this server-side
  (`rex wait`); tmux polls `pane_dead` on dead-but-persisted panes
  (`remain-on-exit`), which gives the same guarantee. Classification still
  comes from the worker's Pi event log (the exit code is a second copy,
  never the authority).
- **`rex events --json`** (one listener, server-wide): workspace *structure*
  signals (sessions created/destroyed). No event fires on child-process
  exit, so events never decide completion. tmux has no stream — watch polls
  state every 2s when rex isn't backing any running task.

`dev watch` combines them: completion transitions printed as they happen,
session create/destroy announced, noise filtered. Reconnects use backoff
(1s→10s); failed waiters respawn after a 5s cooldown; all state updates are
idempotent; event processing is rate-limited (reseeding at most once per 5s,
because rex emits high event volume). Foreground only: no daemon. `dev
status` and `dev wait` work unchanged without any watcher.

## Known limitations

- rex is preview software; all rex calls go through `src/lib/backends/rex.ts`
  so version drift lands in one file. tmux lives in `backends/tmux.ts` with
  the same contract (pure command builders are unit-tested).
- `dev logs` is screen-scraping (`rex capture` / `tmux capture-pane`): lossy
  for full-screen TUIs and capped by the multiplexer's scrollback ring.
- `session.select` in the Rex app needs Remote Control enabled in the app's
  Settings; `rex focus` works without it. Under tmux, `dev attach` focuses
  the pane inside tmux; use `tmux attach -t dev-<slug>` to attach a terminal.
- Worktrees don't inherit untracked files (`.env`, node_modules) — install
  dependencies inside a worktree before asking the agent to build/test.
  `.env` copies are for DEVELOPERS only (start services from the worktree);
  the sandbox denies agents read access to them — agents run tests against
  services the developers start, never against the env values themselves.
- OpenRouter model listing depends on what your key may use.
