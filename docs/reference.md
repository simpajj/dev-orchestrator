# Reference

Complete command and configuration reference. `fader --help` gives a one-screen overview; `fader help <command>` — or `fader <command> --help` — prints full options and behaviour for one command. This page mirrors that detailed level.

## Commands

### Create and delegate

```text
fader new <slug> [--base <ref>[,<repo>:<ref>…]] [--repos <path>[:<path>…]]
            [--dry-run]
    Create worktree(s), branch(es) named fader/<slug>, and a task.

    --base <ref>[,<repo>:<ref>…]
        Base ref to branch from. A bare ref applies to every repo; a
        "name:ref" entry scopes a ref to the repo whose directory basename
        matches "name".
    --repos <path>[:<path>…]
        Create a multi-repo task: one worktree per repo, primary repo first.
        Works from anywhere (no cwd repo needed).
    --dry-run
        Print what would be created without creating anything; also reports
        conflicts (missing base ref, taken worktree path) and which
        cloneDirs directories would be cloned into the worktree.

    Re-running for an already-registered task is idempotent — it reports the
    existing task instead of failing. An existing fader/<slug> branch is
    adopted rather than recreated.

    Base freshness: before a new branch is created, fader new fetches every
    configured remote of that repo (best-effort, 30s per remote). If the
    local base branch is behind its remote-tracking counterpart, the
    worktree forks from the remote ref instead (main → origin/main) and
    the task records that as its base. Unpushed local commits still win
    (local ahead or diverged). A failed fetch warns and falls back to the
    local refs, so offline work keeps going. --dry-run does not fetch; it
    resolves against the refs currently on disk. fader spawn creates
    worktrees the same way.

    When a worktree is created, directories listed in worktree.cloneDirs
    (~/.fader/config.json; per-profile override profiles.<name>.cloneDirs) are
    cloned from the main repo into it with `cp -c -R` — macOS APFS
    copy-on-write, near-zero cost and no data duplication. Intended for
    untracked dependency directories such as node_modules. Entries must be
    relative paths that stay inside the repo root; .env* paths are never
    cloned (the sandbox denies workers read access to them). A failed clone
    (e.g. cross-volume) logs a warning and continues — worktree creation
    never fails because of it. fader spawn creates worktrees the same way.

fader spawn [slug] --prompt "..." | --prompt-file <path> [--issue <linear-id>]
          [--profile <name>] [--param <key>=<value> ...]
          [--base <ref>] [--model <id>] [--thinking <level>]
          [--raw] [--context <path>] [--repos <path>[:<path>…]]
          [--sandbox=off] [--review] [--adversarial] [--plan] [--read-only]
          [--backend auto|rex|tmux]
          [--fallback-model <id>] [--fallback-thinking <level>] [--monitor=off]
          [--dry-run]
    Create the task if needed and start a headless worker. New tasks fetch
    their repos' remotes first and fork from current upstreams (see fader
    new); existing tasks are reused as-is. The run streams
    into the session pane and is captured on disk. The default closing has
    the agent commit and stop; a profile's closing: "pr" pushes and opens
    draft pull requests instead — and whether a push is possible at all
    depends on the gh tool grant. Workers never see credentials: pushes
    authenticate orchestrator-side (per-use 1Password approval). The slug is
    optional with --issue: the task id is then derived from the Linear
    issue's branch name.

    --prompt "..." / --prompt-file <path>
        The task for the agent, inline or read from a file.
    --issue <linear-id|url>
        Resolve a Linear issue before the task exists: the task slug comes
        from the issue's branch name, and the {{issue}}, {{title}},
        {{slug}} and {{linearBranch}} placeholders in the prompt are
        substituted. Unknown placeholders fail the spawn.
    --profile <name>
        Apply a workflow profile from ~/.fader/config.json: repos, prompt,
        custom params, sandbox.allowedHosts, closing instruction, review
        opt-in, plan-first or read-only mode, model, thinking. Explicit
        flags win. See docs/workflows.md "Profiles".
    --param <key>=<value>
        Set a custom parameter declared by the profile (repeatable). A
        missing required param fails before launch with its description;
        omitted optional params use their default. Unknown keys, reserved
        --issue names (issue/title/slug/linearBranch), and --param without
        --profile fail. {{key}} placeholders are substituted in the
        profile prompt/promptFile and sandbox.allowedHosts. Resolved values
        persist on the task, so fader retry/fader approve reuse them.
    --model <id> / --thinking <level>
        off|minimal|low|medium|high|xhigh|max; overrides the profile's and
        the config default.
    --review
        Opt into the implementation → review workflow: when the worker
        completes, an agent review launches and fader wait covers both.
    --adversarial
        Run fader challenge automatically after a successful implementation:
        diff-scoped mutation testing plus an adversarial attack/matrix pass
        in disposable detached worktrees. The verdict is stored on the task
        for fader status / fader ui. Profiles may set adversarial: true.
    --plan
        Plan-first execution for high-risk tasks: the worker runs READ-ONLY
        (the sandbox denies writes to the worktree) and produces a concise
        Markdown plan — files to touch, key invariants, edge cases, risk
        notes. The plan is saved to ~/.fader/projects/<repo-key>/plans/
        <task-id>.md and the task stops at status awaiting_approval:
        nothing is committed and no implementation starts. Review the plan
        with fader plan <slug> [--edit], then implement with fader approve
        <slug>. Profiles may set plan: true; --plan on the command line
        always wins.
    --read-only
        Read-only investigation/audit run. Seatbelt denies all writes
        inside the task worktree(s); the commit/PR closing is disabled and
        commit/PR conventions are replaced by report conventions
        (prompts.report). The worker's final response is saved to
        ~/.fader/projects/<repo-key>/reports/<task-id>.md and printed by
        fader report <slug>. Profiles may set readOnly: true; --read-only
        implies closing: "none". Cannot be combined with --plan.
    --base <ref>[,<repo>:<ref>…]
        Branch from this ref instead of the repo's default merge target.
        Remotes are fetched first (best-effort); a local branch behind its
        remote-tracking counterpart is replaced by <remote>/<ref> (see fader
        new).
    --repos <path>[:<path>…]
        Multi-repo task: colon-separated repo paths, primary first (two or
        more via this flag; a profile may also set a single repo).
    --context <path>[:<path>…]
        Read-only related work directories injected into the prompt;
        replaces the task's context list.
    --raw
        Do not append the conventions document or the closing instruction.
    --sandbox=off
        Disable the OS sandbox (on by default; this is the only escape).
    --backend auto|rex|tmux
        Terminal backend for a NEW session (persisted on the task).
    --fallback-model <id> / --fallback-thinking <level>
        Model used when a worker needs a recovery relaunch with escalation
        (second recovery failure). Overrides execution.recovery in config;
        persisted on the task.
    --monitor=off
        Disable execution monitoring for this worker: no loop/language
        detection, no automatic recovery, no command backstops. Outcomes
        are still recorded. Monitoring is on by default (config:
        execution.monitoring).
    --dry-run
        Resolve everything the spawn would resolve — profile settings merged
        with explicit flags (model, thinking, repos, base refs, closing
        mode, review, sandbox, monitoring, fallback model), resolved --param
        values, the merged sandbox.allowedHosts (global + profile), the
        Linear issue and its placeholder substitution (failing on unknown
        placeholders like a real spawn), context dirs, and the exact
        composed prompt (conventions and closing instruction included
        unless --raw) — print a summary followed by the prompt, and exit.
        Nothing is created: no worktree, no branch, no task state entry,
        no terminal session.

    Runs are captured under ~/.fader/projects/<primary-repo-key>/workers/
    <task-id>/<started-at>/ and classified on completion (completed, failed,
    interrupted, unknown) — see docs/execution.md "Run capture". fader retry
    re-runs a failed or interrupted run with its original prompt; a
    completed run belongs to the task (fader spawn again for a new
    assignment). A failed plan-only run re-runs as a plan run; a completed
    one waits for fader approve.

    Every headless worker is supervised by a detached process that watches
    the run's event stream: it detects loops, unexpected-language drift and
    no-progress runs, enforces command and run deadlines, and — when a run
    becomes unhealthy — recovers with a fresh session and a checkpoint
    (bounded attempts, optional fallback model). See docs/execution.md
    "Execution monitoring and recovery"; fader status <slug> shows the run
    summary. A worker that hits a genuine ambiguity can call ask_human;
    the run pauses at status needs_input until fader answer supplies a
    response (see the answer command below).

fader plan <slug> [--edit]
    Print the Markdown plan a plan-only worker produced (fader spawn --plan):
    files to touch, key invariants, edge cases, risk notes.

    --edit
        Open the plan in the user's editor (FADER_EDITOR, VISUAL, or EDITOR;
        vi as fallback). Saving edits changes what fader approve pins to the
        implementation worker's prompt — the plan is read fresh at approval
        time.

    Next: fader approve <slug>.

fader approve <slug>
    Transition a plan-first task out of awaiting_approval and spawn the
    implementation worker with the saved plan pinned to its prompt: the
    original task prompt, then the plan's full text, then the usual
    conventions and closing instruction. The planning run's model, thinking
    level, profile and resolved params are reused.

    Refuses tasks that are not awaiting approval (the planning worker may
    still be running — fader status <slug> --deep), plans that were already
    approved, and missing or empty plan files. The transition is atomic:
    concurrent approvals lose. If the launch fails before any resource is
    created, the task stays awaiting approval and fader approve can be re-run.

fader retry <slug> [--fresh] [--model <id>] [--thinking <level>] [--sandbox=off]
          [--from-review [--only <n,…> | --ignore <n,…>] | --from-challenge]
    Re-run the last headless worker with its ORIGINAL prompt, recomposed
    with current conventions/context/model. The task's profile and resolved
    --param values (including its per-profile sandbox.allowedHosts) are
    reused automatically. Resumes the previous pi conversation when the
    last run did not complete; --fresh starts clean. Refuses completed
    runs, merged tasks, active workers, and tasks whose review is running.

    --from-review
        Re-enter the worker with the LATEST review's findings instead of
        the original prompt (the way back in after a completed run was
        reviewed with blocking findings): blocking findings must be
        addressed; minor findings ride along, clearly labeled
        non-blocking. Resumes the previous pi conversation by default;
        --fresh starts clean. The fix run is itself reviewed again, and
        each --from-review launch counts against a per-task cap —
        execution.recovery.maxReviewFixAttempts (default 2) — so the
        review → fix → re-review loop cannot spin forever. Refuses when
        no review exists, the review is still running, the review wrote
        no findings file, there are no blocking findings, or the cap is
        reached. Findings live in ~/.fader/reviews/<task-id>/<started-at>/
        findings.md.

    --only <n[,n]…> / --ignore <n[,n]…>
        With --from-review, keep or drop findings by their 1-based heading
        position in findings.md (all severities count). Mutually exclusive.
        Minor findings that are not filtered out still ride along as
        optional.

    --from-challenge
        Re-enter a completed run with the LATEST challenge artifacts
        instead of the original prompt: verified failing attack/matrix
        tests, matrix counterexamples, surviving-mutant file:line
        locations, and the reproduction test patch. The worker must fix
        the implementation and harden the weak tests. Refuses when there
        is no challenge, when the verdict is survived (nothing to fix),
        or when the worker is active.
```

