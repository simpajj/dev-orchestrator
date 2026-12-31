<div align="center">
  <img src="assets/icon.png" width="112" height="112" alt="fader icon" />
  <h1>fader</h1>
  <p><strong>Run AI coding agents in parallel with OS-level sandboxing, zero-credential workers, and human-controlled merges.</strong></p>
  <p>
    <img src="https://img.shields.io/badge/macOS-supported-lightgrey" alt="macOS" />
    <img src="https://img.shields.io/badge/Node.js-26%2B-339933" alt="Node.js 26+" />
    <img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" />
  </p>
</div>

> [!CAUTION]
> **Read before using:** Much of the code and documentation in this repository were written by LLMs. I supervise it closely, read the diffs, review the design, and test attentively—but if you run this against anything important without testing it extensively on your own repositories first, you are insane. If LLM-coded projects scare you, please move on.

<!-- <p align="center"><img src="assets/fader-ui.png" alt="fader ui dashboard" width="880" /></p> -->

IDE agents run with your full shell environment, SSH keys, `.env` files, and unrestricted network access. `fader` runs every task in its own macOS Seatbelt sandbox, Git worktree, and terminal session. Agents get brokered capabilities instead of your real secrets, and every unknown outbound connection requires your approval.

```sh
fader spawn fix-login --prompt "Fix the login redirect bug and add a regression test."
```

`fader` creates an isolated worktree, starts a sandboxed agent, and runs the task.

**New here? Get a sandboxed agent running in 3 minutes with the [Quickstart](docs/quickstart.md).**

---

## Why fader?

| Typical IDE agent                                    | `fader`                                                                                                           |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Runs with your shell env, SSH keys, and `.env` files | **OS-level Seatbelt sandbox.** No `.env` access, no real credentials.                                           |
| Unrestricted outbound network access                 | **Per-task network gateway.** Unknown hosts trigger a macOS approval dialog.                                    |
| Edits your active working tree                       | **Isolated Git worktrees.** Run parallel workers without collisions.                                            |
| Pushes and modifies repos directly                   | **Brokered capabilities.** Workers open draft PRs via server-side tokens; merges stay local and human-approved. |

Beyond isolation, `fader` manages the full task lifecycle:

- **Automated review** — Run an independent review agent against a frozen snapshot of the implementation.
- **Adversarial verification** — `fader challenge` runs diff-scoped mutation testing plus an adversarial attack/matrix probing pass in disposable worktrees to prove tests are real and catch edge-case breaks.
- **Execution monitoring** — Detect loops, stalled workers, repeated failures, and lack of progress.
- **Cost visibility** — Track token usage and estimated provider costs across tasks and projects.
- **Signed audit trail** — Every merge is recorded in a signed, hash-chained audit log (`fader audit --verify`).

## How it works

Each task combines three isolated components:

```text
fader
 ├── Git worktree(s)     Isolated workspace and branch(es)
 ├── Terminal session    Rex or tmux
 └── Pi agent            Interactive or headless worker (Seatbelt sandbox)
      └── OpenRouter     Model provider
```

Task state lives independently of terminal sessions, so you can inspect, recover, or retry tasks even if a session closes.

### Two ways to work

| Interactive sessions               | Headless workers                             |
| ---------------------------------- | -------------------------------------------- |
| Collaborate directly with an agent | Delegate well-defined work in the background |
| Start with `fader start`             | Start with `fader spawn`                       |
| Attach to the session at any time  | Monitor with `fader status` and `fader watch`    |
| Guide implementation step by step  | Let the worker run a configured workflow     |

## Getting started

Follow the **[Quickstart guide](docs/quickstart.md)** for full prerequisites, credentials, 1Password setup, and a 3-minute local smoke test.

Install with Homebrew (recommended):

```sh
brew tap simpajj/tap
brew install fader
fader init
```

Without Homebrew, download, inspect, and run the [install script](packaging/install.sh):

```sh
curl -fsSL https://raw.githubusercontent.com/simpajj/fader/main/packaging/install.sh \
  -o /tmp/fader-install.sh
less /tmp/fader-install.sh
bash /tmp/fader-install.sh
```

Or install from a checkout:

```sh
git clone https://github.com/simpajj/fader.git
cd fader
npm install
npm link
fader init
```

If you already have another `fader` binary on your `PATH`, check `which fader` points to this install.

**Requirements:** macOS (for Seatbelt and native approval dialogs), Node.js 26+, Git, [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), an OpenRouter API key, and tmux or Rex.

## Common workflows

### 1. Delegate a task to a background worker

Give an agent a well-defined task and let it work independently.

```sh
fader spawn fix-login \
  --prompt "Fix the login redirect bug and add a regression test."
```

