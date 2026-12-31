# Workflows

Delegate work to background workers, turn Linear issues into pull requests, run agents in parallel, and add automated review. For setup, see the [Quickstart](quickstart.md). For the security model behind these workflows, see [Security](security.md).

## Headless workers

`fader spawn` runs Pi in JSON mode, streams events into the pane, and exits when the run finishes. The default closing instruction asks the worker to commit with `git add -A && git commit` and stop; a profile's `closing: "pr"` pushes and opens draft pull requests instead. Whether a worker can push at all depends on the `gh` tool grant and the token's write access — workers never see credentials; pushes authenticate orchestrator-side.

Workers branch from the default merge target, or from `--base` when supplied. New task worktrees are created after a best-effort fetch of each repo's remotes: a local base branch that is behind its remote-tracking counterpart forks from the remote ref instead (for example `main` → `origin/main`), while unpushed local commits still win. A failed fetch (offline) warns and falls back to local refs.

```sh
fader spawn fix-login --prompt-file prompts/login.md

# Each worker gets its own worktree, branch, and session.
fader spawn bug-1 --prompt "Fix the off-by-one in quota.ts and add a test."
fader spawn bug-2 --prompt "Fix the stale cache in user.ts."

fader status --deep
fader wait bug-1
fader diff bug-1
fader merge bug-1 --yes
```

Workers can be merged independently when their changes do not overlap.

## Model-initiated escalation (`ask_human`)

A headless worker that hits a genuine ambiguity — a missing requirement,
conflicting instructions, an unsafe choice between materially different
designs — can pause and ask instead of guessing. The worker extension
exposes an `ask_human(question, context?, options?)` tool that blocks the
run until a human answers:

```sh
# The worker is blocked at status needs_input; fader status/watch/ui show it.
fader status
fader watch
fader ui                     # press A on the selected task

# Deliver an answer — the blocked tool call resumes immediately.
fader answer fix-login "Keep the legacy field; add a migration later."

# Omit the response for an interactive prompt (numbered options included).
fader answer fix-login
```

When the tool is called, the extension writes the request into the
sandbox-writable worker run directory. The detached supervisor then:

- persists the question, context and options on the task record in
  `tasks.json` and transitions the status to `needs_input`;
- sends a macOS notification with the task slug and question summary
  (respecting `notify` in `~/.fader/config.json`);
- pauses execution-monitor timers (`PauseClock` excludes the waiting time
  from run limits and resets command-backstop windows). A blocked question
  is not a stall: no recovery, backstop, stall warning or budget limit can
  fire while the human is thinking.

`fader answer` writes the response to the run directory, clears `needsInput`
and restores `running`; the extension reads the answer and returns it as
the tool result. If monitoring is disabled (`--monitor=off`), `ask_human`
still works — only the monitor pause machinery is absent. If the worker is
stopped while waiting, the pending question is cleared as stale.

## Read-only investigation and audit reports

Some tasks should inspect code without changing it: security reviews, bug
triage, dependency audits, architecture questions. `--read-only` (or
`readOnly: true` in a profile) runs the worker with the task worktree(s)
denied for writes by the macOS Seatbelt sandbox. No commits are created and
no pull request is opened.

```sh
fader spawn auth-audit --read-only \
  --prompt "Audit the authentication flow for authorization bypasses."

# The read-only run appends report conventions instead of the commit/PR
# conventions. Its final assistant response is saved verbatim to:
#   ~/.fader/projects/<repo-key>/reports/auth-audit.md
fader report auth-audit
```

`--read-only` implies `closing: "none"`. Report conventions come from
`DEFAULT_REPORT_CONVENTIONS` in `src/lib/conventions.ts` and can be replaced with
`prompts.report` in `~/.fader/config.json`, using the same precedence as
`prompts.commit` and `prompts.pullRequest`. They ask for the verdict first,
exact `file:line` evidence, a compact table for 3+ findings, and a final
`## Scope and gaps` section. A task prompt or profile that specifies another
output format (JSON, ticket drafts) wins. `--raw` suppresses the report
conventions but still tells the worker that its final response is the report.

A profile makes the flow repeatable:

```jsonc
{
  "profiles": {
    "security-audit": {
      "prompt": "Audit the authentication flow for authorization bypasses.",
      "closing": "none",
      "readOnly": true
    }
  }
}
```

```sh
fader spawn auth-audit --profile security-audit
fader wait auth-audit
fader report auth-audit
```