### Sessions

```text
fader start <slug> [--model <id>] [--thinking <level>] [--review]
            [--context <dir>[:<dir>…]] [--sandbox=off]
            [--backend auto|rex|tmux] [--fresh]
            [--from-review [--only <n,…> | --ignore <n,…>]]
    Start an interactive Pi session in the task's session. Resumes the
    previous pi conversation unless --fresh is given.

    --model <id> / --thinking <level>
        Override the defaults for this session. Defaults: config
        defaultModel/defaultThinking.
    --review
        Opt into the implementation → review workflow: a second agent
        reviews the work when the implementation finishes.
    --context <dir>[:<dir>…]
        Read-only directories injected into the agent; replaces the task's
        context list (see fader edit).
    --sandbox=off
        Disable the OS sandbox (on by default).
    --backend auto|rex|tmux
        Terminal backend for a NEW session; decided at session creation and
        persisted on the task (auto picks rex when its server runs, else
        tmux).
    --fresh
        Start a new pi conversation instead of resuming the previous one.
    --from-review
        Seed the latest review's blocking findings as the next turn in the
        interactive conversation; minor findings ride along, labeled
        non-blocking. Refuses when no review exists, the review is running,
        or there are no blocking findings. Resumes the conversation unless
        --fresh. The review-fix attempt cap is not enforced for interactive
        sessions (it bounds headless fader retry only).
    --only <n[,n]…> / --ignore <n[,n]…>
        With --from-review, keep or drop findings by their 1-based heading
        position in findings.md (all severities count). Mutually exclusive.
        Minor findings that are not filtered out still ride along as
        optional.

    A session from an earlier run keeps its identity: fader start reuses it
    and resumes the previous pi conversation. fader detach ends the agent but
    keeps the session; fader restart relaunches the agent inside the live
    session.

fader attach <slug> [--no-attach]
    Focus the task. Rex: focus in the app. tmux: take over this terminal;
    --no-attach focuses the pane without attaching.

fader detach <slug>
    End the agent but keep the session. A later fader start relaunches the
    agent in the same session.

fader stop <slug>
    End the agent and destroy the session. The worktree, branch and task
    record are kept — use fader clean to remove those.

fader restart <slug> [--sandbox=off] [--fresh]
             [--from-review [--only <n,…> | --ignore <n,…>]]
    Relaunch the task's agent inside its EXISTING session — this applies
    changes made with fader edit (context dirs). The pi conversation resumes,
    so the agent keeps its memory; --fresh starts a new conversation.

    --from-review seeds the latest review's blocking findings as the next
    turn, with the same validation and prompt composition as fader start
    --from-review. Interactive sessions do not enforce the review-fix
    attempt cap. --only/--ignore select findings by their 1-based heading
    position in findings.md (all severities count; mutually exclusive).
    Minor findings that are not filtered out ride along as optional.
```

