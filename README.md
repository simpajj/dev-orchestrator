# dev — AI coding task orchestration

**Run multiple AI coding agents in parallel without losing control of your codebase.**

`dev` is a local-first CLI that gives every AI coding task its own Git worktree, terminal session, and Pi agent. Run tasks interactively or delegate them to background workers. Inspect their changes, review the results, and merge when you're ready.

Built for developers who want to delegate implementation without giving up control of architecture, code quality, or the final merge.

**New here? Start with the [Quickstart](docs/quickstart.md).**

```sh
dev spawn --issue acme-123 --profile bug-fix
```

That's it. `dev` resolves the Linear issue, creates an isolated workspace, starts an agent, and runs the configured workflow.

---

## Why dev?

Running multiple coding agents against the same working tree quickly becomes difficult to manage. Changes collide, sessions get lost, and it's easy to lose track of what an agent has actually done.

`dev` provides the orchestration layer around those agents.

- **Isolation by default** — Every task gets its own Git worktree, branch, and terminal session.
- **Parallel execution** — Run multiple independent workers across one or several repositories.
- **Human-controlled merges** — Workers can commit and optionally open draft PRs. Merging remains an explicit developer decision.
- **Automated review** — Optionally run an independent review agent against a frozen snapshot of the implementation.
- **Execution monitoring** — Detect loops, stalled workers, repeated failures, and lack of progress. Recover or escalate unhealthy runs.
- **Cost visibility** — Track token usage and estimated provider costs across tasks and projects.
- **Credential isolation** — Workers use brokered capabilities rather than receiving your actual credentials.
- **Configurable sandboxing** — Control network access, tool permissions, and execution limits.

## How it works

Each task consists of three main components:

```text
dev
 ├── Git worktree(s)     Isolated workspace and branch(es)
 ├── Terminal session    Rex or tmux
 └── Pi agent            Interactive or headless worker
      └── OpenRouter     Model provider
```

`dev` manages the task lifecycle and coordinates these components. Task state is stored independently of terminal sessions, so tasks can be inspected, recovered, and managed even when a session disappears.

### Two ways to work

| Interactive sessions | Headless workers |
|---|---|
| Work alongside an agent | Delegate work in the background |
| Start with `dev start` | Start with `dev spawn` |
| Attach to the session at any time | Monitor with `dev status` and `dev watch` |
| Guide implementation directly | Let the worker execute a predefined workflow |

Use interactive sessions when you want to collaborate with an agent. Use headless workers when the task is well-defined and can be delegated.

## Quickstart

**[Follow the Quickstart guide](docs/quickstart.md)** for complete setup instructions, including dependencies, credentials, and a first smoke test.

Requirements:

