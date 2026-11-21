import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceMap, writeWorkspaceMap } from "../src/lib/workspace.ts";

const repos = [
  { worktree: "/repo/core.worktrees/x", repoRoot: "/repo/core" },
  { worktree: "/repo/api.worktrees/x", repoRoot: "/repo/api" },
];

test("workspaceMap: numbered work order, primary flagged, dev-only .env note", () => {
  const map = workspaceMap(repos);
  assert.match(map, /You own the following worktrees/);
  assert.match(map, /1\. \/repo\/core\.worktrees\/x \(repo: core\) — work here first/);
  assert.match(map, /2\. \/repo\/api\.worktrees\/x \(repo: api\) — then here/);
  // The .env copies are developer-only and agent-unreadable (seatbelt deny);
  // the map says so up front so the agent never burns a turn on EPERM.
  assert.match(map, /\.env\* files in these worktrees are developer-only and unreadable/);
});

test("writeWorkspaceMap: lands in the run dir (never the worktree), returns path", () => {
  const runDir = mkdtempSync(join(tmpdir(), "ws-map-"));
  try {
    const p = writeWorkspaceMap(runDir, repos);
    assert.equal(p, join(runDir, "workspace.md"));
    assert.ok(existsSync(p));
    const body = readFileSync(p, "utf8");
    assert.match(body, /You own the following worktrees/);
    assert.ok(!body.includes("undefined"), "no unformatted entries");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});