### Observe and monitor

```text
fader status [slug] [--deep]
    Show tasks; --deep also checks live state and flags stalled or
    runaway workers; single-task view includes captured usage and the
    latest challenge verdict (broken / weak_tests / survived). Tasks
    waiting on ask_human appear in a banner as status needs_input, with
    the pending question, options and the exact fader answer command.

fader answer <slug> "<response>" | fader answer <slug>
    Answer a headless worker that called the ask_human tool and resume its
    blocked tool call. The pending question, context and optional options
    are persisted on the task record in tasks.json and the status is
    needs_input. With no response, prompts interactively (the model's
    options are shown as a numbered menu; a number selects one).

    Delivery writes the answer to the worker's run directory, clears
    needsInput and restores running. While waiting, execution-monitor
    timers are paused: no stall warning, command backstop, recovery or
    run-limit can fire for a deliberate human wait. The ask_human request
    also sends a macOS notification (config notify). Stop the worker while
    waiting and the pending question is cleared as stale.

fader logs <slug> [--lines <n>]
    Show captured output from the agent pane (default 50 lines). Prefers
    the live pane; falls back to the captured event stream — which also
    works after the session or worktree is gone.

fader report <slug>
    Print the Markdown report saved by a read-only worker
    (fader spawn --read-only or a profile with readOnly: true). The file is
    ~/.fader/projects/<repo-key>/reports/<task-id>.md.

    Fails when there is no saved report: spawn with --read-only first, wait
    for a running read-only worker, or re-run a failed one with fader retry.

fader diff <slug> [--stat]
    Per repo: the task branch's commits, the committed diff against the
    merge-base, and uncommitted changes — everything fader merge would bring
    in. --stat shows a summary only. Includes captured token usage.

fader walkthrough <slug> [--refresh] [--json] [--width <n>]
          [--diffs=full|summary]
fader walkthrough <slug> --ask "<question>"
    Read the task's diff in a logical review order. A read-only Pi pass
    groups changes into steps: core design, policy and domain changes first;
    wiring and callers next; tests after the code they cover; mechanical
    edits last. No files are changed and no commits are created. Each cited
    file shows the relevant diff hunks, colored where supported.

    The result is cached at
    ~/.fader/projects/<repo-key>/walkthroughs/<task-id>.json, keyed by the
    current HEAD commit SHA. A new commit invalidates it automatically.

    --refresh
        Regenerate even when the cached HEAD matches.
    --json
        Print raw JSON: summary, steps, and the diff patches used for
        context.
    --color
        Use ANSI colors for titles and diff lines even when stdout is a
        pipe (fader ui passes this). NO_COLOR still wins.
    --diffs=full|summary
        full (default) shows the selected diff hunks beside each file.
        summary shows a "[N] ▸ diff: X lines" placeholder instead. fader ui
        uses summary until you press d.
    --expand-diffs=1,3 / --collapse-diffs=2
        Per-diff overrides used by fader ui's d<N> toggle.
    --ask "<question>"
        Answer a reviewer question from the task worktree and diff. The
        answer cites exact file:line locations. Never uses the cache.
    --width <n>
        Wrap terminal rendering at n columns (fader ui passes its pane width).
    --cached
        Print only the cached walkthrough, or the prompt to generate one.
        Used by the fader ui preview.

    If the model output is rejected by the schema validator, the command
    lists changed files in path order and caches nothing.

fader wait <slug> [--timeout <s>] [--impl-only]
    Wait for the worker, or for implementation and review. Blocks until
    the worker exits; for --review tasks it waits for the implementation
    AND the review; --impl-only stops after the implementation. On
    timeout, reports how long the worker has been silent. Default
    timeout: 1800 seconds.

fader watch [slug]
    Monitor task completion and session changes. Notifies on completion
    (bell + macOS notification) and alerts on stalled/runaway workers.
    Prints a prominent needs-input alert (question, options, answer hint)
    as soon as a worker calls ask_human; a blocked worker is never
    reported as stalled.

fader cost
    Token/cost totals across all projects, from captured run evidence.

fader retro [--last <n>] [--repo <path>] [--json] [--analyze]
    Surface recurring friction from the cleaned-run telemetry ledger
    (~/.fader/telemetry/runs.jsonl). fader clean appends one redacted JSON line
    per cleaned task before removing its state. The default output is
    deterministic and makes no model call: run count, completion/merge/
    retry rates, median/total cost, median turns and duration, top monitor
    warnings and tool calls, recurring review blocking categories and
    failure reasons.

    --last <n>     Most recent n records (default 20).
    --repo <path>  Only records whose primary repo matches this path.
    --json         Print the aggregated metrics as JSON.
    --analyze      Send filtered records and a summary to a read-only Pi
                   worker that clusters recurring friction patterns and
                   proposes 1-3 concrete improvements to fader (tools,
                   prompts, monitor heuristics, workflows). Raw
                   worker-authored prompts, failure reasons and finding
                   titles are excluded, and the host validates the output
                   against allowlists. This sends the selected telemetry
                   to the configured model. Seatbelt profiles, credential
                   brokers, policy.json and DEFAULT_RISK_GUIDELINES are
                   immutable and off-limits: the host discards any output
                   that references them.

    Malformed ledger lines are skipped with a warning. Telemetry writing is
    best-effort: extraction or write failures never block fader clean.

fader list [pattern]
    List tasks across projects; optional substring filter on the task id
    (alias: fader ls).

fader ui [--repo <path>]
    Interactive, zero-dependency terminal dashboard and the recommended
    daily homebase for Linear-first work. By default it scans every project
    like fader list. --repo scopes it to one project from anywhere.

    On first run (0 tasks) the dashboard shows a centered home panel with
    [n] Start a new task (Linear issue or prompt) and [h] View all
    shortcuts instead of blank panes. When a live filter matches nothing it
    shows No tasks matching "<filter>" with [Esc] Clear filter. An active
    filter is badged in the task-list header (for example
    Tasks (2/9) [filter: checkout]).

    The left pane renders two-line task cards: a compact color-coded pill
    (RUNNING, PLAN, BLOCKING, READY, MERGED, ...) followed by secondary
    metadata — review status, challenge verdict when present, cost and
    duration. Running cards animate a single-width braille spinner on a
    lightweight ~120ms timer that exists only while at least one task is
    running. The right pane previews the selected task on one of four
    tabs: Logs (fader logs), Diff (fader diff --stat), Review (fader review), or
    Walkthrough (the cached fader walkthrough). The task list and active
    preview refresh every 2 seconds; selection and preview scroll are
    preserved where possible.

    The preview opens with a contextual CTA strip directly under the tab
    divider. It names the single highest-priority next state and its
    recommended keys:

      NEEDS INPUT        [A] Answer
      PLAN READY         [p] Edit plan  [P] Approve & run
      <N> BLOCKING FINDINGS  [f] Fix findings  [3] Review
      CHALLENGE BROKEN   [f] Fix challenge
      WEAK TESTS         [f] Fix challenge
      STALLED/FAILED     [r] Retry  [a] Attach  [c] Clean
      RUNNING            [a] Attach  [s] Stop
      READY TO MERGE     [m] Merge  [w] Walkthrough  [c] Clean
      NEW/STOPPED        [s] Start  [a] Attach  [c] Clean

    A broken or weak_tests challenge verdict outranks a clean completed
    state: merging would ship code the adversarial run already broke.
    Needs-input, plan-approval and blocking review findings still take
    precedence.

    The footer is a scannable bar rather than a wall of shortcuts: core
    navigation (j/k, 1-4), start and triage keys (n, /), primary actions
    (a, m, s, r, f, c), PR/adversarial tools (x, S), h help and q quit,
    with the dimmed updated HH:MM:SS timestamp on the right. CTA-only
    recommendations (A, p/P, 3, w) join the bar so the accent highlight is
    always visible. Recommended keys use the CTA's accent color and keys
    unavailable for the selected state are dimmed (for example f without
    blocking findings or a fixable challenge, m while running/stalled, r
    while running or cleanly completed).

    Keys:
      j/k, Up/Down          move task selection
      J/K, PageUp/PageDown  scroll the preview pane
      1/2/3/4, Tab          switch preview tab
      n                     guided launcher: headless fader spawn (default)
                            or an interactive fader new + fader start. Asks
                            for a Linear issue ID/URL (--issue) or manual
                            task slug (slug is optional in headless mode
                            when an issue is given), lists profiles from
                            ~/.fader/config.json (0 = none) with each
                            profile param's description and default,
                            collects inline instructions unless the
                            profile supplies a prompt, and offers --plan,
                            --review and --adversarial toggles for
                            headless launches. Esc or Ctrl-C cancels the
                            wizard. After a successful launch the newly
                            created task is selected.
      /                     live filter on task slug or repo name. Type to
                            filter immediately; Enter keeps the filter
                            active (badged in the task-list header), Esc
                            clears it. When nothing matches, the panel
                            shows [Esc] Clear filter.
      a                     fader attach <slug>
      m                     fader merge <slug> (confirm in the dashboard)
      s                     start the selected task; stop it when running
      r                     fader retry <slug>
      v                     fader review <slug> --restart; show the Review tab
                            (restarts a running/stuck/finished review)
      f                     open the review-findings checklist (blocking
                            + minor): j/k move · J/K scroll · space
                            toggle · a all · enter dispatch · esc cancel;
                            dispatches fader restart/retry --from-review
                            (with --ignore for unchecked findings). When
                            there are no blocking findings but the latest
                            challenge verdict is broken or weak_tests, f
                            runs fader retry <slug> --from-challenge.
      x                     fader challenge <slug> (adversarial attack and
                            mutation testing in disposable worktrees)
      S                     fader sync-pr <slug> (pull unresolved PR review
                            comments and failed CI into the worker)
      c                     fader clean <slug> (confirm in the dashboard)
      w                     generate/refresh the walkthrough preview
      d, d<N>               toggle all / one numbered walkthrough diff
      ?                     ask a cited question (inline prompt)
      A                     fader answer <slug> (inline prompt; needs input)
      p                     fader plan <slug> --edit (awaiting approval only)
      P                     fader approve <slug> (awaiting approval only)
      h                     toggle a centered help overlay grouped into
                            Navigation, Task Actions, Review & Walkthrough,
                            and Plan & Input; h, Esc or q closes it
      R                     force refresh
      q, Ctrl-C             quit (with help open, q closes help first)

    P dispatches in the dashboard; p opens $EDITOR and therefore hands
    the terminal over. Outside awaiting approval they show a clear status
    message instead of acting. Mouse-wheel scrolling works in the preview pane;
    clicking a task card selects it. Mouse clicks never dispatch actions.
    The dashboard is a pure view/dispatcher: it reads tasks.json and
    invokes existing fader commands, never mutating state directly. `f`
    shows a status message instead of opening the checklist when the
    latest review has no blocking findings and the challenge is not
    fixable. The checklist lists blocking and minor findings with their
    suggested remediation; j/k moves, J/K scrolls long suggestions, and
    unchecked findings are passed as --ignore. At least one blocking
    finding must stay checked. The dashboard stays self-contained:
    the launcher, merge/clean confirmations, one-line Q&A/answer prompts
    and dispatched command output all render inside the alternate screen.
    Non-interactive commands stream into an Activity panel; Esc cancels a
    running command and Enter or Esc closes a finished one. attach and
    plan --edit are the exceptions — they hand the terminal to the
    session or $EDITOR. A merge with policy.forbidYes also keeps the
    terminal confirmation path.
```

