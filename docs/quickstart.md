# Quickstart

Get from clone to a first merged task. For the full model, see the [documentation index](../README.md) and these pages:

- [Workflows](workflows.md) — profiles, Linear integration, reviews, parallel workers
- [Security](security.md) — sandbox, gateway, credential brokers, audit
- [Execution](execution.md) — monitoring, recovery, retries, cost tracking
- [Architecture](architecture.md) — task state, backends, lifecycle
- [Reference](reference.md) — complete command and configuration reference

## 1. Prerequisites

**macOS only.** The sandbox uses macOS Seatbelt (`sandbox-exec`), and network approvals and notifications are native macOS UI. Other platforms are not supported yet.

| Dependency | Why | Check |
|---|---|---|
| Node.js 26+ | `dev` runs TypeScript directly — no build step | `node --version` |
| Git | Worktrees, merges, branch lifecycle | `git --version` |
| [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) | The agent runtime workers run in | `which pi` |
| tmux (or [Rex](https://rex.se)) | Terminal backend for task sessions | `tmux -V` |
| [1Password CLI](https://developer.1password.com/docs/cli/get-started/) | Resolves `op://` secret refs; commit signing + SSH auth | `op --version` |
| `gh` | Workers use it for PR/issue work via the `gh` grant (on by default) | `gh --version` |

Install the missing ones:

```sh
brew install node git tmux gh 1password-cli
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

tmux needs no server; it starts on first use. Rex is picked up automatically when its server is running (`terminal.backend: auto` is the default) — otherwise tmux is used.

## 2. Credentials

`dev` uses three secrets. Workers never hold them — the orchestrator resolves them and injects them server-side (gateway MITM for GitHub, localhost broker for Linear). The recommended setup stores both secrets as 1Password items and references them with `op://` links.

### Create the secrets in 1Password

```sh
# GitHub PAT: create at github.com → Settings → Developer settings → Personal
# access tokens (classic: repo, workflow). Store it as a field named
# "orchestrator-pat" in an item "GitHub" in vault "Dev":
op item create --category=password --vault=Dev --title=GitHub \
  field=password[orchestrator-pat]=ghp_xxx

# Linear API key: create at linear.app → Settings → Security → API keys.
# Store as "orchestrator-key" in an item "Linear" in vault "Dev":
op item create --category=password --vault=Dev --title=Linear \
  field=password[orchestrator-key]=lin_api_xxx
```

Sign the CLI in once (`op signin`) so `op read` can resolve the refs without prompting. If you prefer env vars over 1Password, set `DEV_GH_TOKEN` and `DEV_LINEAR_API_KEY` instead and skip the `op://` refs below — but then the secrets live in your shell environment, and literals in `config.json` land there in plaintext.

### 1Password as SSH agent and signer

Two more integrations are configured in the 1Password desktop app (Settings → Developer):

- **SSH agent** — enable it and import your GitHub SSH key. Pushes from workers go over SSH through the sandbox gateway, authenticated via the 1Password agent socket with per-use approval.
- **SSH commit signing** — enable "op-ssh-sign" and set it as the signing key in Git:

```sh
git config --global gpg.format ssh
git config --global user.signingkey "$(op read op://Dev/GitHub/ssh-signing-public-key)"
```

Every signature triggers 1Password approval (biometric or prompt); the private key never leaves the app.

### OpenRouter

The Pi agents need `OPENROUTER_API_KEY` in your **login shell** (or a Pi-stored credential). Verify with:

```sh
zsh -l -c 'test -n "$OPENROUTER_API_KEY" && echo ok'
```

## 3. Configure before first run

Install the CLI, then write `~/.dev/config.json`:

```sh
cd dev-orchestrator
npm install
npm link
```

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

Notes:

- Tool grants are **on by default**; the two `Token` refs are the part you must fill in. Without them, `gh` runs unauthenticated and Linear calls fail — `dev` logs a note naming the exact key to set.
- Optional policy — stricter defaults in `~/.dev/policy.json`:

  ```json
  { "requireReview": true, "forbidYes": true }
  ```

  `requireReview` blocks merges without a completed automated review; `forbidYes` forces interactive confirmation on every merge.
- Optional defaults — `defaultModel`, `defaultThinking`, `notify`, `prompts.commit`/`prompts.pullRequest`, `terminal.backend` (see [Reference](reference.md#configuration)).

## 4. Verify with a smoke test

```sh
mkdir -p /tmp/dev-test && cd /tmp/dev-test
git init -q -b main && git commit -q --allow-empty -m init

dev new smoke && dev list
dev start smoke
```

A Pi session opens in a sandboxed pane. Ask it to create a file, then:

```sh
dev diff smoke --stat
dev merge smoke --yes
dev stop smoke && dev clean smoke --yes
git log --oneline
```

Cleanup:

```sh
rm -rf /tmp/dev-test /tmp/dev-test.worktrees
rm -rf ~/.dev/projects/dev-test-*
```

If anything looks off, `dev doctor` reports lifecycle and backend problems (`--fix` applies safe repairs).

## First-run notes

- **Network approval dialogs**: workers run under Seatbelt with all egress routed through a task-scoped proxy. The first connection to an unknown host shows a macOS dialog — allow for this run, always for this task, or always globally (saved to `sandbox.allowedHosts` in `config.json`). No response within 60 seconds denies the connection.
- **GitHub remotes**: HTTPS remotes are redirected to SSH inside the sandbox; pushes are authenticated via the 1Password agent with per-use approval. Host keys are pinned from your `known_hosts`.
- **Credentials stay out of workers**: workers see dummy tokens and port numbers only. The real PAT/key is attached server-side and never enters worker memory, env, or disk.
- **Costs**: every headless run captures token/cost evidence. `dev cost` totals spend across projects.

## Where to go next

- Delegate a task: [`dev spawn`](workflows.md#headless-workers)
- Turn Linear issues into PRs: [Linear integration](workflows.md#linear-integration)
- Run agents in parallel: [Parallel workers](workflows.md#parallel-workers)
- Automated review: [Review workflow](workflows.md#review-workflow)
- Monitor and recover: [Execution](execution.md)
