# Quickstart

Get a sandboxed agent running locally in 3 minutes, then connect GitHub, Linear, and 1Password for full PR workflows.

Related docs:

- [Workflows](workflows.md) — profiles, Linear integration, reviews, parallel workers
- [Security](security.md) — sandbox, gateway, credential brokers, audit
- [Execution](execution.md) — monitoring, recovery, retries, cost tracking
- [Architecture](architecture.md) — task state, backends, lifecycle
- [Reference](reference.md) — complete command and configuration reference

## 1. Install prerequisites

**macOS only.** The sandbox uses macOS Seatbelt (`sandbox-exec`), and network approvals and notifications use native macOS UI.

| Dependency                                                          | Why                                         | Check            |
| ------------------------------------------------------------------- | ------------------------------------------- | ---------------- |
| Node.js 26+                                                         | Runs TypeScript directly with no build step | `node --version` |
| Git                                                                 | Worktrees, merges, and branch lifecycle     | `git --version`  |
| [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) | Agent runtime for workers                   | `which pi`       |
| tmux (or [Rex](https://rex.se))                                     | Terminal backend for task sessions          | `tmux -V`        |

Optional: `npm install -g typescript-language-server typescript` enables warm TypeScript LSP navigation in workers and interactive sessions.

Install any missing tools:

```sh
brew install node git tmux
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

tmux starts on first use and needs no server. Rex is detected automatically when running (`terminal.backend: auto` is the default).

### Set your OpenRouter key

Pi agents require `OPENROUTER_API_KEY` in your **login shell** (or a Pi-stored credential). Verify it:

```sh
zsh -l -c 'test -n "$OPENROUTER_API_KEY" && echo ok'
```

### Install `fader`

Recommended: install from the public Homebrew tap:

```sh
brew tap simpajj/tap
brew install fader
```

This installs the `fader` binary and its Zsh completion. Verify with `fader --version`.

Optional: if you prefer not to use Homebrew, download and inspect the install
script before running it:

```sh
curl -fsSL https://raw.githubusercontent.com/simpajj/fader/main/packaging/install.sh \
  -o /tmp/fader-install.sh
less /tmp/fader-install.sh
bash /tmp/fader-install.sh
```

The installer verifies the release tarball's SHA-256 against the public tap
formula, installs under `~/.local/share/fader`, links `~/.local/bin/fader`, and
installs Zsh completion under `~/.local/share/zsh/site-functions`. Use
`--prefix <dir>` to choose another prefix. It checks for Node.js 26+, Git, and
tmux, but still requires Pi to be installed separately.

Or install from a checkout for development:

```sh
git clone https://github.com/simpajj/fader.git
cd fader
npm install
npm link

# Volta: npm link puts the bin inside the Node image, which isn't on PATH.
# Mirror the launcher into Volta's bin directory too.
if command -v volta >/dev/null 2>&1; then
  ln -sf "$PWD/bin/fader" "$(dirname "$(command -v volta)")/fader"
fi
```

Zsh completion is installed automatically by Homebrew. For a checkout install, enable it with `source /path/to/fader/completions/fader.zsh` ([details](reference.md#shell-completion)).

### Upgrading from `dev`

`fader` replaces `dev`: config and state live in `~/.fader/`, sessions use the
`fader-` prefix, task branches use `fader/<slug>`, and environment variables
use the `FADER_` prefix. `fader` never reads, moves, or deletes `~/.dev/`.

To keep existing config and tasks, move it manually:

```sh
mv ~/.dev ~/.fader
```

Re-run `npm link` after updating a checkout, or run `brew upgrade fader` for a
Homebrew install. If you use the `gh` grant, run
`fader sandbox trust --install` once to trust the new CA in `~/.fader/tls`
(the old CA under `~/.dev/tls` is left untouched). Existing `dev/*` branches
are not renamed automatically. The legacy `DEV_GH_TOKEN` and
`DEV_LINEAR_API_KEY` variables are still read as fallbacks; other `DEV_*`
variables are renamed to `FADER_*`.

## 2. Your daily homebase: `fader ui`

Once `fader` is installed, start from the dashboard rather than memorizing flags:

```sh
fader ui
```

`fader ui` is the recommended homebase for Linear-first work. It is a zero-dependency
view/dispatcher over the normal `fader` commands. On an empty install it shows a
centered home panel; press `n` to start your first task. The guided launcher
opens in the dashboard and asks for (headless flow shown; interactive mode asks
for a task slug):

1. **Mode** — headless worker (`fader spawn`, the default) or an interactive session
   (`fader new` + `fader start`).
2. **Linear issue or slug** — paste a Linear issue ID/URL (`--issue`) or enter a
   manual task slug (the slug stays optional in headless mode when an issue is given).
3. **Profile** — profiles from `~/.fader/config.json` are listed by number (`0` = none);
   each profile's params are prompted with their description and default.
4. **Prompt and options** — inline instructions unless the profile supplies a prompt,
   plus quick `--plan`, `--review` and `--adversarial` toggles for headless runs.

Use Enter to advance and Esc to cancel; j/k selects a profile. The wizard,
merge/clean confirmations, `?`/`A` input prompts and command output all stay
inside the alternate screen; commands stream into an in-UI Activity panel. Only
`attach`, `plan --edit` and a merge blocked by `policy.forbidYes` hand the
terminal to the session/editor/confirmation.

Everyday keys after your first task: `/` filters by task slug or repo name (`Enter`
keeps it, `Esc` clears it), `x` runs an adversarial `fader challenge`, `S` syncs PR
feedback with `fader sync-pr`, and `h` shows all shortcuts. When a challenge verdict
is `broken` or `weak_tests`, the CTA strip recommends `[f] Fix challenge`.

## 3. Run a 3-minute smoke test

Create a scratch repo and start a sandboxed interactive session:

```sh
mkdir -p /tmp/fader-test && cd /tmp/fader-test
git init -q -b main && git commit -q --allow-empty -m init

fader new smoke && fader list
fader start smoke
```

A Pi session opens in a sandboxed pane. Ask it to create a file, then inspect and merge the result:

```sh
fader diff smoke --stat
fader merge smoke --yes
fader stop smoke && fader clean smoke --yes
git log --oneline
```

Clean up the scratch repo:

```sh
rm -rf /tmp/fader-test /tmp/fader-test.worktrees
rm -rf ~/.fader/projects/fader-test-*
```

If anything looks off, run `fader doctor` to diagnose lifecycle or backend issues (`fader doctor --fix` applies safe repairs).

### What you just saw

- **Network approval dialogs:** All worker egress goes through a task-scoped localhost proxy. The first time an agent contacts an unknown host (such as `registry.npmjs.org`), macOS prompts you to allow it for this run, for this task, or globally (`sandbox.allowedHosts` in `config.json`). No response within 60 seconds denies the connection.
- **No `.env` access:** Workers cannot read `.env` files in worktrees or top-level environment files in read-only context directories.
- **Cost tracking:** Every headless run records token and cost usage. Run `fader cost` to view totals across projects.

## 4. Connect GitHub, Linear, and 1Password (for PR workflows)

You only need this section when you want workers to read Linear issues, push branches, or open draft PRs.

### Fastest path: `fader init`

Run the onboarding wizard once the prerequisites above are installed:

```sh
# Detect dependencies and write ~/.fader/config.json. It asks for the
# default model/thinking, terminal backend, GitHub/Linear credential
# source (skip, 1Password op:// refs, or env vars) and APFS clone dirs.
fader init

fader init --yes   # accept the existing/default values non-interactively
```

The wizard pre-fills every question from your current `~/.fader/config.json`, preserves unrelated fields (`profiles`, `sandbox.allowedHosts`, `prompts`, `execution`, …), writes the file atomically with mode `0600`, and never stores literal secrets. It finishes with `fader doctor` and a two-line next-step hint (`fader spawn` / `fader ui`). If `gh` is configured but the local MITM CA is not trusted, it prints the one-line fix — it never opens a keychain dialog by itself.

The manual reference below covers the same settings, including 1Password and environment-variable auth.

Install the remaining CLIs:

| Dependency                                                             | Why                                                       | Check          |
| ---------------------------------------------------------------------- | --------------------------------------------------------- | -------------- |
| [1Password CLI](https://developer.1password.com/docs/cli/get-started/) | Resolves `op://` secret refs; commit signing and SSH auth | `op --version` |
| `gh`                                                                   | Used by workers for PR and issue operations               | `gh --version` |

```sh
brew install gh 1password-cli
```

### Store secrets in 1Password

Workers never receive real tokens. The orchestrator resolves `op://` references and injects credentials server-side (via a gateway MITM for GitHub and a localhost broker for Linear).

```sh
# GitHub PAT: github.com -> Settings -> Developer settings -> Personal access tokens
# (classic: repo, workflow). Store as field "orchestrator-pat" in item "GitHub" (vault "Dev"):
op item create --category=password --vault=Dev --title=GitHub \
  field=password[orchestrator-pat]=ghp_xxx

# Linear API key: linear.app -> Settings -> Security -> API keys.
# Store as field "orchestrator-key" in item "Linear" (vault "Dev"):
op item create --category=password --vault=Dev --title=Linear \
  field=password[orchestrator-key]=lin_api_xxx
```

Sign in once (`op signin`) so `op read` can resolve references without prompting.

If you prefer environment variables over 1Password, set `FADER_GH_TOKEN` and `FADER_LINEAR_API_KEY` instead and skip the `op://` refs below. Env vars keep secrets in your shell environment; literal values in `config.json` sit on disk in plaintext.

### Enable 1Password SSH agent and commit signing

In the 1Password desktop app (**Settings -> Developer**):

- **SSH agent:** Enable it and import your GitHub SSH key. Inside the sandbox, HTTPS GitHub remotes are redirected to SSH and authenticated through the 1Password agent with per-use approval. Host keys are pinned from your `known_hosts`.
- **SSH commit signing:** Enable `op-ssh-sign` and configure Git:

```sh
git config --global gpg.format ssh
git config --global user.signingkey "$(op read op://Dev/GitHub/ssh-signing-public-key)"
```

Every signature triggers 1Password approval, and the private key never leaves the app.

### Configure `~/.fader/config.json`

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

- **Tool grants** are enabled by default. Without the two token refs, `gh` runs unauthenticated and Linear calls fail (`fader` logs the exact missing key).
- **Trust the local MITM CA once per machine** so `gh stack` works inside the sandbox:

  ```sh
  fader sandbox trust --install
  ```

  macOS shows an authorization dialog — approve it; no sudo is needed. `gh` itself works without this step, but `gh stack` (built with Go 1.26) uses the macOS platform verifier, which ignores `SSL_CERT_FILE` and only trusts keychain anchors. The CA is name-constrained to `api.github.com`/`uploads.github.com` and can be revoked with `fader sandbox trust --remove`.
- **Optional merge policy:** Create `~/.fader/policy.json` to enforce reviews or interactive merges:

  ```json
  { "requireReview": true, "forbidYes": true }
  ```

- **Other defaults:** See [Reference](reference.md#configuration) for `defaultModel`, `defaultThinking`, `notify`, `prompts.commit`, `prompts.pullRequest`, `prompts.report`, `prompts.riskAddendum`, `terminal.backend`, and `worktree.cloneDirs` (APFS copy-on-write cloning of `node_modules` into worktrees).

## Where to go next

- Delegate a task: [`fader spawn`](workflows.md#headless-workers)
- Turn Linear issues into PRs: [Linear integration](workflows.md#linear-integration)
- Run agents in parallel: [Parallel workers](workflows.md#parallel-workers)
- Automated review: [Review workflow](workflows.md#review-workflow)
- Interactive dashboard: [`fader ui`](reference.md#observe-and-monitor)
- Semantic diff walkthroughs: [`fader walkthrough`](workflows.md#semantic-review-walkthroughs)
- Adversarial verification: [`fader challenge`](workflows.md#adversarial-verification)
- Monitor and recover: [Execution](execution.md)
