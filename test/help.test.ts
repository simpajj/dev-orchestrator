import { test } from "node:test";
import { strict as assert } from "node:assert";
import { CORE_COMMANDS, OVERVIEW_HELP, commandHelp, knownCommands } from "../src/lib/help.ts";

test("overview: commands are complete and internal commands stay hidden", () => {
  // Core first, then the grouped remainder — pinned so removals fail loudly.
  assert.deepEqual(knownCommands(), [
    "init", "spawn", "ui", "diff", "merge",
    "new",
    "start", "restart", "retry", "attach", "detach", "stop",
    "plan", "approve",
    "answer",
    "status", "logs", "report", "walkthrough", "wait", "watch", "cost", "retro", "list",
    "review", "challenge", "sync-pr", "audit",
    "edit", "clean", "doctor", "sandbox",
  ]);
  for (const hidden of ["__slugs", "_gateway", "_workflow-supervisor"]) {
    assert.equal(commandHelp(hidden), undefined, `${hidden} must have no public help`);
    assert.ok(!OVERVIEW_HELP.includes(hidden), `${hidden} must not appear in the overview`);
  }
});

test("overview: first-time user can answer what fader does and what a task is", () => {
  assert.match(OVERVIEW_HELP, /^fader — run multiple AI coding tasks in parallel/);
  // the glossary: every concept from the mental model, with a definition
  for (const term of ["task", "worktree", "session", "agent", "headless worker", "context", "profile"]) {
    assert.match(OVERVIEW_HELP, new RegExp(`^  ${term}\\s`, "m"), `missing glossary term: ${term}`);
  }
});

test("overview: Core (start here) comes first with exactly the five core commands", () => {
  assert.deepEqual(
    CORE_COMMANDS.map((c) => c.name),
    ["init", "spawn", "ui", "diff", "merge"],
  );
  const coreAt = OVERVIEW_HELP.indexOf("\nCore (start here):\n");
  const moreAt = OVERVIEW_HELP.indexOf("\nMore commands:\n");
  assert.ok(coreAt >= 0, "missing Core (start here) heading");
  assert.ok(moreAt > coreAt, "More commands must follow Core");
  const core = OVERVIEW_HELP.slice(coreAt, moreAt);
  for (const name of ["init", "spawn", "ui", "diff", "merge"]) {
    assert.match(core, new RegExp(`^  fader ${name}(?: |$)`, "m"), `core missing ${name}`);
  }
  // the five-command model is at the top of the index, before any group
  assert.ok(coreAt < OVERVIEW_HELP.indexOf("\nSessions\n"));
});

test("overview: quick start leads with init and the create → run → merge flow", () => {
  for (const cmd of ["fader init", "fader new my-feature", "fader spawn my-feature", "fader watch", "fader merge my-feature"]) {
    assert.ok(OVERVIEW_HELP.includes(cmd), `quick start missing: ${cmd}`);
  }
  assert.match(OVERVIEW_HELP, /or fader start my-feature/);
});

test("overview: all remaining commands are grouped under More commands", () => {
  for (const title of ["Sessions", "Observe & Review", "Maintain"]) {
    assert.ok(OVERVIEW_HELP.includes(`\n${title}\n`), `missing section: ${title}`);
  }
  for (const name of knownCommands()) {
    assert.match(OVERVIEW_HELP, new RegExp(`^  fader ${name}[^\\n]*`, "m"), `overview index missing: ${name}`);
  }
  // every non-core command lives after "More commands"
  const moreAt = OVERVIEW_HELP.indexOf("\nMore commands:\n");
  for (const name of knownCommands().slice(CORE_COMMANDS.length)) {
    const rowAt = OVERVIEW_HELP.indexOf(`  fader ${name} `, moreAt);
    assert.ok(rowAt >= moreAt, `${name} must be under More commands`);
  }
  // lifecycle distinctions live in the index summaries
  assert.match(OVERVIEW_HELP, /fader stop .*worktree is kept/);
  assert.match(OVERVIEW_HELP, /fader clean .*remove the worktree, branch and task/);
  assert.match(OVERVIEW_HELP, /fader detach .*end the agent but keep the session/);
});

test("overview: global options, state and configuration locations, doc pointers", () => {
  assert.match(OVERVIEW_HELP, /--repo <path>/);
  assert.match(OVERVIEW_HELP, /~\/\.fader\/projects\/<repo-key>\/tasks\.json/);
  assert.match(OVERVIEW_HELP, /~\/\.fader\/config\.json/);
  assert.match(OVERVIEW_HELP, /fader help <command>/);
  assert.match(OVERVIEW_HELP, /README\.md/);
});

test("overview and command help stay terminal-friendly (<= 80 columns)", () => {
  for (const line of OVERVIEW_HELP.split("\n")) {
    assert.ok(line.length <= 80, `overview line exceeds 80: ${JSON.stringify(line)}`);
  }
  for (const name of knownCommands()) {
    for (const line of commandHelp(name)!.split("\n")) {
      assert.ok(line.length <= 80, `${name} help line exceeds 80: ${JSON.stringify(line)}`);
    }
  }
});

test("command help: every command has detailed help with usage and flags", () => {
  for (const name of knownCommands()) {
    const detail = commandHelp(name);
    assert.ok(detail, `no detailed help for ${name}`);
    assert.ok(detail!.startsWith(`fader ${name} — `), `${name} help must open with its name`);
    assert.match(detail!, /Usage:/);
  }
  // alias resolves
  assert.equal(commandHelp("ls"), commandHelp("list"));
});

