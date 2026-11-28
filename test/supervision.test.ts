import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { supervisedExec, effectiveTimeoutMs } from "../src/lib/exec-supervision.ts";
import { descendantsOf, listProcessTable, killTree, type ProcRow } from "../src/lib/proctree.ts";

// --- effective timeout --------------------------------------------------------

test("effective timeout: agent shorter wins, agent longer capped, absent → harness", () => {
  assert.equal(effectiveTimeoutMs(100, 1_000), 100); // advisory honored when shorter
  assert.equal(effectiveTimeoutMs(10_000, 1_000), 1_000); // authoritative cap
  assert.equal(effectiveTimeoutMs(undefined, 1_000), 1_000);
  assert.equal(effectiveTimeoutMs(Number.NaN, 1_000), 1_000);
  assert.equal(effectiveTimeoutMs(0, 1_000), 1_000);
});

// --- supervised exec ----------------------------------------------------------

test("normal command completion returns the child's exit code", async () => {
  const r = await supervisedExec("echo hello", {
    harnessTimeoutMs: 10_000,
    terminationGraceMs: 100,
    cleanupTimeoutMs: 1_000,
  });
  assert.equal(r.exitCode, 0);
  assert.equal(r.timedOut, false);
  assert.equal(r.killed, false);
});

test("command exceeding its deadline is killed and reported as 124", async () => {
  const events: unknown[] = [];
  const r = await supervisedExec("echo started; sleep 30", {
    harnessTimeoutMs: 300,
    terminationGraceMs: 100,
    cleanupTimeoutMs: 1_000,
    onEvent: (ev) => events.push(ev),
  });
  assert.equal(r.exitCode, 124);
  assert.equal(r.timedOut, true);
  assert.equal(events.length, 1);
  assert.match((events[0] as { kind: string }).kind, /timeout/);
}, 15_000);

test("agent-supplied timeout is advisory only: shorter honored, longer capped", async () => {
  // Agent asks for 100ms: honored (shorter than harness 30s).
  const r1 = await supervisedExec("sleep 30", {
    agentTimeoutMs: 100,
    harnessTimeoutMs: 30_000,
    terminationGraceMs: 100,
    cleanupTimeoutMs: 1_000,
  });
  assert.equal(r1.timedOut, true);
  assert.equal(r1.exitCode, 124);
  // Agent asks for 60s: harness caps at 250ms.
  const r2 = await supervisedExec("sleep 60", {
    agentTimeoutMs: 60_000,
    harnessTimeoutMs: 250,
    terminationGraceMs: 100,
    cleanupTimeoutMs: 1_000,
  });
  assert.equal(r2.timedOut, true);
}, 15_000);

/**
 * Boundary (documented, deliberate): a process that DETACHES into its own
 * session (setsid/nohup/detached spawn) AND reparents to launchd within
 * the command's lifetime is unreachable by group kill and ancestry — the
 * per-command supervisor cannot see it. Those are the orphans
 * `dev doctor --kill-runners` and the supervisor's worker-level sweep
 * (proctree ancestry over the run.sh tree) are for. This module owns the
 * realistic failure class: piped/normal children and workers that survive
 * a kill of the immediate shell.
 */

test("children surviving parent termination are killed via the process group", async () => {
  // The command forks a subshell child that would outlive a kill of the
  // immediate shell; the group kill must reap the whole tree.
  const script = `sh -c 'sleep 30' & sleep 30; wait`;
  const events: Array<{ kind: string; survivors: number[] }> = [];
  const r = await supervisedExec(script, {
    harnessTimeoutMs: 250,
    terminationGraceMs: 100,
    cleanupTimeoutMs: 1_000,
    onEvent: (ev) => events.push(ev as { kind: string; survivors: number[] }),
  });
  assert.equal(r.timedOut, true);
  // The whole tree was in one process group: nothing survives.
  const timeoutEvent = events.find((e) => e.kind === "timeout");
  assert.ok(timeoutEvent);
  assert.deepEqual(timeoutEvent.survivors, []);
}, 15_000);

test("graceful termination first, forced when SIGTERM is ignored", async () => {
  // A trap-ignoring process: TERM cannot kill it, KILL must.
  const script = `trap '' TERM; echo ready; sleep 30`;
  const r = await supervisedExec(script, {
    harnessTimeoutMs: 200,
    terminationGraceMs: 150,
    cleanupTimeoutMs: 1_000,
  });
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, 124);
  assert.deepEqual(r.survivors, []);
}, 15_000);

test("stdout is captured and streamed", async () => {
  const chunks: string[] = [];
  const r = await supervisedExec("echo one; echo two 1>&2", {
    harnessTimeoutMs: 5_000,
    terminationGraceMs: 100,
    cleanupTimeoutMs: 1_000,
    onData: (b) => chunks.push(b.toString()),
  });
  assert.equal(r.exitCode, 0);
  const all = chunks.join("");
  assert.match(all, /one/);
  assert.match(all, /two/);
});

test("unspawnable command reports 127 without throwing", async () => {
  const r = await supervisedExec("definitely-not-a-real-binary-xyz", {
    harnessTimeoutMs: 2_000,
    terminationGraceMs: 100,
    cleanupTimeoutMs: 1_000,
  });
  assert.equal(r.exitCode, 127);
});

// --- proctree -----------------------------------------------------------------

async function spawnTree(): Promise<{ rootPid: number; childPid: number; grandchildPid: number }> {
  // root: node → spawns sleep (grandchild via sh -c so a child exists).
  const root = spawn("/bin/bash", ["-c", 'sh -c "sleep 120" & sleep 120'], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 300));
  const table = await listProcessTable();
  const kids = descendantsOf(root.pid!, table);
  assert.ok(kids.length >= 1, "expected descendants");
  const child = kids.find((pid) => {
    const row = table.find((r) => r.pid === pid)!;
    return row.command.includes("sleep");
  });
  return { rootPid: root.pid!, childPid: kids[0]!, grandchildPid: child ?? kids[0]! };
}

test("descendantsOf walks the ancestry chain", async () => {
  const { rootPid } = await spawnTree();
  const table = await listProcessTable();
  const kids = descendantsOf(rootPid, table);
  assert.ok(kids.length >= 1);
  const row: ProcRow | undefined = table.find((r) => r.pid === rootPid);
  assert.ok(row);
  // Cleanup.
  const result = await killTree(rootPid, table, { graceMs: 100, cleanupMs: 1_000 });
  assert.equal(result.survived.length, 0);
}, 15_000);

test("killTree terminates the whole tree and reports no survivors", async () => {
  const { rootPid } = await spawnTree();
  const table = await listProcessTable();
  const result = await killTree(rootPid, table, { graceMs: 150, cleanupMs: 1_000 });
  assert.equal(result.survived.length, 0);
  assert.ok(result.targeted.length >= 2);
  // Give the kernel a beat, then verify everything is really gone.
  await new Promise((r) => setTimeout(r, 250));
  const after = await listProcessTable();
  const stillThere = descendantsOf(rootPid, after).filter((pid) => after.some((r) => r.pid === pid));
  assert.equal(stillThere.length, 0);
}, 15_000);

test("killTree on an already-dead pid reports no targets and no survivors", async () => {
  const table: ProcRow[] = [{ pid: 999_999, ppid: 1, pgid: 999_999, command: "gone" }];
  const result = await killTree(999_999, table, { graceMs: 10, cleanupMs: 100, alive: () => false });
  assert.deepEqual(result.survived, []);
});
