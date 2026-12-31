# Architecture

How `fader` is built: the components, where task state lives, the terminal backends, and the lifecycle machinery that keeps everything recoverable.

## Components

```text
fader CLI (zero runtime dependencies)
 ├── Git worktrees       → task isolation
 ├── Terminal backend    → Rex or tmux (src/lib/backends/)
 └── Pi                  → agent runtime (src/lib/pi.ts + worker extension)
      └── OpenRouter     → z-ai/glm-5.3-flash, thinking=max by default
```

- **Terminal backends:** All terminal operations use the interface in `src/lib/backends/types.ts`. Rex and tmux are adapters. The backend is selected at task creation (`--backend` or `terminal.backend` in config). `auto` selects Rex when its server is running, otherwise tmux. The choice is stored on the task and reused by later commands.
- **Agent runtime:** Pi is isolated in `src/lib/pi.ts`, making it replaceable.
- **LSP tools:** headless workers load `lsp_definition`, `lsp_references`, `lsp_hover`, `lsp_diagnostics`, and `lsp_symbols` from the worker extension (`extensions/worker-monitor.ts`); interactive `fader start` / `fader restart` sessions load them from a dedicated extension (`extensions/lsp-tools.ts`) so monitoring stays out of human-driven chats. One `typescript-language-server --stdio` child is started lazily per session in the task worktree, inherits the existing Seatbelt sandbox, and is stopped on session shutdown. The client lives in `src/lib/lsp/`; a missing binary or `tsconfig.json` returns a readable message instead of failing the session. The same worker extension also provides `ask_human` escalation (`fader answer` resumes the blocked call) and bounded, read-only `subagent_research` sub-agents.
- **Worktree population:** New task branches fork after a best-effort fetch of each repo's remotes; a local base branch behind its remote-tracking counterpart resolves to `<remote>/<ref>`, while unpushed local commits still win. Root-level `.env*` files are copied automatically from the main repo into each new worktree and refreshed before each launch (developers only — the sandbox denies agent reads; see [Security](security.md)); copies are excluded from staging. Untracked files such as `node_modules` are not included by default. `worktree.cloneDirs` in `~/.fader/config.json` lists untracked directories (usually `node_modules`) that are APFS-cloned into each new worktree with `cp -c -R` — copy-on-write, near-zero cost, no data duplication. Cloning is best-effort: entries must be relative paths inside the repo root, env-protected paths are never cloned, and a failed clone (cross-volume, non-APFS) warns without failing task creation. Profiles override the list per named profile (`profiles.<name>.cloneDirs`).
- **Task state:** `~/.fader/projects/<repo-key>/tasks.json` is the source of truth. Terminal sessions are not.
- **Dashboard:** `fader ui` is a zero-dependency terminal dashboard over `tasks.json` and existing `fader` commands. It is a pure view/dispatcher and never mutates state directly.
- **Runtime:** Node.js 26+ runs TypeScript directly. There is no build step or runtime dependency.
- **Credentials:** Workers do not hold credentials. Network access and pushes go through orchestrator-side services. Merges require human approval. See [Security](security.md).

## Task state and persistence

Task state lives in `~/.fader/projects/<repo-key>/tasks.json` (schema v5). `<repo-key>` is `<repo-name>-<hash8>`, based on the repo root. Per-project artifact directories sit alongside it: `plans/` (plan-first execution), `reports/` (read-only workers), `walkthroughs/` (cached review tours), and `challenges/` (adversarial verification). Cleaned runs append one redacted record to the append-only telemetry ledger `~/.fader/telemetry/runs.jsonl`, which `fader retro` reads. Delete a project's state directory to remove its task history.

### State-file safety

State updates use a lock and atomic writes:

- Every read-modify-write uses `tasks.json.lock`, created with exclusive file creation. State is re-read while holding the lock, which is released in `finally`.
- Lock acquisition times out after five seconds and reports the lock path. Locks held by dead processes or older than 30 seconds are removed automatically.
- Corrupt state files produce an error with the path and a recovery command. They are never treated as empty or overwritten.
- Schema migrations run eagerly and create timestamped `.vN-*.bak` backups. Unsupported future versions cause an error.
- Writes use a temporary file, `fsync`, and atomic rename. On failure, the previous file remains intact and temporary files and locks are cleaned up.

## Event-driven lifecycle

`fader wait` and `fader watch` use backend process-wait support and workspace events.

- **Process wait:** One wait per running worker blocks until its child process exits. It is safe to attach late, so completion cannot be missed. Rex uses `rex wait`; tmux polls `pane_dead` on dead-but-persisted panes (`remain-on-exit`). `fader wait` classifies outcomes from the worker's Pi event log; the backend exit code is secondary evidence.
- **Workspace events:** `rex events --json` reports session creation and destruction, not child-process exits. It does not determine worker completion. tmux has no event stream; when no running task uses Rex, `fader watch` polls state every two seconds.

