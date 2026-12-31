# Security

How `fader` lets agents do useful work without handing them unrestricted access to your environment: sandboxing, the network gateway, credential brokers, and the audit trail.

## The model

Workers never hold credentials. Secrets are resolved by the orchestrator and passed to server-side services over a one-time stdin handshake; workers see only dummy tokens, port numbers, and certificate paths. Network access and pushes go through orchestrator-side services. Merges require human approval and stay local: `fader merge` never pushes.

Workers can push when the `gh` tool grant is enabled and the token allows writes — or when you prompt an interactive agent to. What a worker can never do is read the token. Pushes use SSH through the audited sandbox gateway and require per-use 1Password approval.

## Merge policy

The default policy is permissive. Configure stricter merge rules in `~/.fader/policy.json`:

```json
{
  "requireReview": true,
  "forbidYes": true
}
```

- `requireReview` blocks merges without a completed review workflow.
- `forbidYes` blocks `fader merge --yes` and requires interactive confirmation.

## Merge audit

Each successful `fader merge` appends a signed, hash-chained entry to `~/.fader/audit/merges.jsonl`. Run `fader audit --verify` to verify the log.

The signing key is stored at `~/.fader/audit/key`. This protects against casual tampering, not an attacker with full access to the user account.

## Network sandbox

Workers run under macOS Seatbelt by default. Use `--sandbox=off` to disable it.

All network traffic goes through a task-scoped localhost proxy. Unknown destinations trigger a macOS approval dialog:

- **Allow for this run** — allow in memory for the current run.
- **Always (this task)** — save the decision in task state.
- **Always (all tasks)** — add the host to `sandbox.allowedHosts` in `config.json`.
- **Deny** — block the connection.

The gateway displays the dialog outside the worker sandbox. If there is no response within 60 seconds, the connection is denied. A denied host is not prompted for again during that run.

Decisions are recorded in `net-log.jsonl`, including cases where no approval UI is available during manual gateway runs.

For HTTPS CONNECT, the dialog sees only the host and port. The request path stays inside the encrypted tunnel.

### Per-profile allowed hosts

A workflow profile may add destinations for its tasks:

```jsonc
{
  "profiles": {
    "pentest": {
      "params": { "port": { "required": true, "default": "4199" } },
      "sandbox": { "allowedHosts": ["[IP_ADDRESS]:{{port}}"] }
    }
  }
}
```

These entries are unioned with the global `sandbox.allowedHosts` for that
task only (the global list is never modified). `{{param}}` values are
interpolated first, then every entry is normalized to an exact host or
`host:port`; a full URL is reduced to its host and port. Wildcards,
credential-bearing URLs, and malformed host/port strings are rejected before
the task or gateway sees them. Profile entries are persisted on the task,
so `fader retry` reuses them, and `host:port` entries extend the permitted
ports for that task.

Because profile entries are explicit and exact, they may name a private or
IP-literal destination for local API testing even though the global gateway
rejects IP literals and private DNS by default. No wildcard or broad range
is accepted, and every connection is still audited in `net-log.jsonl`.

Local test stacks (such as `.dev/docker-compose.pentest.yml`) are
intentionally started by the developer on the host, not by `fader`. The
harness never executes repo-defined compose or test code outside Seatbelt;
the profile only grants the worker network access to the running stack.

## Run-dir trust boundary

A worker's run directory is writable by the worker: the Pi extension needs it
for monitor evidence, `ask_human` IPC, and the model-authored handoff. The
supervisor therefore treats those files as untrusted input.

Authoritative launch and evidence artifacts — `run.sh`, `env.sh`,
`events.jsonl`, `exit-code`, `execution.json`, checkpoints, sandbox profile
copies, and sub-agent captures/usage — live in a sibling `.trusted` tree
outside every worker-writable path. The supervisor writes temp files there,
replaces run-dir mirrors with atomic renames, and reads with `O_NOFOLLOW` so a
worker-created symlink is never followed. Recovery refuses to reuse legacy
worker-writable `run.sh`/`env.sh`; such runs need a fresh spawn.

This protects against a malicious worker using the unsandboxed supervisor as a
confused deputy. It does not make the worker's own worktree or task outcome
trustworthy in an adversarial sense — it prevents the worker from redirecting
supervisor reads/writes to host files outside the sandbox.

Adversarial challenges follow the same rule. The attack worker gets only a
transient, worker-writable run dir; the host reads its report with
`O_NOFOLLOW`, never writes back into that dir, and keeps the normalized,
host-verified `attack-report.json` in the host-owned challenge artifact tree.
Challenge scratch dirs (including copied `pi-agent/auth.json`) are deleted
after the run. Mutation test commands and host re-verification run under the
Seatbelt prefix — a repo test script or adversarial command cannot become an
unsandboxed host execution. Artifact files are mode `0600` and redacted.

## Cross-task read isolation

Workers do not share a read boundary with other tasks:

