import { test } from "node:test";
import { strict as assert } from "node:assert";
import { orphanedRunners, RUNNER_PATTERN, type RunnerProcess } from "../src/lib/runners.ts";

const proc = (pid: number, ppid: number, command: string): RunnerProcess => ({ pid, ppid, command });

const PI = "node /opt/homebrew/bin/pi -e lifecycle-recorder.ts --provider openrouter";
const JEST_WORKER = "node /repo/node_modules/jest-worker/build/processChild.js";
const JEST_BIN = "node ./node_modules/.bin/jest --runInBand";
const JEST_PIPED = '/bin/bash -c ./node_modules/.bin/jest --silent --runInBand 2>&1 | tail -8';
const DEV_CLI = "node /Users/dev/dev-orchestrator/src/cli.ts _workflow-supervisor acme-1234";
const UNRELATED = "rg jest test/";

test("RUNNER_PATTERN: matches runner binaries and worker children, never mentions in other commands", () => {
  assert.match(JEST_BIN, RUNNER_PATTERN);
  assert.match(JEST_PIPED, RUNNER_PATTERN);
  assert.match(JEST_WORKER, RUNNER_PATTERN);
  assert.match("npx vitest run --reporter=json node_modules/.bin/vitest", RUNNER_PATTERN);
  assert.doesNotMatch(UNRELATED, RUNNER_PATTERN);
  assert.doesNotMatch("vim jest.config.ts", RUNNER_PATTERN);
  assert.doesNotMatch("git log --grep=jest", RUNNER_PATTERN);
});

test("orphanedRunners: jest reparented to launchd (ppid 1) is orphaned", () => {
  const orphans = orphanedRunners([proc(100, 1, JEST_BIN)]);
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0]!.pid, 100);
});

test("orphanedRunners: runner under a live pi ancestor is owned — never reported", () => {
  const orphans = orphanedRunners([
    proc(10, 1, PI),
    proc(20, 10, JEST_PIPED), // bash -c wrapper, parent pi
    proc(21, 20, JEST_BIN),
  ]);
  assert.equal(orphans.length, 0);
});

test("orphanedRunners: the Monday-class stray — bash wrapper + jest both orphaned (chain ends at pid 1)", () => {
  const orphans = orphanedRunners([
    proc(30, 1, JEST_PIPED), // orphaned bash wrapper (its pi died)
    proc(31, 30, JEST_BIN),
  ]);
  assert.deepEqual(orphans.map((o) => o.pid).sort(), [30, 31]);
});

test("orphanedRunners: jest-worker child whose parent jest is gone (ppid dead) is orphaned", () => {
  const orphans = orphanedRunners([proc(40, 999, JEST_WORKER)]); // 999 not in table
  assert.equal(orphans.length, 1);
});

test("orphanedRunners: runner under the dev CLI (workflow supervisor tree) is owned", () => {
  const orphans = orphanedRunners([
    proc(50, 1, DEV_CLI),
    proc(51, 50, JEST_BIN),
  ]);
  assert.equal(orphans.length, 0);
});

test("orphanedRunners: non-runner processes are never reported", () => {
  assert.equal(orphanedRunners([proc(60, 1, UNRELATED), proc(61, 1, "tail -f server.log")]).length, 0);
});

test("orphanedRunners: ancestor cycles are handled (treated as detached)", () => {
  const orphans = orphanedRunners([
    proc(70, 71, JEST_BIN),
    proc(71, 70, "some daemon that adopted it"),
  ]);
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0]!.pid, 70);
});
