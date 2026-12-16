import { test } from "node:test";
import { strict as assert } from "node:assert";
import type { DashboardKey } from "../src/lib/dashboard/input.ts";
import {
  launcherAnswers,
  launcherFormKey,
  startLauncher,
  type LauncherFormState,
  type LauncherFormUpdate,
} from "../src/lib/dashboard/launcher-form.ts";
import type { LauncherProfileOption } from "../src/lib/dashboard/launcher.ts";

function profiles(): LauncherProfileOption[] {
  return [
    {
      name: "bug-fix",
      promptSupplied: false,
      plan: false,
      readOnly: false,
      params: [
        { name: "target", required: false, default: "src", description: "Files to change" },
        { name: "ticket", required: true, description: "Linear ticket key" },
      ],
    },
    {
      name: "plan-first",
      promptSupplied: true,
      plan: true,
      readOnly: false,
      params: [],
    },
    {
      name: "audit",
      promptSupplied: true,
      plan: false,
      readOnly: true,
      params: [],
    },
  ];
}

function press(state: LauncherFormState, key: DashboardKey): LauncherFormUpdate {
  return launcherFormKey(state, key);
}

function type(state: LauncherFormState, text: string): LauncherFormState {
  let next = state;
  for (const char of text) next = press(next, { sequence: char }).state;
  return next;
}

function enter(state: LauncherFormState): LauncherFormState {
  return press(state, { sequence: "\r" }).state;
}

function beginHeadless(): LauncherFormState {
  return enter(startLauncher(profiles()));
}

test("launcher form: headless issue + profile + params + prompt + options submit", () => {
  let state = beginHeadless();
  assert.equal(state.step, "issue");

  state = type(state, "ENG-1");
  state = enter(state);
  assert.equal(state.step, "slug");
  state = type(state, "eng-1-fix");
  state = enter(state);
  assert.equal(state.step, "profile");

  state = press(state, { sequence: "j" }).state; // bug-fix
  state = enter(state);
  assert.equal(state.step, "param");
  assert.equal(state.paramIndex, 0);

  state = enter(state); // target default src
  assert.equal(state.paramIndex, 1);
  state = type(state, "ENG-1");
  state = enter(state); // required ticket
  assert.equal(state.step, "prompt");

  state = type(state, "Fix checkout");
  state = enter(state);
  assert.equal(state.step, "options");

  state = press(state, { sequence: "1" }).state; // plan
  state = press(state, { sequence: "2" }).state; // review
  const adversarial = press(state, { sequence: "3" }); // invalid with plan
  assert.match(adversarial.state.error!, /requires an implementation run/);
  state = adversarial.state;

  const confirm = press(state, { sequence: "\r" });
  assert.equal(confirm.state.step, "confirm");
  const submit = press(confirm.state, { sequence: "\r" });
  assert.ok(submit.submit);
  assert.deepEqual(submit.submit, {
    mode: "headless",
    issue: "ENG-1",
    slug: "eng-1-fix",
    profile: "bug-fix",
    params: { target: "src", ticket: "ENG-1" },
    prompt: "Fix checkout",
    plan: true,
    review: true,
    adversarial: false,
  });
});

test("launcher form: interactive mode asks only for a slug and submits new + start", () => {
  let state = press(startLauncher(profiles()), { sequence: "2" }).state;
  assert.equal(state.step, "slug");
  assert.equal(state.mode, "interactive");
  state = type(state, "explore-cache");
  const confirm = press(state, { sequence: "\r" });
  assert.equal(confirm.state.step, "confirm");
  const submit = press(confirm.state, { sequence: "\r" });
  assert.deepEqual(submit.submit, { mode: "interactive", slug: "explore-cache" });
});

test("launcher form: profile prompt template skips the instructions step", () => {
  let state = beginHeadless();
  state = type(state, ""); // no issue
  state = enter(state); // slug
  state = type(state, "profile-task");
  state = enter(state); // profile
  state = press(state, { sequence: "2" }).state; // plan-first
  state = enter(state); // options because prompt supplied
  assert.equal(state.step, "options");
  assert.equal(launcherAnswers(state).prompt, undefined);
});

test("launcher form: required params error and accept a typed value", () => {
  let state = beginHeadless();
  state = enter(state); // no issue
  state = type(state, "required-param");
  state = enter(state); // profile
  state = press(state, { sequence: "j" }).state;
  state = enter(state); // target param
  state = enter(state); // default target
  const before = press(state, { sequence: "\r" }); // ticket empty required
  assert.equal(before.state.step, "param");
  assert.match(before.state.error!, /ticket is required/);
  state = type(before.state, "ENG-9");
  state = enter(state);
  assert.equal(state.params.ticket, "ENG-9");
  assert.equal(state.step, "prompt");
});

test("launcher form: empty headless target and read-only toggles are rejected in place", () => {
  let state = beginHeadless();
  state = press(state, { sequence: "\r" }).state; // no issue
  const invalid = press(state, { sequence: "\r" }); // no slug
  assert.equal(invalid.state.step, "slug");
  assert.match(invalid.state.error!, /Linear issue/);

  state = type(invalid.state, "ok-task");
  state = enter(state); // profile
  state = press(state, { sequence: "3" }).state; // audit (read-only)
  state = enter(state); // options
  const plan = press(state, { sequence: "1" });
  assert.match(plan.state.error!, /read-only/);
  assert.equal(plan.state.plan, false);
  const adversarial = press(plan.state, { sequence: "3" });
  assert.match(adversarial.state.error!, /requires an implementation run/);
});

test("launcher form: Esc and Ctrl-C cancel, Backspace edits text", () => {
  const state = startLauncher(profiles());
  assert.deepEqual(press(state, { sequence: "\u001b" }), { state, cancel: true });
  assert.deepEqual(press(state, { sequence: "\u0003" }), { state, cancel: true });

  let issue = beginHeadless();
  issue = type(issue, "ENG");
  issue = press(issue, { name: "backspace" }).state;
  assert.equal(issue.buffer, "EN");
  issue = type(issue, "G");
  assert.equal(issue.buffer, "ENG");
});