Failed read-only runs re-run read-only with `fader retry`. `fader report` prints
the saved Markdown report; it fails until the run completes or when the run
produced no final text. Read-only cannot be combined with `--plan`.

## Plan-first execution

High-risk tasks — large refactors, schema migrations, security-sensitive
changes — deserve a reviewable plan before any code is written. `--plan`
(or `plan: true` in a profile) runs the worker plan-first:

```sh
fader spawn big-refactor --plan --prompt "Split auth.ts into modules."

# The planning worker runs READ-ONLY: the sandbox denies writes to the
# worktree, so nothing can be committed or edited. Its final response —
# a concise Markdown plan with files to touch, key invariants, edge cases
# and risk notes — is saved to:
#   ~/.fader/projects/<repo-key>/plans/big-refactor.md
# and the task stops at status awaiting_approval.

fader status big-refactor --deep
fader plan big-refactor            # read the plan
fader plan big-refactor --edit     # or adjust it in your editor

fader approve big-refactor         # implement the (possibly edited) plan
```

`fader approve` transitions the task out of `awaiting_approval` and spawns
the implementation worker with the plan pinned to its prompt: the original
task prompt, then the plan's full text, then the usual conventions and
closing instruction. The planning run's model, thinking level and profile
are reused, so the approved worker behaves like the spawn you originally
asked for.

The gate is human: nothing is committed and no implementation starts until
you approve. Failed planning runs re-run as plan runs (`fader retry`); a
completed plan waits for approval. Approval is atomic — concurrent `fader
approve` invocations cannot double-spawn — and if the launch fails before
any resource is created, the task stays awaiting approval and `fader approve`
can be re-run. Plan-first composes with profiles (a profile with `plan:
true` plans every spawn; `--plan` on the command line always wins) and with
`--review` (the review launches after the approved implementation
completes).

## Profiles

A profile is a named workflow preset in `~/.fader/config.json` that turns a
repeatable headless flow into one command:

```sh
fader spawn --issue acme-123 --profile bug-fix
```

```jsonc
// ~/.fader/config.json (profile shown with all fields; every field is
// optional and explicit CLI flags win over profile values)
{
  "profiles": {
    "bug-fix": {
      "repos": ["~/projects/core", "~/projects/web-app"],
      "promptFile": "~/.fader/profiles/bug-fix.md",
      "closing": "pr",
      "review": false,
      "adversarial": false,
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
| `params` | Declared custom parameters for `--param key=value`: each entry may set `required`, `default`, and `description`. Reserved `--issue` names cannot be used. |
| `sandbox.allowedHosts` | Additional exact network destinations for tasks spawned with this profile, unioned with the global `sandbox.allowedHosts`. Supports `{{param}}` interpolation; wildcards are rejected. |
| `closing` | Closing instruction appended after the conventions document: `commit` (default) commits and stops; `pr` commits, pushes and opens **draft** pull requests; `none` omits the closing (the profile's prompt handles closure itself). `readOnly: true` forces `none`. |
| `review` | Opt into the implementation → review workflow (like `--review`). |
| `plan` | Plan-first execution (like `--plan`): the spawn produces a reviewable plan and stops at `awaiting_approval`; `fader approve` implements it. |
| `readOnly` | Read-only investigation/audit run (like `--read-only`): worktree writes denied, report conventions instead of commit/PR conventions, final response saved under `reports/`. Implies `closing: "none"`. |
| `adversarial` | Run `fader challenge` automatically after a successful implementation (like `--adversarial`). |
| `model` / `thinking` | Defaults for tasks spawned with this profile. |
| `cloneDirs` | Untracked directories APFS-cloned into new worktrees (overrides `worktree.cloneDirs`). See [Reference](reference.md#configjson). |

### Profile parameters and network hosts

A profile can declare parameters instead of hard-coding every run's target.
`--param key=value` is repeatable; missing required parameters fail the
spawn with their description, omitted optional parameters use their default,
and unknown keys fail rather than being silently ignored. `--param` without
`--profile` is an error, and the reserved `--issue` names (`issue`, `title`,
`slug`, `linearBranch`) cannot be declared as params.

```jsonc
{
  "profiles": {
    "pentest": {
      "prompt": "Probe the local API at [IP_ADDRESS]:{{port}}. Focus: {{scope}}.",
      "params": {
        "port": {
          "required": true,
          "default": "4199",
          "description": "Port the local API listens on"
        },
        "scope": {
          "default": "authorization",
          "description": "Area to probe (authorization, injection, ...)"
        }
      },
      "sandbox": {
        "allowedHosts": ["[IP_ADDRESS]:{{port}}"]
      },
      "closing": "none",
      "readOnly": true
    }
  }
}
```

```sh
fader spawn api-pentest --profile pentest --param port=4199 \
  --param scope="tenant isolation"
