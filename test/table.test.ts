import { test } from "node:test";
import { strict as assert } from "node:assert";
import { pad, table } from "../src/lib/table.ts";

test("table: columns sized to the widest cell, not a hardcoded pad", () => {
  // 29-char task ids overflowed the old ID pad of 20.
  const out = table(
    ["ID", "REPO", "STATUS", "BRANCH", "WORKTREE"],
    [
      ["test-approval-20261119-205801", "dev-orchestrator", "running", "dev/test-approval", "/tmp/wt"],
      ["fix", "web-app", "stopped", "dev/fix", "/tmp/wt2"],
    ],
  );
  const lines = out.split("\n");
  // Every column starts at the same offset in every row.
  assert.equal(lines[0].indexOf("REPO"), lines[1].indexOf("dev-orchestrator"));
  assert.equal(lines[0].indexOf("STATUS"), lines[1].indexOf("running"));
  assert.equal(lines[0].indexOf("BRANCH"), lines[1].indexOf("dev/test-approval"));
  assert.equal(lines[0].indexOf("WORKTREE"), lines[1].indexOf("/tmp/wt"));
  // Short cells are padded to the shared width (29-char id column); the
  // last column is not.
  assert.equal(lines[2].startsWith("fix".padEnd(29)), true);
  assert.equal(lines[2].endsWith("/tmp/wt2"), true);
});

test("table: headers wider than data still align", () => {
  const out = table(["ID", "STATUS"], [["a", "b"]]);
  const lines = out.split("\n");
  assert.equal(lines[0], "ID STATUS");
  assert.equal(lines[1], "a  b");
});

test("table: single row, cells shorter than header", () => {
  const out = table(["ID", "STATUS", "REX", "AGENT", "DIRTY", "BRANCH"], [["x", "y", "z", "w", "v", "u"]]);
  const lines = out.split("\n");
  assert.equal(lines[0], "ID STATUS REX AGENT DIRTY BRANCH");
  assert.equal(lines[1], "x  y      z   w     v     u");
});

test("pad: matches its contract", () => {
  assert.equal(pad("ab", 4), "ab  ");
  assert.equal(pad("abc", 2), "abc");
});