- `~/.fader` is denied except for the current run directory.
- Paths containing `.worktrees/` are denied, then the current task's
  worktree(s), review snapshot(s), run dir and context dirs are explicitly
  re-opened. Multi-repo runs keep every task worktree writable; plan/read-only
  runs keep them readable but write-denied.
- Context dirs are readable, as intended for reference material.
- **All `.env*` files are denied in every directory**, including nested
  directories and other worktrees. The per-worktree `.env` rules are now a
  second layer, not the only one.

The sub-agent Seatbelt profile applies the same read-isolation and global
`.env` rules. Already-running workers keep the profile they were launched
with; restart or respawn them to pick up the new policy.

## Keychain isolation

The Seatbelt profile blocks reads of keychain databases and access to the `securityd` XPC service. File-read restrictions alone are insufficient because keychain access can use Mach RPC.

Credential helpers such as `osxkeychain` therefore cannot read or store secrets from the worker. Allowing a host such as `github.com` does not expose credentials in the login keychain. TLS through the gateway is unaffected.

## Tool grants

Tool grants are configured in `~/.fader/config.json` and are enabled by default. Workers receive capability pointers, not credentials; secrets stay in orchestrator-side services.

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

- **`gh`** — The task gateway terminates TLS for `api.github.com` and `uploads.github.com` using a short-lived per-task leaf certificate (two-day expiry), then adds the real `Authorization` header server-side. Workers receive a dummy `GH_TOKEN`; the PAT never enters worker memory. The leaf key is passed to the gateway over a one-time stdin handshake, never to disk or the environment.

  The leaf is signed by one machine-local CA in `~/.fader/tls`. The public CA certificate plus the macOS system roots are written to the run directory as `task-ca.pem`; Go ≥ 1.27 and OpenSSL-based tools trust it through `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `CURL_CA_BUNDLE`, and related variables. **Go < 1.27 ignores `SSL_CERT_FILE` on macOS** and uses the platform verifier instead — `gh stack` v0.3.0 ships Go 1.26, so it needs the CA installed as a keychain trust anchor. Run `fader sandbox trust --install` once per machine (user login keychain, SSL policy only; macOS shows a one-time authorization dialog, no sudo). `fader sandbox trust --remove` revokes it, and `fader sandbox trust` prints status.

  The CA private key is mode `0600`, name-constrained to those two GitHub hosts (a leaked key cannot impersonate arbitrary sites), and the Seatbelt profile denies workers reads of `~/.fader/tls`.

  Each run gets a private `GH_CONFIG_DIR` because the host `~/.config/gh` is inaccessible inside the sandbox. GitHub HTTPS remotes are redirected to SSH, and a per-run SSH config routes connections through the gateway's CONNECT proxy. Connections are logged. Host keys are pinned from the host's `known_hosts`; unpinnable hosts are rejected.

  SSH authentication uses the 1Password agent socket through `IdentityAgent`, with per-use approval. No `~/.ssh` files or `SSH_AUTH_SOCK` are exposed.

  The token comes from `FADER_GH_TOKEN` (the legacy `DEV_GH_TOKEN` name is still accepted as a fallback) or `ghToken` (an op-read reference or literal; references are preferred). There is no fallback to `gh auth token`, which would expose the user's full CLI token to a compromised worker. Without a token, `gh` runs unauthenticated. SSH pushes can still work when the grant and agent socket are available.

- **`linear`** — `LINEAR_GRAPHQL_ENDPOINT` points the CLI to a localhost credential broker. The broker forwards requests to `api.linear.app` with the real key; the worker receives a dummy `LINEAR_API_KEY`. A per-run `XDG_CONFIG_HOME` avoids startup failures caused by the inaccessible host `credentials.toml`. Forwarded calls are logged in `net-log.jsonl`. The key comes from `FADER_LINEAR_API_KEY` (the legacy `DEV_LINEAR_API_KEY` name is still accepted as a fallback) or `linearToken`.

- **`onePasswordSigning`** — Allows access only to the 1Password agent socket, enabling `op-ssh-sign` commit signing without exposing the private key. Signing and SSH authentication follow the user's 1Password approval settings.

A compromised worker can still make GitHub or Linear calls through the gateway or broker. That access is required by the granted tools. It cannot extract credentials for offline use or use them outside the sandbox. Access can be revoked at the gateway or broker.

Review workers receive no grants, brokers, MITM gateway, or dummy tokens. The sandbox also blocks reads of Linear's plaintext credentials at `~/.config/linear/credentials.toml`.

## Log redaction

Worker event logs (`events.jsonl`), gateway audit logs (`net-log.jsonl`), the telemetry ledger (`~/.fader/telemetry/runs.jsonl`), and `fader challenge` artifacts pass through the same secret-redaction helpers, covering API keys, tokens, passwords, and private keys. Redaction limits exposure; it does not replace the network gateway.