```

Local Docker Compose pentest loop:

1. Start the stack on the host:

   ```sh
   docker compose -f .dev/docker-compose.pentest.yml up -d
   ```

2. Spawn the read-only profile against it:

   ```sh
   fader spawn api-pentest --profile pentest --param port=4199
   ```

3. Wait for the worker, read the report, then tear the stack down:

   ```sh
   fader wait api-pentest
   fader report api-pentest
   docker compose -f .dev/docker-compose.pentest.yml down -v
   ```

Replace `[IP_ADDRESS]` with the host or IP you are authorized to test; the
entry is validated and normalized when the profile is used.

`{{port}}` and `{{scope}}` are substituted in the profile's
`prompt`/`promptFile` alongside the `--issue` placeholders. Unknown
placeholders still fail the spawn. The same values interpolate into
`sandbox.allowedHosts`; entries are normalized to an exact host or
`host:port` (a full URL is reduced to its host and port) and merged with the
global `sandbox.allowedHosts` for this task only. Wildcards and malformed
host/port strings are rejected.

Resolved params are persisted on the task record. `fader retry` (and
`fader approve` for plan-first tasks) reuses them automatically, so a failed
pentest run needs no repeated `--param` flags.

## Linear integration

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
must not silently change meaning. Custom profile params use the same
`{{name}}` syntax; declared params and `--issue` placeholders can appear in
the same prompt. A slug passed explicitly always wins over the issue-derived
one. The resolved identifier is stored on the task record.

The issue lookup, the prompt, and the closing instruction are complementary:
the profile's prompt file drives the WORK (look up the bug via the `linear`
CLI — the sandbox grants workers brokered linear access — fix it, then update
the Linear issue with a summary comment; treat that last step as best-effort
and never fail the run over it), while `closing` handles the publish step.
The `pr` closing requires the `gh` tool grant (push + api.github.com via the
sandbox gateway); the draft state is deliberate — marking a PR ready for
review is a human decision.

## Parallel workers

Create one task per repo. `--repo` selects the project where the task lives; it does not accept a list. Use `--context` to give a worker read-only access to another task's worktree through its prompt.

```sh
# Task 1: fix-api in core. Its worktree is ~/projects/core.worktrees/fix-api.
fader --repo ~/projects/core spawn fix-api --prompt-file prompts/api.md

# Task 2: fix-ui in web-app. --context adds the other worktree path to the
# prompt as a read-only reference. This worker can read API shapes but cannot
# modify the core worktree.
fader --repo ~/projects/web-app spawn fix-ui --prompt-file prompts/ui.md \
  --context ~/projects/core.worktrees/fix-api
```

Run the first task before the second so the referenced worktree exists. Review, merge, and clean each task separately.

If a worker needs to build against an unreleased sibling (for example, with `npm install file:~/projects/core.worktrees/fix-api`), put the setup instructions in its prompt. It can install the dependency in its own worktree without modifying the other repo.

Commands such as `fader diff`, `fader merge`, and `fader start` search all project state directories for a task. If a slug is ambiguous, specify `--repo`.

## Multiple repositories

Task state is stored per repo. Use the global `--repo` flag to target a project.

### One agent across several repos

Pass a colon-separated `--repos` list, with the primary repo first. One agent works through the repos in order and receives a workspace map and per-repo commit instructions.

```sh
fader spawn fix-login --repos ~/projects/core:~/projects/web-app \
  --prompt-file prompts/login.md

fader wait fix-login
fader diff fix-login
fader merge fix-login --yes
fader clean fix-login --yes
```

The first repo is where the agent starts and the first one merged. Put dependencies first (for example, `core` before `web-app`).

All repos are validated before any worktrees are created. In an interactive session, Pi occupies the right half of the window; the left half contains one unsandboxed shell pane per repo. Seatbelt applies only to the agent pane.

### Per-repo base refs

In a multi-repo task a stacked branch often exists in only one repo. Scope a `--base` ref to a repo by its directory basename; repos without a match keep their default merge target:

```sh
fader new acme-1234-move-totals-to-sql \
  --repos ~/projects/core:~/projects/web-app \
  --base core:fader/acme-1200-update-dashboard-values