Monitor progress and inspect changes before merging:

```sh
fader status --deep
fader wait fix-login
fader diff fix-login
fader merge fix-login
```

### 2. Turn Linear issues into pull requests

Configure a profile for repeatable workflows and pass `--issue`:

```sh
fader spawn --issue acme-123 --profile bug-fix
```

The workflow:

1. Resolves the Linear issue.
2. Creates a task using the issue's branch name.
3. Loads the profile's prompt and configuration.
4. Starts a headless worker in an isolated worktree.
5. Commits the implementation.
6. Optionally pushes and opens a draft PR.

Workers never receive your GitHub or Linear credentials. Granted operations are brokered by the orchestrator.

### 3. Run multiple agents in parallel

```sh
fader spawn bug-1 --prompt "Fix the quota calculation."
fader spawn bug-2 --prompt "Fix the stale user cache."
fader spawn bug-3 --prompt "Add missing validation to the API."
```

Monitor all tasks and merge completed work independently:

```sh
fader status --deep
fader watch
fader diff bug-1
fader merge bug-1
```

### 4. Run implementation followed by automated review

Add `--review` to run an independent reviewer after implementation completes:

```sh
fader spawn fix-login --prompt "Fix the login bug." --review
```

The reviewer receives a frozen snapshot of the implementation. It can inspect changes and run read-only checks, but cannot modify code.

```sh
fader review fix-login
fader review fix-login --retry
fader review fix-login --restart   # replace a running/stuck review
```

For a faster read, `fader walkthrough fix-login` groups the same diff into a
logical reading order and caches it per HEAD. Ask a review question with:

```sh
fader walkthrough fix-login --ask "Where is the redirect target validated?"
```

The answer cites exact `file:line` locations. In `fader ui`, tab `4 Walkthrough`
previews the cached tour and `?` asks a question.

You can enforce completed reviews before merging through `~/.fader/policy.json`.

## Core commands

Run `fader --help` for all commands, `fader help <command>` for options, or see the full [Command Reference](docs/reference.md).

| Command             | Description                                           |
| ------------------- | ----------------------------------------------------- |
| `fader init`          | Detect dependencies and write `~/.fader/config.json`.   |
| `fader new <slug>`    | Create an isolated task and worktree(s).              |
| `fader start <slug>`  | Start an interactive Pi session.                      |
| `fader spawn [slug]`  | Start a headless worker (creates the task if needed). |
| `fader status [slug]` | Show task status (`--deep` checks live state).        |
| `fader ui`            | Interactive terminal dashboard for tasks, diffs, reviews, and walkthroughs (`n` to start work). |
| `fader answer <slug>` | Answer a worker's `ask_human` question and resume it. |
| `fader diff <slug>`   | Show commits, changes, and captured token usage.      |
| `fader walkthrough <slug>` | Read the diff in review order; ask cited questions. |
| `fader report <slug>` | Print a read-only worker's saved Markdown report.     |
| `fader review <slug>` | Inspect automated review status and findings.         |
| `fader challenge <slug>` | Mutation-test the diff and probe adversarial edge cases. |
| `fader sync-pr <slug>` | Pull PR comments and failed CI into a worker.        |
| `fader merge <slug>`  | Merge a task locally.                                 |
| `fader clean <slug>`  | Remove a task, worktree, and branch.                  |

Use `--repo <path>` to target a project from anywhere:

```sh
fader --repo ~/projects/core status
```

## Security and control

`fader` lets agents do useful work without handing them unrestricted access to your machine. See [docs/security.md](docs/security.md) for the full security model.

- **Workspace & `.env` isolation:** Each task gets its own Git worktree and branch. Workers cannot access other tasks' worktrees, cannot read `.env` files in worktrees, and cannot read top-level environment files in read-only context directories. Review workers receive a frozen snapshot.
- **Network sandbox:** Workers run under macOS Seatbelt by default, with all egress routed through a task-scoped localhost gateway. Unknown hosts trigger a macOS approval dialog (**Allow for this run**, **Always (this task)**, **Always (all tasks)**, or **Deny**). Pass `--sandbox=off` to disable sandboxing for a worker.
- **Credential isolation:** Workers never receive GitHub, Linear, or 1Password credentials. The orchestrator provides brokered capabilities configured via tool grants in `~/.fader/config.json`.
- **Local MITM CA:** The `gh` grant intercepts GitHub TLS with a short-lived per-task leaf signed by a machine-local CA. Run `fader sandbox trust --install` once per machine so Go < 1.27 tools such as `gh stack` (which ignore `SSL_CERT_FILE` on macOS) trust it; `fader sandbox trust --remove` revokes it.
- **Human-controlled merges:** Workers commit by default and can push or open draft PRs when granted. `fader merge` merges locally, never pushes, and marking a PR ready for review stays a human decision.
- **Audit trail:** Successful merges are recorded in a signed, hash-chained audit log. Verify it with `fader audit --verify`.