test("init help: onboarding steps, --yes and non-interactive rule", () => {
  const t = commandHelp("init")!;
  assert.match(t, /fader init \[--yes\]/);
  assert.match(t, /--yes\s+Skip the questions/);
  assert.match(t, /Required when stdin is not a TTY/);
  assert.match(t, /op:\/\/|1Password/);
  assert.match(t, /atomic/);
  assert.match(t, /fader sandbox trust --install/);
  assert.match(t, /fader doctor/);
  assert.match(t, /fader spawn/);
  assert.match(t, /fader ui/);
});

test("ui help: launcher, filter, challenge and sync-pr keys are documented", () => {
  const t = commandHelp("ui")!;
  assert.match(t, /n\s+guided launcher/);
  assert.match(t, /Start a new\s+task \(Linear issue or prompt\)/);
  assert.match(t, /live filter on the task slug or repo name/);
  assert.match(t, /x\s+fader challenge <slug>/);
  assert.match(t, /S\s+fader sync-pr <slug>/);
  assert.match(t, /fader retry <slug>\s+--from-challenge/);
  assert.match(t, /\[f\] Fix challenge/);
});

test("spawn help: common options separate from advanced options — nothing lost", () => {
  const t = commandHelp("spawn")!;
  assert.match(t, /Common options:/);
  assert.match(t, /Advanced options:/);
  // the common block
  for (const flag of ["--prompt", "--prompt-file", "--issue", "--profile", "--model", "--thinking", "--review"]) {
    assert.ok(new RegExp(`^  ${flag.replace("-", "\\-")}`, "m").test(t), `spawn common options missing: ${flag}`);
  }
  // the advanced block
  for (const flag of ["--base", "--repos", "--context", "--raw", "--sandbox", "--backend"]) {
    assert.ok(new RegExp(`^  ${flag.replace("-", "\\-")}`, "m").test(t), `spawn advanced options missing: ${flag}`);
  }
  // behavioural details preserved: draft placeholders, capture layout, outcome classes
  assert.match(t, /\{\{linearBranch\}\}/);
  // push is conditional, never absolute: closing/"pr" pushes, grants gate it,
  // and the worker never reads credentials
  assert.match(t, /closing: "pr" pushes/);
  assert.match(t, /depends on the gh tool grant/);
  assert.match(t, /never see credentials/);
  assert.match(t, /completed, failed,\s*\n?interrupted, unknown/s);
});

test("command help: lifecycle distinctions are explicit", () => {
  // stop keeps the worktree and task — clean removes them
  assert.match(commandHelp("stop")!, /worktree, branch and\s*\n?task record are kept/s);
  assert.match(commandHelp("clean")!, /Removes the task's worktrees[\s\S]*challenge artifacts[\s\S]*record/);
  // detach keeps the session; restart resumes inside it
  assert.match(commandHelp("detach")!, /session \(Rex\/tmux\) and its shell pane stay/);
  assert.match(commandHelp("restart")!, /resumes, so\s*\n?the agent keeps its memory/s);
  // retry is for failed/interrupted runs; completed runs belong to spawn
  assert.match(commandHelp("retry")!, /failed or\s*\n?interrupted runs/);
  assert.match(commandHelp("retry")!, /Completed runs\s*\n?belong to the task/);
  // review --restart replaces a running/stuck review from any state
  assert.match(commandHelp("review")!, /--restart\s+stop any current review/);
  assert.match(commandHelp("review")!, /stuck in "running"/);
  // start resumes the previous conversation unless --fresh
  assert.match(commandHelp("start")!, /Resumes the previous pi conversation unless --fresh/);
});

test("challenge help: both phases, verdicts, artifacts and the retry loop", () => {
  const t = commandHelp("challenge")!;
  assert.match(t, /--focus <area>/);
  assert.match(t, /--mode all\|attack\|mutate/);
  assert.match(t, /killed/);
  assert.match(t, /survived/);
  assert.match(t, /broken/);
  assert.match(t, /weak_tests/);
  assert.match(t, /reproduction\.patch/);
  assert.match(t, /fader retry <slug> --from-challenge/);
  assert.match(commandHelp("spawn")!, /--adversarial/);
  assert.match(commandHelp("retry")!, /--from-challenge/);
});

test("retro help: deterministic summary, JSON, and the immutable security boundaries", () => {
  const t = commandHelp("retro")!;
  assert.match(t, /--last <n>/);
  assert.match(t, /--repo <path>/);
  assert.match(t, /--json/);
  assert.match(t, /--analyze/);
  assert.match(t, /runs\.jsonl/);
  assert.match(t, /Seatbelt profiles/);
  assert.match(t, /credential brokers/);
  assert.match(t, /policy\.json/);
  assert.match(t, /DEFAULT_RISK_GUIDELINES/);
  assert.match(t, /immutable and off-limits/);
  assert.match(t, /never blocks fader clean/);
});

test("command help: standardized descriptions from the UX convention", () => {
  const expected: Record<string, string> = {
    new: "create a task with its own worktree and branch",
    spawn: "launch a background agent without an interactive session",
    wait: "wait for the agent to finish",
    diff: "show commits and uncommitted changes",
    audit: "verify the integrity of the merge audit log",
  };
  for (const [name, phrase] of Object.entries(expected)) {
    assert.match(commandHelp(name)!, new RegExp(phrase), `${name} description drifted`);
  }
});