### Review and merge

```text
fader challenge <slug> [--focus <area>] [--mode all|attack|mutate]
              [--model <id>] [--thinking <level>]
    Try to break the task's implementation and prove whether its tests are
    real. Runs against the task's current HEAD in a DISPOSABLE DETACHED
    worktree; the task's real worktree and branch are never modified, and
    the ephemeral checkout is always removed, including on error.

    --mode all       mutation testing then the attack/matrix pass (default)
    --mode mutate    deterministic diff-scoped mutation testing only
    --mode attack    adversarial agent only
    --focus <area>   prioritize one risk area (e.g. "tenant isolation")
    --model <id>     model for the adversarial worker
    --thinking <level>
                     thinking level for the adversarial worker

    Phase 1 parses the diff against its merge-base, selects added/modified
    executable lines in non-test source files, and applies small deterministic
    single-line mutations one at a time: ===/!==, >/<=, &&/||, negated if
    conditions, removed early return/throw guards, boolean flips. Each mutant
    runs the repo's verification command and is recorded as killed (tests
    failed), survived (tests still passed — weak/missing test), timeout, or
    error. Budget: execution.challenge.maxMutants (default 25), prioritized
    toward security/branching logic.

    Phase 2 runs a sandboxed Pi worker in the same ephemeral worktree. It
    writes targeted failing reproduction tests for authz bypasses,
    cross-tenant leaks, boundaries, state corruption and unhandled error
    paths, plus fast cartesian-product/property tests for pure policies,
    permission checks, validators, parsers and calculations. It runs them
    with the repo's own commands; the host re-runs every reported failing
    command and counts only actual non-zero exits as verified breaks.
    Unverified concerns are reported separately.

    Verdict: broken (≥1 verified failing attack/matrix test) > weak_tests
    (≥1 surviving mutant, no verified break) > survived (all mutants killed
    and all attacks repelled).

    Artifacts: ~/.fader/projects/<repo-key>/challenges/<task-id>/ —
    report.md, mutants.json, surviving-mutants.json, attack-report.json,
    reproduction.patch. Files are host-owned (atomic, no-follow, mode
    0600, redacted); worker scratch dirs and credential copies are removed
    after each run, and fader clean removes the challenge tree.

    Next when broken/weak_tests: fader retry <slug> --from-challenge

fader review <slug> [--retry | --force | --restart] [--wait] [--timeout <s>]
    Show review status and findings (blocking/minor) from the last review
    run. --retry relaunches a failed review; --force launches a review now,
    bypassing implementation state; --restart stops any current review
    (including one stuck in "running") and launches a fresh one from any
    workflow state. The old run is marked interrupted and its pane/process
    tree is stopped before the replacement launches.

    --wait blocks until the review worker exits (works with --force,
    --retry, --restart and an already-running review), then prints the status, severity
    counts and findings.md to stdout. --timeout sets the wait budget
    (default 1800, the same as fader wait). Exit codes with --wait: 0 = review
    completed without blocking findings; 1 = review failed, was
    interrupted/unknown, timed out, or wrote no findings file; 2 = review
    completed with blocking findings.

fader sync-pr <slug> [--ci-only | --comments-only] [--fresh] [--dry-run]
    Find the open pull request whose head is the task's branch (fader/<slug>)
    and pull its outstanding feedback into a worker. The lookup uses the
    orchestrator's brokered gh credential (sandbox.toolGrants.ghToken or
    FADER_GH_TOKEN); workers never receive it.

    The follow-up prompt contains every unresolved review thread (file path,
    line, author, comment body) and every failed GitHub Actions check with
    its failure log, truncated per check to keep the prompt within a sensible
    token budget. The previous pi conversation is resumed by default.

    --ci-only
        Pull failed GitHub Actions checks only.
    --comments-only
        Pull unresolved review comments only.
    --fresh
        Start a new pi conversation instead of resuming the previous one.
    --dry-run
        Fetch the feedback, print the fully composed prompt, and exit without
        launching a worker or creating a session.

    Refuses when there is no open PR for the branch, when gh is not
    configured, when the task's worker is active, when both filters are
    supplied, or when the selected feedback is empty. The worker is asked to
    fix the findings, run the relevant tests, commit, and push to the
    existing PR branch — not to open another PR or merge.

fader merge <slug> [--into <ref>] [--yes]
    Merge locally. Confirmation is required unless --yes is used. Uses git
    merge when the target is checked out in the main worktree; otherwise
    attempts a fast-forward (git fetch . src:target) for stack-style
    branches. Non-fast-forward merges into branches that are not checked
    out are refused with instructions. Nothing is ever pushed. Every merge
    is recorded in a tamper-evident audit log (fader audit).

fader audit [--verify]
    Verify the merge audit log. --verify exits non-zero when the log fails
    verification (for scripting).
```

