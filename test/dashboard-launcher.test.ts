import { test } from "node:test";
import { strict as assert } from "node:assert";
import type { Config } from "../src/lib/config.ts";
import {
  buildLauncherCommands,
  findCreatedEntryKey,
  launcherParamLabel,
  launcherProfiles,
  validateLauncherAnswers,
  type LauncherAnswers,
} from "../src/lib/dashboard/launcher.ts";

function answers(overrides: Partial<LauncherAnswers> = {}): LauncherAnswers {
  return { mode: "headless", ...overrides };
}

test("launcher: headless assembly carries issue, profile, params, prompt and options", () => {
  const commands = buildLauncherCommands(
    answers({
      issue: "ENG-123",
      slug: "eng-123-fix-checkout",
      profile: "bugfix",
      params: { target: "src/checkout", severity: "high" },
      prompt: "Reproduce the bug, add a failing test, then fix it.",
      plan: true,
      review: true,
    }),
  );
  assert.deepEqual(commands, [
    [
      "spawn",
      "eng-123-fix-checkout",
      "--issue",
      "ENG-123",
      "--profile",
      "bugfix",
      "--param",
      "target=src/checkout",
      "--param",
      "severity=high",
      "--prompt",
      "Reproduce the bug, add a failing test, then fix it.",
      "--plan",
      "--review",
    ],
  ]);
});

test("launcher: a Linear issue can supply the slug; params and toggles stay independent", () => {
  const commands = buildLauncherCommands(
    answers({
      issue: "https://linear.app/acme/issue/ENG-9/fix-login",
      profile: "triage",
      params: { area: "auth" },
      prompt: "Investigate and propose the smallest safe fix.",
      review: true,
    }),
  );
  assert.deepEqual(commands, [
    [
      "spawn",
      "--issue",
      "https://linear.app/acme/issue/ENG-9/fix-login",
      "--profile",
      "triage",
      "--param",
      "area=auth",
      "--prompt",
      "Investigate and propose the smallest safe fix.",
      "--review",
    ],
  ]);
});

test("launcher: slug-only headless work and adversarial runs use fader spawn", () => {
  assert.deepEqual(
    buildLauncherCommands(answers({ slug: "manual-task", prompt: "Do the thing", adversarial: true })),
    [["spawn", "manual-task", "--prompt", "Do the thing", "--adversarial"]],
  );
});

test("launcher: interactive mode is fader new followed by fader start", () => {
  assert.deepEqual(
    buildLauncherCommands(answers({ mode: "interactive", slug: "explore-cache" })),
    [
      ["new", "explore-cache"],
      ["start", "explore-cache"],
    ],
  );
  assert.deepEqual(
    buildLauncherCommands(answers({ mode: "interactive", slug: "explore-cache", review: true })),
    [
      ["new", "explore-cache"],
      ["start", "explore-cache", "--review"],
    ],
  );
});

test("launcher: validation rejects missing targets, bad slugs and plan+adversarial", () => {
  assert.match(validateLauncherAnswers(answers())!, /Linear issue.*task slug/i);
  assert.match(
    validateLauncherAnswers(answers({ mode: "interactive" }))!,
    /slug is required/i,
  );
  assert.match(
    validateLauncherAnswers(
      answers({ mode: "interactive", issue: "ENG-1", slug: "interactive-task" }),
    )!,
    /do not take a Linear issue/i,
  );
  assert.match(validateLauncherAnswers(answers({ slug: "Bad Slug" }))!, /Invalid task slug/i);
  assert.match(
    validateLauncherAnswers(answers({ slug: "ok", plan: true, adversarial: true }))!,
    /cannot be combined/i,
  );

  assert.equal(
    validateLauncherAnswers(answers({ issue: "ENG-1", plan: true, review: true })),
    null,
  );
  assert.equal(
    validateLauncherAnswers(answers({ mode: "interactive", slug: "ok-task" })),
    null,
  );
});

test("launcher: profile picker metadata is deterministic and exposes params", () => {
  const config: Pick<Config, "profiles"> = {
    profiles: {
      zebra: { prompt: "z" },
      "bug-fix": {
        promptFile: "~/.fader/profiles/bug-fix.md",
        params: {
          target: { description: "Files to change", default: "src" },
          ticket: { required: true, description: "Linear ticket key" },
        },
      },
      plain: {},
    },
  };
  const profiles = launcherProfiles(config);
  assert.deepEqual(profiles.map((profile) => profile.name), ["bug-fix", "plain", "zebra"]);
  assert.equal(profiles[0]!.promptSupplied, true);
  assert.equal(profiles[0]!.plan, false);
  assert.equal(profiles[0]!.readOnly, false);
  assert.equal(profiles[1]!.promptSupplied, false);
  assert.deepEqual(profiles[0]!.params, [
    { name: "target", required: false, default: "src", description: "Files to change" },
    { name: "ticket", required: true, description: "Linear ticket key" },
  ]);
  assert.deepEqual(launcherProfiles(undefined), []);

  assert.equal(
    launcherParamLabel({ name: "target", required: false, default: "src", description: "Files to change" }),
    "target (Files to change · default: src · optional): ",
  );
  assert.equal(
    launcherParamLabel({ name: "ticket", required: true }),
    "ticket (required): ",
  );
});

test("launcher: newly created entries are selected by key first, slug as fallback", () => {
  const before = new Set(["/repoA\u0000existing"]);
  const after = [
    { key: "/repoA\u0000existing", slug: "existing" },
    { key: "/repoB\u0000new-task", slug: "new-task" },
  ];
  assert.equal(findCreatedEntryKey(before, after, null), "/repoB\u0000new-task");
  assert.equal(
    findCreatedEntryKey(new Set(after.map((entry) => entry.key)), after, "existing"),
    "/repoA\u0000existing",
  );
  assert.equal(findCreatedEntryKey(before, after, "new-task"), "/repoB\u0000new-task");
  assert.equal(findCreatedEntryKey(new Set(after.map((entry) => entry.key)), after, "missing"), null);
});