```

Comma-separate entries to scope several repos (`--base core:fader/x,web-app:fader/y`). Every repo's resolved base is validated before any worktree is created — an invalid ref fails atomically with a per-repo report instead of leaving earlier worktrees half-created with no task record for `fader clean` to find. Each repo is fetched first (best-effort); scoped local branches that are behind their remote counterparts resolve to `<remote>/<ref>`.

### Empty (no-commit) repos

A repo with no commits (`git init` only — unborn HEAD, no refs) has nothing to base a branch on, so `fader new` creates its worktree as an orphan: the `fader/<slug>` branch starts empty and gets its history from the first commit made in the worktree. The task record marks the repo `unborn` and its base names the not-yet-existing default branch. An explicit `--base` targeting an empty repo is rejected atomically — no ref can exist in it.

### Adopting existing branches

`fader new` adopts an existing `fader/<slug>` branch instead of failing: a missing worktree is checked out from the branch, and a worktree already at the standard path is registered as-is. The recorded diff base is the explicit `--base` when given, otherwise the merge base with the default merge target (pass `--base` explicitly for stacked branches). Re-running `fader new` for an already-registered task reports it instead of erroring. This also recovers partial multi-repo runs: an orphan branch in one repo is adopted while missing branches are created fresh in the others.

Merges run sequentially and stop on the first failure. If the second repo conflicts, the first remains merged and the conflict must be resolved manually. If a worker fails partway through, earlier repos may be committed while later ones are incomplete. `fader diff` shows each repo's state.

## Review workflow

Use `--review` with `fader spawn` or `fader start` to run implementation followed by automated review.

- Review starts only when implementation is classified as `completed`. For `spawn`, that is when the worker exits; for `start`, it is when you exit Pi.
- A detached supervisor launches the reviewer. An atomic compare-and-swap under the state lock prevents duplicate launches after repeated events, restarts, or `fader doctor --fix`.
- Failed, interrupted, and unknown implementation runs are not reviewed.
- The reviewer gets a frozen snapshot of each repo: committed state plus copies of uncommitted and untracked files as they were at launch. It can run read-only checks such as tests and typechecks, but can only modify `findings.md`.
- Findings use one section per issue: `### [blocking | minor | info] <title>`. Cross-repo inconsistencies are blocking.
- Findings are stored at `~/.fader/reviews/<task-id>/<run-start>/findings.md`. `fader review <slug>` shows the stage, status, and severity counts.
- Review workers use the sandbox but receive no tool grants, gateway MITM, broker access, or tokens.
- Failed reviews stay failed. Use `fader review <slug> --retry` to retry, `--force` to start a review regardless of implementation state, or `--restart` to replace a review that is running, stuck, finished, or failed.
- A review stuck in `running` is replaced with `fader review <slug> --restart`. The old run is marked interrupted, its pane/process tree is stopped, and a new review generation is claimed so the old supervisor cannot record over the new run.
- `fader wait` waits for both implementation and review unless `--impl-only` is supplied.

### Interactive pre-PR loop

`fader review --wait` turns the review into a local pre-PR check: it blocks
until the reviewer exits, prints the status, severity counts and
`findings.md`, and exits non-zero when the review fails, times out, or has
blocking findings (exit 2).

```sh
fader review fix-login --force --wait     # review now; print findings
fader restart fix-login --from-review     # seed the blocking findings as
                                        # the next turn in the live session
# fix the code with the agent, then:
fader review fix-login --force --wait
```

To leave part of the review for later, select findings by their 1-based
position in `findings.md`:

```sh
fader restart fix-login --from-review --ignore 2,4   # fix everything except 2 and 4
fader retry fix-login --from-review --only 1,3       # fix only 1 and 3
```

`--only` and `--ignore` are mutually exclusive and require `--from-review`.
Minor findings that are not filtered out still ride along as optional.

`fader start --from-review` is the same seed for a task whose session is not
live yet. Both interactive forms resume the pi conversation by default
(`--fresh` starts a new one) and do NOT enforce
`execution.recovery.maxReviewFixAttempts` — that cap only bounds the
headless loop.

### Headless loop

When a review reports blocking findings, feed them back into the
implementation worker:

```sh
fader retry fix-login --from-review
```

The fix run is reviewed again, and the loop is bounded by
`execution.recovery.maxReviewFixAttempts` (default 2).