### Maintain

```text
fader init [--yes]
    Interactive onboarding wizard. Step 1 checks the environment and
    prints a status table: required node 26+, git, pi (tested range
    1.5.2–1.x), a terminal backend (rex server or tmux) and OpenRouter
    auth (OPENROUTER_API_KEY or a Pi-stored credential); optional gh,
    op, typescript-language-server, FADER_GH_TOKEN and FADER_LINEAR_API_KEY.
    Missing required tools print their exact install command — nothing is
    installed automatically. Step 2 asks for the default model and
    thinking level, terminal backend, GitHub/Linear credential mode
    (skip / local-only, 1Password op:// refs, or env vars) and
    worktree.cloneDirs. Questions are pre-filled from the current
    ~/.fader/config.json, and unrelated keys (profiles,
    sandbox.allowedHosts, prompts, execution, …) are preserved. Step 3
    writes config.json atomically with mode 0600 (literal secrets are
    rejected), prints the one-line `fader sandbox trust --install` tip when
    gh is configured but the CA is not trusted, then runs fader doctor and
    prints next steps (fader spawn / fader ui). --yes skips the questions and
    is required when stdin is not a TTY.

fader edit <slug> [--add-context <dir>[:<dir>…]] [--rm-context <dir>…]
          [--context <dir>[:<dir>…]]
    Edit a task's read-only context directories. The bare form lists the
    current context dirs. --add-context/--rm-context mutate the list;
    --context replaces it entirely. Changes apply at the NEXT launch —
    for a live session, run fader restart <slug> to apply them now.

fader clean <slug> [--yes] [--force]
    Remove the worktree, branch, challenge artifacts, and task. Refuses dirty
    worktrees unless --force. Stops the task's session if one is running.
    Before removing the task record, appends one redacted record to the telemetry ledger
    (~/.fader/telemetry/runs.jsonl) for fader retro. Telemetry failure is a
    warning, never a cleanup blocker.

fader doctor [slug] [--fix] [--kill-runners]
    Diagnose lifecycle problems across all projects: missing worktrees,
    dead sessions, orphaned state. --fix applies safe repairs only. Also
    reports orphaned test-runner processes (jest/vitest left behind by
    stopped or crashed agents); --kill-runners terminates those (opt-in —
    never sessions). Checks the installed pi version against the tested
    range (>=1.5.2 <2.0.0), surfacing global upgrades that may have changed
    event/extension semantics; missing pi prints the global install
    command, and --fix never installs or upgrades pi. Also reports whether
    the local MITM CA is trusted (needed by gh-stack and other Go <1.27
    tools inside the sandbox).

fader sandbox trust [--install | --remove] [--json]
    Manage the machine-local MITM CA used by the gh tool grant. The gateway
    signs a short-lived leaf per task and injects the GitHub token
    server-side. Go >= 1.27 (gh) reads the run-dir CA bundle via
    SSL_CERT_FILE, but Go < 1.27 (gh stack v0.3.0) ignores it on macOS and
    uses the platform verifier, which only trusts keychain anchors.
    --install adds the CA once to the user login keychain as an SSL trust
    root (macOS shows an authorization dialog; no sudo). --remove revokes
    it. No flags prints trust status.
```