`fader watch` combines these signals and reports completion and session changes while filtering unrelated events. Rex reconnects use a 1–10 second backoff; failed waiters restart after five seconds.

State updates are idempotent. Event processing is rate-limited to one reseed every five seconds because Rex emits frequent events.

The watcher runs in the foreground; there is no daemon. `fader status` and `fader wait` work without it.

## Lifecycle recovery

Before creating backend resources, `fader` records the task as `starting` and saves each resource ID as it is created. This allows recovery after a crash during startup.

`fader doctor` compares task state (schema v5) with backend sessions and worker event history. It checks each task against its configured backend: Rex tasks require the Rex server; tmux tasks require tmux on `PATH`.

It also probes the globally installed `pi --version` and compares it with the tested range (`>=1.5.2 <2.0.0`). Pi is not a runtime dependency of `fader`, so global upgrades can silently change the event and worker-extension semantics assumed by `src/lib/workers/` and `extensions/`; doctor surfaces those versions explicitly.

It reports:

- Tasks marked running or starting whose session is gone. `--fix` resets them to `stopped` and records worker outcomes where available.
- Workers whose event logs show completion or failure while the task still says running. `--fix` updates the task.
- Tasks stuck in `starting` without a session. `--fix` resets them to `new` so they can be retried.
- Missing or incomplete worker logs. Report only; there is no outcome evidence to repair.
- Orphan `fader-*` sessions on either backend. Report only; inspection and kill commands are printed, but sessions are never killed automatically.
- Orphaned test-runner processes (for example, jest/vitest left behind by stopped or crashed workers). Report only by default; `--kill-runners` terminates them (SIGTERM → SIGKILL).
- Installed Pi version, checked against the tested range (`>=1.5.2 <2.0.0`). Report only; `--fix` never installs or upgrades Pi. If `pi` is missing, the global install command is printed. If `pi --version` cannot be parsed, the output is reported as unparseable.
- Local MITM CA trust status (needed by `gh stack` and other Go < 1.27 tools). Report only; fix with `fader sandbox trust --install`.
- Corrupt state files. Report only, with recovery instructions.

Backend unavailability is reported separately and is not treated as evidence that sessions are missing. Failed process inspection is treated as unknown, not stopped.

`--fix` never changes worktrees or branches, never mutates merged tasks, and does not repair ambiguous cases.

## Known limitations

- Rex is preview software. Its adapter is in `src/lib/backends/rex.ts`; tmux uses `src/lib/backends/tmux.ts` and the same interface. Pure tmux command builders are unit-tested.
- `fader logs` captures the pane with `rex capture` or `tmux capture-pane`. Output can be lossy for full-screen TUIs and is limited by the backend's scrollback buffer.
- Selecting a session in the Rex app requires Remote Control in Settings. `rex focus` works without it. With tmux, `fader attach` focuses the pane inside tmux; use `tmux attach -t fader-<slug>` to attach a terminal.
- Worktrees do not include untracked files such as `node_modules` by default: install dependencies in each worktree, or list dependency directories in `worktree.cloneDirs` (`~/.fader/config.json`) so `fader new` / `fader spawn` APFS-clone them (`cp -c -R`, copy-on-write) into each new worktree. Root-level `.env*` files are copied automatically from the main repo into each new worktree and refreshed before each launch (developers only — the sandbox denies agent reads; see [Security](security.md)); copies are excluded from staging. Env-protected paths (`.env*`) are never cloned.
- Available OpenRouter models depend on the API key's access.

## Testing

The lifecycle is tested manually in a scratch repo:

```sh
mkdir -p /tmp/fader-test && cd /tmp/fader-test
git init -q -b main && git commit -q --allow-empty -m init

fader new smoke --dry-run
fader new smoke && fader list
fader start smoke
fader status smoke --deep
fader logs smoke --lines 10

# In the agent pane, ask Pi to create a file.
fader diff smoke --stat
fader merge smoke --yes
fader stop smoke && fader clean smoke --yes
git log --oneline
```

Test detach/relaunch and stack merges:

```sh
fader start smoke && fader detach smoke && fader start smoke

git branch parent main
fader new t2 --base parent
# After committing in t2's worktree:
fader merge t2 --into parent --yes
```

Cleanup:

```sh
fader stop <slug>
fader clean <slug> --yes
rm -rf /tmp/fader-test /tmp/fader-test.worktrees
rm -rf ~/.fader/projects/fader-test-*
```

Run the automated unit tests and typecheck:

```sh
npm test
npm run typecheck
```