In `fader ui`, press `v` to restart the selected task's review (the Review
tab opens; this also works for a stuck review) and `f` to open the
review-findings checklist. It lists blocking
and minor findings with their suggested remediation, all checked initially.
Use `j/k` to move, `J/K` to scroll long suggestions, `space` to toggle a
finding, `a` to select/deselect all, `enter` to dispatch, and `esc` to
cancel. The same fix pass runs (`fader restart
--from-review` for an interactive task, `fader retry --from-review` for a
headless one), with unchecked findings passed as `--ignore`, so minor
findings can be excluded individually. At least one blocking finding must
stay checked. `f` shows a status message when the latest review has no
blocking findings.

Set `requireReview: true` in `~/.fader/policy.json` to prevent merges without a completed review workflow.

## Adversarial verification

A passing test suite is not proof that the implementation is correct or that
the tests are meaningful. `fader challenge` attacks a completed task from three
angles, all local-first and all inside a **disposable detached worktree** at
the task's current HEAD. The task's real worktree and branch are never
modified, and the ephemeral checkout is removed on exit or error.

```sh
fader challenge fix-login
fader challenge fix-login --focus "tenant isolation"
fader challenge fix-login --mode mutate     # deterministic mutation testing only
fader challenge fix-login --mode attack     # agentic attacks only

# Or run the whole challenge automatically after implementation:
fader spawn fix-login --prompt "..." --adversarial
# a profile may set adversarial: true
```

### Phase 1 — diff-scoped mutation testing

The challenge parses the task's diff against its merge-base and selects
added/modified executable lines in non-test source files. It skips comments,
imports and test files, then applies small deterministic single-line mutations
one at a time: `===`/`!==`, `>`/`<=`, `&&`/`||`, negated `if` conditions,
removed early `return`/`throw` guards, and boolean flips.

For each mutant it runs the repository's own verification command and records:

| Result | Meaning |
|---|---|
| `killed` | Tests failed — the suite noticed the change. |
| `survived` | Tests still passed — a weak assertion or a missing test. |
| `timeout` | The test command exceeded the per-mutant deadline. |
| `error` | The mutant could not be evaluated (no command, stale line, baseline failure). |

Mutants are capped by `execution.challenge.maxMutants` (default 25) and
prioritised toward security and branching logic. If the unmutated baseline
already fails, mutants are reported as `error`, never as false survivors.

### Phase 2 — attack tests and matrix/property probing

A sandboxed Pi worker runs in the same disposable worktree under the existing
Seatbelt profile. It reads the diff and any surviving mutants and:

1. writes targeted reproduction tests for concrete high-risk failure modes —
   authorization bypasses, cross-tenant leaks, boundary/off-by-one errors,
   state corruption, and unhandled error paths (`--focus` narrows this);
2. writes fast cartesian-product or property tests whenever the diff changes
   a pure policy, permission check, validator, parser, or calculation — for
   example sweeping `actorRole × tenantMatch × targetState × edgeValues` and
   asserting the core invariants across the full matrix;
3. runs everything with the repository's verification commands.

The host re-runs every reported failing command. Only commands that actually
exit non-zero are reported as **verified breaks**. Everything else is kept
separately as an unverified concern.

### Verdict, artifacts and the retry loop

The overall verdict is:

- `broken` — at least one verified failing attack/matrix test;
- `weak_tests` — no verified break, but at least one surviving mutant;
- `survived` — every attack repelled and every mutant killed.

`fader status <slug>` and `fader ui` surface the verdict. Artifacts live under
`~/.fader/projects/<repo-key>/challenges/<task-id>/`:

```text
report.md             verdict, verified breaks, surviving mutants, concerns
mutants.json          every mutant and its classification
surviving-mutants.json file:line + diff snippet for weak-test locations
attack-report.json    host-verified breaks + unverified concerns
reproduction.patch    generated tests that fail against the implementation
```

The artifact files are host-owned, written atomically with no-follow semantics,
mode `0600`, and passed through the standard secret-redaction rules. The
worker-writable attack/verification scratch dirs (including their seeded
`pi-agent/auth.json` credential copies) are removed after the run; only the
five artifact files remain. `fader clean <slug>` removes the challenge tree with
the rest of the task state. Both mutation tests and host re-verification run
inside Seatbelt, never as raw host commands.

When the verdict is `broken` or `weak_tests`, feed everything back into the
implementation worker:

```sh
fader retry fix-login --from-challenge
```