## Configuration

Configuration lives in `~/.fader/`. See [docs/reference.md](docs/reference.md#configuration) for every field.

| File          | Purpose                                                                          |
| ------------- | -------------------------------------------------------------------------------- |
| `config.json` | Models, workflow profiles, prompts, tool grants, sandbox and execution settings. |
| `policy.json` | Merge approval requirements and policy restrictions.                             |
| `projects/`   | Task state and project metadata.                                                 |
| `reviews/`    | Automated review findings.                                                       |
| `telemetry/`  | Cleaned-run ledger (`runs.jsonl`, written by `fader clean`) for `fader retro`.       |
| `audit/`      | Merge audit log and signing key.                                                 |

### Workflow profiles

Define repeatable workflows in `~/.fader/config.json` instead of passing the same flags every time:

```json
{
  "profiles": {
    "bug-fix": {
      "repos": ["~/projects/core", "~/projects/web-app"],
      "promptFile": "~/.fader/profiles/bug-fix.md",
      "closing": "pr",
      "review": false,
      "model": "z-ai/glm-5.3-flash",
      "thinking": "max"
    }
  }
}
```

Explicit CLI flags override profile values. Profiles can also declare custom
`params` supplied with `--param key=value`, plus per-profile
`sandbox.allowedHosts` (for example, to allow a local API under test).

Set `readOnly: true` (and usually `closing: "none"`) for an investigation/audit
profile whose worker writes no files and saves a Markdown report under
`reports/<task-id>.md`.

### Merge policy

The default policy is permissive. Add `~/.fader/policy.json` to require automated review or block non-interactive merges:

```json
{
  "requireReview": true,
  "forbidYes": true
}
```

- `requireReview` prevents merges without a completed review workflow.
- `forbidYes` disables `fader merge --yes` and requires interactive confirmation.

## Advanced topics

- **[Multiple repositories](docs/workflows.md#multiple-repositories)** — Coordinate one agent across multiple repositories or run independent workers in separate projects.
- **[Context directories](docs/workflows.md#context-directories)** — Give agents read-only access to sibling worktrees, API docs, or reference material.
- **[Execution monitoring and recovery](docs/execution.md#execution-monitoring-and-recovery)** — Detect loops, repeated failures, language drift, lack of progress, and convention violations.
- **[Adversarial verification](docs/workflows.md#adversarial-verification)** — Mutation-test the diff and probe for edge-case breaks in a disposable worktree.
- **[Retry and recovery](docs/execution.md#retrying-failed-workers)** — Resume incomplete Pi conversations or restart fresh.
- **[Usage and cost tracking](docs/execution.md#usage-cost-and-liveness-signals)** — Aggregate provider-reported token usage and estimated cost.
- **[Telemetry and retrospectives](docs/execution.md#telemetry-ledger-and-fader-retro)** — Archive cleaned runs and review cost, friction, and failure trends with `fader retro`.
- **[Lifecycle recovery](docs/architecture.md#lifecycle-recovery)** — Diagnose and repair inconsistent task state with `fader doctor`.
- **[Shell completion](docs/reference.md#shell-completion)** — Tab completion for commands, options, and task slugs.

## Development

```sh
npm install
npm link
npm run typecheck

# Volta: npm link puts the bin inside the Node image, which isn't on PATH.
# Mirror the launcher into Volta's bin directory too.
if command -v volta >/dev/null 2>&1; then
  ln -sf "$PWD/bin/fader" "$(dirname "$(command -v volta)")/fader"
fi
```

See the [testing instructions](docs/architecture.md#testing) for running manual lifecycle tests in a scratch repository.

## Limitations

- macOS is required for the Seatbelt sandbox and native approval/notification dialogs.
- Rex is preview software; tmux is supported as an alternative terminal backend.
- Git worktrees do not include untracked files like `node_modules` by default; install dependencies in each worktree, or list directories in `worktree.cloneDirs` so `fader new` / `fader spawn` clone them (APFS copy-on-write on macOS).
- Available OpenRouter models depend on your API key's access.

---

**Ready to try it?** Start with the [Quickstart](docs/quickstart.md), then run `fader --help` to explore all commands.

## Reporting security issues

Please report security vulnerabilities privately through [GitHub Private Vulnerability Reporting](https://github.com/simpajj/fader/security/advisories/new). Do not open a public issue for security-sensitive reports.

## License

MIT © 2026 Simon Salloum. See [LICENSE](LICENSE).