### Global options

```sh
fader --repo ~/projects/core status
```

Use `--repo <path>` to target a project from anywhere.

## Configuration

Configuration lives in `~/.fader/`:

| Path | Purpose |
|---|---|
| `config.json` | Models, thinking level, terminal backend, notifications, sandbox grants, workflow profiles, execution settings. |
| `policy.json` | Merge approval requirements (`requireReview`, `forbidYes`). See [Security](security.md#merge-policy). |
| `projects/<repo-key>/tasks.json` | Task state (source of truth). See [Architecture](architecture.md#task-state-and-persistence). |
| `projects/<repo-key>/plans/<task-id>.md` | Saved plans from `fader spawn --plan` (`fader plan` / `fader approve`). |
| `projects/<repo-key>/reports/<task-id>.md` | Read-only worker reports (`fader report`). |
| `projects/<repo-key>/walkthroughs/<task-id>.json` | Cached semantic review walkthroughs (`fader walkthrough`). |
| `projects/<repo-key>/challenges/<task-id>/` | Adversarial challenge artifacts (`fader challenge`). |
| `reviews/<task-id>/` | Automated review findings. |
| `telemetry/runs.jsonl` | Append-only redacted run telemetry archived on `fader clean` (`fader retro`). |
| `audit/` | Merge audit log and signing key. |

### config.json

```jsonc
{
  "defaultModel": "z-ai/glm-5.3-flash",
  "defaultThinking": "max",
  "notify": true,
  "terminal": { "backend": "auto" },
  "worktree": { "cloneDirs": ["node_modules"] },
  "prompts": {
    "commit": "...",
    "pullRequest": "...",
    "report": "...",
    "riskAddendum": "Billing, payments, and pricing changes always require human review."
  },
  "profiles": {
    "bug-fix": {
      "repos": ["~/projects/core", "~/projects/web-app"],
      "promptFile": "~/.fader/profiles/bug-fix.md",
      "closing": "pr",
      "review": false,
      "adversarial": false,
      "model": "z-ai/glm-5.3-flash",
      "thinking": "max",
      "cloneDirs": ["node_modules"]
    },
    "security-audit": {
      "prompt": "Audit the authentication flow.",
      "closing": "none",
      "readOnly": true,
      "model": "z-ai/glm-5.3-flash"
    },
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
      "sandbox": { "allowedHosts": ["[IP_ADDRESS]:{{port}}"] },
      "closing": "none",
      "readOnly": true
    }
  },
  "sandbox": {
    "allowedHosts": [],
    "toolGrants": {
      "gh": true,
      "linear": true,
      "onePasswordSigning": true,
      "ghToken": "op://Dev/GitHub/orchestrator-pat",
      "linearToken": "op://Dev/Linear/orchestrator-key"
    }
  },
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

- `defaultModel` / `defaultThinking` — defaults for agents (`thinking: off|minimal|low|medium|high|xhigh|max`).
- `notify` — completion bell + macOS notification (default on). See [Execution](execution.md#execution-monitoring-and-recovery).
- `terminal.backend` — `auto` (default), `rex`, or `tmux`.
- `worktree.cloneDirs` — untracked directories APFS-cloned (`cp -c -R`) from the main repo into each new worktree created by `fader new` / `fader spawn` (e.g. `["node_modules"]`). Relative paths inside the repo root only; `.env*` entries are never cloned; a failed clone warns and continues. `profiles.<name>.cloneDirs` overrides the global list per profile (an explicit empty list disables cloning for that profile). Default `[]`; `fader init` offers `["node_modules"]` as the recommended answer.
- `prompts.commit` / `prompts.pullRequest` / `prompts.verification` / `prompts.report` — orchestrator-owned convention sections. See below.
- `prompts.riskAddendum` — extra mandatory human-review triggers appended to the built-in risk guidelines. Additive only: it can add rules (billing, trading, payments, …) but never replaces or weakens `DEFAULT_RISK_GUIDELINES`; the `fader retro --analyze` immutability invariant therefore still holds.
- `profiles` — named workflow presets. Each profile may declare:
    - `params` — `{ "<name>": { "required"?, "default"?, "description"? } }`,
      supplied with repeatable `fader spawn --param key=value`. Reserved names
      are `issue`, `title`, `slug`, and `linearBranch`; unknown params or
      placeholders fail the spawn. Resolved values persist on the task for
      `fader retry`/`fader approve`.
    - `sandbox.allowedHosts` — exact hosts or `host:port`, with `{{param}}`
      interpolation, unioned with the global sandbox list for that task.
  See [Workflows](workflows.md#profiles).
- `sandbox.allowedHosts` — global allowlist for the network gateway
  (wildcards retain their existing meaning). Profile entries are stricter:
  exact host/port only, no wildcards or subdomain expansion, normalized
  from host, host:port, or full URL. See
  [Security](security.md#network-sandbox).
- `sandbox.toolGrants` — brokered capabilities for workers. See [Security](security.md#tool-grants).
- `execution` — monitoring, recovery, language, process, limit and research-sub-agent settings. See [Execution](execution.md#execution-monitoring-and-recovery).
- `execution.subagent.model` — fast/cheap model for `subagent_research`; `null`/absent uses the task's model. `execution.subagent.maxDurationSeconds` (default 120) is the hard deadline per sub-agent call; `execution.subagent.maxCallsPerRun` (default 5) caps delegated research per parent run. Sub-agent token usage and cost are attributed to the parent run. See [Read-only research sub-agents](execution.md#read-only-research-sub-agents-subagent_research).
- `execution.challenge` — adversarial verification settings. `maxMutants` caps diff-scoped mutants per challenge (default 25); `mutantTimeoutSeconds` is the per-mutant test deadline (default 120); `attackTimeoutSeconds` bounds the adversarial worker (default 900). `testCommand` overrides verification-command discovery: a string runs through the shell, an array runs directly. When absent, fader uses package.json `test:unit`/`test`, then a Makefile `test` target. See [Workflows](workflows.md#adversarial-verification).

### Commit, PR and report conventions

Configure orchestrator-owned prompts in `~/.fader/config.json`:

```json
{
  "prompts": {
    "commit": "...",
    "pullRequest": "...",
    "verification": "...",
    "report": "...",
    "riskAddendum": "Billing and pricing changes always require human review."
  }
}
```

Each configured `commit` / `pullRequest` / `verification` / `report` key replaces its built-in section. Unset keys use the defaults in `src/lib/conventions.ts`. `riskAddendum` is different: it is appended after the always-on risk guidelines and cannot replace or weaken them. Read-only runs use `prompts.report` instead of the commit/PR sections (and append no risk or GitHub-access sections):

- Commit subjects are imperative, at most 50 characters, and capitalized with no trailing period. Follow the repository's existing commit style — recent history plus `AGENTS.md`, or a `prompts.commit` override. Conventional Commit prefixes (`feat:`, `fix:`) are fine when the repo already uses them; they are not banned by default.
- Bodies wrap at 72 characters and explain why rather than restating the diff.
- Commits include `Refs: <task id>` and no tool or AI footers.
- PR descriptions lead with why and use `## Why`, `## What`, `## Testing`, `## Risk`, and `## Notes`.
- `## Testing` records what CI cannot show: significant test changes (new, changed, or deleted coverage and why) and manual verification outside the CI suites — never a tally of which suites ran, since CI already shows green/red.
- `## Risk` is the audit trail for the risk assessment and the review decision: the verdict ("Human review required" or "No human review needed") first, then the substance — impact, affected state and systems, blast radius, reversibility, and uncertainty. The full rules live in the Risk assessment guidelines section of the conventions document, which is always appended — config overrides replace the commit/PR style sections only, never the risk assessment. Authentication/authorization (including any change to access rights on a resource) and data migrations always require human review; schema-only changes are not data migrations but are still assessed. Teams add domain-specific mandatory triggers with `prompts.riskAddendum` (for example billing or trading) — the built-in guideline text and its review floor stay intact.
- Report conventions lead with a 1-3 sentence summary or verdict, cite exact `file:line` paths and symbols, use a compact `Location | Finding | Notes` table for 3+ findings (otherwise short bold-lead bullets), keep sentences under 25 words with no nested parentheticals or semicolons, and end with `## Scope and gaps`. A task prompt or profile that specifies another format (JSON, ticket drafts) wins.
- Read-only report runs append the report conventions instead of the commit/PR/verification/risk/GitHub-access document. `--raw` suppresses the report conventions too, but keeps the instruction that the final response is the report.

Repository `AGENTS.md` instructions take precedence when they specify a different format.

## Shell completion

Homebrew installs the Zsh completion automatically. For a checkout install, add
this to `~/.zshrc` after `compinit`:

```sh
source /path/to/fader/completions/fader.zsh
```

Commands, flags, and task slugs (with status) complete on Tab. Slugs come from `fader __slugs`, a fast listing across projects sorted by most recent. Corrupt state files are skipped.