The follow-up contains the verified failing tests, matrix counterexamples,
surviving-mutant locations, and the reproduction test patch. The worker must
fix the implementation and harden the weak tests, then commit. It refuses a
`survived` challenge (nothing to fix), an active worker, or a task without
artifacts.

## Semantic review walkthroughs

A diff in path order is slow to review. `fader walkthrough` groups the same
scope `fader diff` shows — the merge-base diff, uncommitted changes and
untracked files — into a logical reading order: core design, policy and
domain changes first, wiring and callers next, tests after the code they
cover, and mechanical edits last.

```sh
fader walkthrough fix-login
fader walkthrough fix-login --json
fader walkthrough fix-login --refresh
fader walkthrough fix-login --ask "Where is the redirect target validated?"
```

A read-only Pi pass does the grouping inside the read-only Seatbelt profile:
the worktree is readable and never writable, and nothing is committed. Each
cited file is followed by the relevant diff hunks, with git-style colors on
an ANSI terminal. The result is cached at
`~/.fader/projects/<repo-key>/walkthroughs/<task-id>.json`, keyed by the task's
current HEAD commit. A new commit invalidates the cache automatically;
`--refresh` regenerates it anyway, for example after uncommitted edits.
`--ask` is never cached: it answers from the worktree and diff with exact
`file:line` citations.

If the model pass fails or its output does not satisfy the walkthrough
schema, the command lists the changed files in path order and does not cache
the fallback. Nothing about the task or worktree changes.

In `fader ui`, tab `4 Walkthrough` previews the cached walkthrough with
collapsed diff placeholders (`[1] ▸ diff: 100 lines`). Press `d` to toggle
all diffs, or `d1`, `d12`, … (Enter commits immediately; a short pause
auto-commits) to toggle one numbered diff. Clicking a numbered diff line
toggles it too. Press `w` to generate it when the pane says none exists or
that HEAD moved. Generation runs inside the dashboard: the pane shows a
progress message and keeps model errors or fallback warnings on screen. Press `?` to ask a question: the
dashboard suspends, prompts for the question, prints the cited answer with
the terminal attached, and waits for Enter before restoring the dashboard.

## Pull request feedback

Once a worker has opened a PR, reviewers and CI can find problems that need
another pass. `fader sync-pr` turns that remote feedback into the next worker
assignment instead of copy-pasting comments by hand:

```sh
fader sync-pr fix-login                  # unresolved comments + failed CI
fader sync-pr fix-login --comments-only  # review feedback only
fader sync-pr fix-login --ci-only        # failed GitHub Actions only
fader sync-pr fix-login --dry-run        # show the exact prompt, launch nothing
```

The command finds the open PR whose head is the task's branch (`fader/<slug>`)
through the orchestrator's brokered `gh` credential — the same
`ghToken`/`FADER_GH_TOKEN` used by the sandbox grant, never exposed to the
worker. It collects every unresolved review thread (file path, line, author,
comment body) and every failed GitHub Actions check with a failure log,
truncated per check so the prompt stays within a sensible token budget.

The previous Pi conversation is resumed by default, so the agent keeps the
context of the work that produced the PR; `--fresh` starts a clean
conversation. The composed follow-up asks the agent to address every finding,
run the relevant tests, commit, and push to the existing PR branch. It does
not open another PR or merge.

`fader sync-pr` refuses rather than launching an empty run when there is no open
PR, when `gh` is not configured, when the task's worker is active, when both
filters are supplied, or when the selected feedback is empty. `--dry-run`
fetches and formats the feedback but creates no session or worker run.

## Context directories

Give agents read-only reference to code outside the task's worktrees — a
sibling change they depend on, API docs, generated schemas:

```sh
fader start fix-login --context ~/projects/core.worktrees/fix-api:~/docs/api
fader edit fix-login --add-context ~/projects/core.worktrees/fix-api-2
fader edit fix-login                # list
fader edit fix-login --rm-context ~/docs/api
```

Context dirs are injected as a system-prompt appendix (READ-only reference —
agents must not modify anything there; all `.env*` files inside them,
including nested ones, are unreadable to agents, same as in worktrees) and
persist on the task record. Headless workers get the same note in their
prompt.

To apply `fader edit` changes to a live session:

```sh
fader restart fix-login
```

`fader restart` relaunches the agent pane in the SAME session and RESUMES the
pi conversation — the chat survives (pi sessions are files; restart copies
the session file into the new run's agent dir when sandboxing is on). Use
`fader stop` + `fader start` only when you want a deliberately fresh
conversation.