- macOS
- Node.js 26+
- Git
- [Pi](https://github.com/badlogic/pi-mono) available on `PATH`
- An OpenRouter API key
- Rex or tmux for terminal sessions

### Install

```sh
npm install
npm link
```

Configure `OPENROUTER_API_KEY` in your login shell or configure a Pi-stored credential.

At session creation, either the Rex server or tmux must be available. tmux starts on first use.

### Run your first task

Create an isolated task:

```sh
dev new fix-login
```

Start an interactive agent:

```sh
dev start fix-login
```

Inspect the result:

```sh
dev status fix-login --deep
dev diff fix-login
```

When you're satisfied, merge and clean up:

```sh
dev merge fix-login
dev clean fix-login
```

**Want to delegate instead?** Continue with headless workers below.

## Common workflows

### 1. Delegate a task to a background worker

Give an agent a well-defined task and let it work independently.

```sh
dev spawn fix-login \
  --prompt "Fix the login redirect bug and add a regression test."
```

Monitor progress:

```sh
dev status --deep
dev wait fix-login
dev diff fix-login
```

Review the changes before merging:

```sh
dev merge fix-login
```

Each worker gets its own worktree, branch, and session. You can run several workers concurrently and merge their changes independently when they don't overlap.

### 2. Turn Linear issues into pull requests

For repeatable workflows, configure a profile and use `--issue`.

```sh
dev spawn --issue acme-123 --profile bug-fix
```

The workflow:

1. Resolves the Linear issue.
2. Creates a task using the issue's branch name.
3. Loads the profile's prompt and configuration.
4. Starts a headless worker in an isolated worktree.
5. Commits the implementation.
6. Optionally pushes and opens a draft PR.

The exact workflow is configurable. Workers never receive your actual GitHub or Linear credentials; granted operations are brokered by the orchestrator.

### 3. Run multiple agents in parallel

```sh
dev spawn bug-1 --prompt "Fix the quota calculation."
dev spawn bug-2 --prompt "Fix the stale user cache."
dev spawn bug-3 --prompt "Add missing validation to the API."
```

Monitor all tasks:

```sh
dev status --deep
dev watch
```

Wait for a specific task:

```sh
dev wait bug-1
```

Inspect and merge completed work independently:

```sh
dev diff bug-1
dev merge bug-1
```

### 4. Run implementation followed by automated review

Add `--review` to run an independent reviewer after implementation completes.

```sh
dev spawn fix-login --prompt "Fix the login bug." --review
```

The reviewer receives a frozen snapshot of the implementation. It can inspect changes and run read-only checks, but cannot modify the implementation.

Inspect findings:

```sh
dev review fix-login
```

Retry a failed review:

```sh
dev review fix-login --retry
```

You can also enforce completed reviews as a prerequisite for merging through policy configuration.

## Command reference

Run `dev --help` for a concise command overview, or `dev help <command>` for detailed options and behaviour. The complete reference lives in [docs/reference.md](docs/reference.md).

### Create and delegate

| Command | Description |
|---|---|
| `dev new <slug>` | Create an isolated task and worktree(s). |
| `dev spawn [slug]` | Start a headless worker; can also create the task. |
| `dev retry <slug>` | Retry an incomplete worker using its original prompt. |

### Manage sessions

| Command | Description |
|---|---|
| `dev start <slug>` | Start an interactive Pi session. |
| `dev attach <slug>` | Focus or attach to a task session. |
| `dev detach <slug>` | End the agent but keep its session. |
| `dev stop <slug>` | End the agent and destroy its session. |
| `dev restart <slug>` | Restart the agent in the same session. |

### Inspect and monitor

| Command | Description |
|---|---|
| `dev status [slug]` | Show task status; `--deep` checks live state. |
| `dev logs <slug>` | Show captured agent output. |
| `dev diff <slug>` | Show commits, changes, and captured usage. |
| `dev wait <slug>` | Wait for worker completion. |
| `dev watch [slug]` | Monitor completion and unhealthy workers. |
| `dev cost` | Show estimated token costs across projects. |
| `dev list [pattern]` | List tasks across projects. |

### Review and merge

| Command | Description |
|---|---|
| `dev review <slug>` | Inspect review status and findings. |
| `dev merge <slug>` | Merge a task locally. |
| `dev audit` | Inspect or verify the merge audit log. |

### Maintain

| Command | Description |
|---|---|
| `dev clean <slug>` | Remove a task, worktree, and branch. |
| `dev doctor [slug]` | Diagnose lifecycle problems and optionally repair them. |
| `dev edit <slug>` | Manage task context directories. |

Use `--repo <path>` to target a project from anywhere:

```sh
dev --repo ~/projects/core status
```

## Configuration

Configuration lives in `~/.dev/`. See [docs/reference.md](docs/reference.md#configuration) for every field.

| File | Purpose |
|---|---|
| `config.json` | Models, workflow profiles, prompts, tool grants, sandbox and execution settings. |
| `policy.json` | Merge approval requirements and policy restrictions. |
| `projects/` | Task state and project metadata. |
| `reviews/` | Automated review findings. |
| `audit/` | Merge audit log and signing key. |

### Workflow profiles

Profiles let you define repeatable workflows instead of passing the same options every time.

For example, a bug-fix profile can define its repositories, prompt, model, review preference, and closing behaviour.

```jsonc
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

Then:

```sh
dev spawn --issue acme-123 --profile bug-fix
```

Explicit CLI flags take precedence over profile values.

### Merge policy

The default policy is permissive. You can require automated review or prohibit non-interactive merges.

```json
{
  "requireReview": true,
  "forbidYes": true
}
```

- `requireReview` prevents merges without a completed review workflow.
- `forbidYes` prevents `dev merge --yes` and requires interactive confirmation.

## Security and control

`dev` is designed to let agents do useful work without handing them unrestricted access to the developer's environment. See [docs/security.md](docs/security.md) for the full model.

### Workspace isolation

- Each task has its own Git worktree and branch.
- Workers cannot modify another task's worktree unless explicitly given access to it.
- Context directories provide read-only reference material.
- Review workers receive a frozen implementation snapshot.

### Network sandbox

Workers run under macOS Seatbelt by default.

Network traffic goes through a task-scoped localhost gateway. Unknown destinations require explicit approval:

- **Allow for this run** — temporary permission.
- **Always (this task)** — remember the decision for the task.
- **Always (all tasks)** — add the host to the global allowlist.
- **Deny** — block the connection.

Use `--sandbox=off` to disable sandboxing for a worker.

### Credential isolation

Workers do not receive actual GitHub, Linear, or 1Password credentials.

Instead, the orchestrator provides brokered capabilities. For example, a worker can be granted permission to create a PR without receiving the underlying GitHub token.

Tool grants are configurable in `~/.dev/config.json`.

### Human-controlled merges

Workers commit by default. Merging is a separate operation and requires explicit approval.

`dev merge` merges locally and never pushes.

Workers can push and create draft PRs when the appropriate tool grant and credentials are available. Marking a PR ready for review remains a human decision.

### Audit trail

Successful merges are recorded in a signed, hash-chained audit log.

Verify the log with:

```sh
dev audit --verify
```

## Advanced topics

The following capabilities are available for more complex workflows:

- **[Multiple repositories](docs/workflows.md#multiple-repositories)** — Coordinate one agent across multiple repositories or run independent workers in separate projects.
- **[Context directories](docs/workflows.md#context-directories)** — Give agents read-only access to sibling worktrees, API documentation, or other reference material.
- **[Execution monitoring and recovery](docs/execution.md#execution-monitoring-and-recovery)** — Detect loops, repeated failures, language drift, lack of progress, and repository convention violations.
- **[Retry and recovery](docs/execution.md#retrying-failed-workers)** — Resume incomplete Pi conversations or restart with a fresh conversation.
- **[Usage and cost tracking](docs/execution.md#usage-cost-and-liveness-signals)** — Aggregate provider-reported token usage and estimated cost.
- **[Lifecycle recovery](docs/architecture.md#lifecycle-recovery)** — Diagnose inconsistent task state and repair safe-to-recover tasks with `dev doctor`.
- **[Shell completion](docs/reference.md#shell-completion)** — Tab completion for commands, options, and task slugs.

Run `dev help <command>` for command-specific details.

## Development

Clone the repository and install dependencies:

```sh
npm install
npm link
```

Run the typecheck:

```sh
npm run typecheck
```

The lifecycle can be tested manually in a scratch repository. See the [testing instructions](docs/architecture.md#testing) in the project documentation.

## Requirements and limitations

- macOS is required for the Seatbelt sandbox and macOS approval/notification integrations.
- Rex is preview software. tmux is supported as an alternative terminal backend.
- Worktrees do not include untracked files such as `.env` or `node_modules`. Dependencies must be installed in each worktree.
- Agents cannot read `.env` files in worktrees or top-level environment files in read-only context directories.
- Available OpenRouter models depend on the API key's access.

---

**Ready to try it?**

Start with the [Quickstart](docs/quickstart.md), then run `dev --help` to explore the available commands.
