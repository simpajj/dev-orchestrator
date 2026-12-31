import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReviewSnapshot, reviewWorktreePath } from "../src/lib/review/snapshot.ts";
import { reviewPrompt } from "../src/lib/review/workflow.ts";
import type { TaskRepo } from "../src/lib/state.ts";

function initRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  execFileSync("git", ["checkout", "-q", "-b", "fader/feat"], { cwd: dir });
}

test("multi-repo snapshot: committed + uncommitted + untracked in each repo; impl untouched", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-snap-"));
  try {
    const core = join(root, "core");
    const web = join(root, "web-app");
    initRepo(core, { "api.js": "export function getUser() {}\n" });
    initRepo(web, { "client.js": "import { getUser } from 'core-api';\n" });

    // Committed change on the impl branch (real workflows commit).
    writeFileSync(join(core, "api.js"), "export function getUser() {}\nexport function deleteUser() {}\n");
    writeFileSync(join(web, "client.js"), "import { getUser, deleteUser } from 'core-api';\n");
    execFileSync("git", ["add", "."], { cwd: core });
    execFileSync("git", ["commit", "-q", "-m", "feat"], { cwd: core });
    execFileSync("git", ["add", "."], { cwd: web });
    execFileSync("git", ["commit", "-q", "-m", "feat"], { cwd: web });

    // Uncommitted + untracked on top (must appear in the snapshot copy).
    writeFileSync(join(core, "api.js"), "export function getUser() {}\nexport function deleteUser() {}\n// tweak\n");
    writeFileSync(join(core, "extra.txt"), "untracked\n");
    mkdirSync(join(core, "nested"));
    writeFileSync(join(core, "nested", "deep.txt"), "deep\n");
    writeFileSync(join(web, "notes.txt"), "wip\n");

    const coreRepo: TaskRepo = {
      repoRoot: core,
      worktree: join(root, "core.worktrees", "feat"),
      branch: "fader/feat",
    };
    const webRepo: TaskRepo = { repoRoot: web, worktree: join(root, "web-app.worktrees", "feat"), branch: "fader/feat" };
    // The impl worktrees in this test are the repo roots (simpler setup).
    coreRepo.worktree = core;
    webRepo.worktree = web;

    const s1 = await buildReviewSnapshot(coreRepo, "main");
    const s2 = await buildReviewSnapshot(webRepo, "main");
    // The base must be the task's base ref (what the reviewer diffs against),
    // never the impl branch itself (that would render an empty diff command).
    assert.equal(s1.base, "main");
    assert.equal(s2.base, "main");

    // Committed state present…
    assert.ok(existsSync(join(s1.worktree, "api.js")));
    assert.ok(existsSync(join(s2.worktree, "client.js")));
    // …plus uncommitted and untracked copies…
    assert.match(readFileSync(join(s1.worktree, "api.js"), "utf8"), /deleteUser/);
    assert.match(readFileSync(join(s1.worktree, "extra.txt"), "utf8"), /untracked/);
    assert.match(readFileSync(join(s1.worktree, join("nested", "deep.txt")), "utf8"), /deep/);
    assert.match(readFileSync(join(s2.worktree, "client.js"), "utf8"), /deleteUser/);
    // …and the implementation worktrees untouched.
    assert.match(readFileSync(join(core, "api.js"), "utf8"), /deleteUser/);
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: core }).toString();
    assert.match(status, /api\.js/); // uncommitted change still there, not committed

    // Reviewer-side diff works against base.
    const diff = execFileSync("git", ["diff", "main..fader/feat"], { cwd: s1.worktree }).toString();
    assert.match(diff, /deleteUser/);
    // The reviewer's actual command: git diff <base> — working tree vs base,
    // one command that captures committed and uncommitted changes.
    const wtDiff = execFileSync("git", ["diff", "main"], { cwd: s1.worktree }).toString();
    assert.match(wtDiff, /deleteUser/); // committed change
    assert.match(wtDiff, /tweak/); // uncommitted change
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("snapshot mirrors uncommitted deletions (reviewer must see them)", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-snap-del-"));
  try {
    const repo = join(root, "core");
    initRepo(repo, { "keep.txt": "kept\n", "gone.txt": "will be deleted\n" });
    // Uncommitted deletion in the impl worktree (file still in the commit).
    rmSync(join(repo, "gone.txt"));
    const tr: TaskRepo = { repoRoot: repo, worktree: repo, branch: "fader/feat" };
    const snap = await buildReviewSnapshot(tr, "main");
    assert.ok(existsSync(join(snap.worktree, "keep.txt")), "kept file present");
    assert.ok(!existsSync(join(snap.worktree, "gone.txt")), "deleted file absent from snapshot");
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: repo }).toString();
    assert.match(status, /gone\.txt/); // impl worktree still has the uncommitted deletion
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reviewWorktreePath is per-repo and distinct", () => {
  const p1 = reviewWorktreePath({ repoRoot: "/a/core", worktree: "/a/core.worktrees/feat", branch: "fader/feat" });
  const p2 = reviewWorktreePath({ repoRoot: "/a/web-app", worktree: "/a/web-app.worktrees/feat", branch: "fader/feat" });
  assert.equal(p1, "/a/core.worktrees/feat-review");
  assert.equal(p2, "/a/web-app.worktrees/feat-review");
});

test("review prompt covers all repos, cross-repo instructions, findings path; no commit/push", () => {
  const prompt = reviewPrompt({
    taskId: "t",
    repos: [
      { name: "core", reviewWorktree: "/s/core", base: "main", implBranch: "fader/x", primary: true },
      { name: "web-app", reviewWorktree: "/s/web", base: "main", implBranch: "fader/x" },
    ],
    findingsPath: "/findings.md",
  });
  assert.match(prompt, /\/s\/core/);
  assert.match(prompt, /\/s\/web/);
  assert.match(prompt, /Multi-repo review/);
  assert.match(prompt, /cross-repo/i);
  assert.match(prompt, /\/findings\.md/);
  assert.match(prompt, /Do not commit or push/);
  // The diff command must be working-tree-vs-base (includes uncommitted),
  // not a commit range against the impl branch (which would render empty).
  assert.match(prompt, /git -C \/s\/core diff main\n/);
  assert.doesNotMatch(prompt, /diff main\.\.fader\/x/);
  assert.match(prompt, /status --porcelain to see them/);
  assert.doesNotMatch(prompt, /git add -A/); // never a commit instruction

  // Single-repo prompt stays single-repo.
  const single = reviewPrompt({
    taskId: "t",
    repos: [{ name: "core", reviewWorktree: "/s/core", base: "main", implBranch: "fader/x", primary: true }],
    findingsPath: "/findings.md",
  });
  assert.doesNotMatch(single, /Multi-repo review/);
});
