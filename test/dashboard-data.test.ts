import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectDir } from "../src/lib/state.ts";
import { loadDashboardEntries } from "../src/lib/dashboard/data.ts";

function taskFile(repoRoot: string, id: string, version = 5): string {
  return JSON.stringify(
    {
      version,
      repoRoot,
      tasks: [
        {
          id,
          branch: `fader/${id}`,
          worktree: `/tmp/${id}`,
          base: "main",
          status: "stopped",
          createdAt: "2026-01-01T00:00:00.000Z",
          piSessionId: "legacy-field",
        },
      ],
    },
    null,
    2,
  );
}

test("dashboard data: repo scope reads only that project and never rewrites old state", () => {
  const previous = process.env["FADER_STATE_ROOT"];
  const root = mkdtempSync(join(tmpdir(), "fader-ui-data-"));
  const repo = join(root, "repo");
  const otherRepo = join(root, "other");
  try {
    process.env["FADER_STATE_ROOT"] = join(root, "state");
    const scopedDir = projectDir(repo);
    const otherDir = join(process.env["FADER_STATE_ROOT"]!, "projects", "other-12345678");
    mkdirSync(scopedDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    const scopedFile = join(scopedDir, "tasks.json");
    const original = taskFile(repo, "scoped-task", 1);
    writeFileSync(scopedFile, original);
    writeFileSync(join(otherDir, "tasks.json"), taskFile(otherRepo, "other-task"));

    const result = loadDashboardEntries({ repoRoot: repo });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.entries.map((entry) => entry.task.id), ["scoped-task"]);
    assert.equal(result.entries[0]!.repoRoot, repo);
    // Loading a v1 file migrates in memory only; the dashboard must not write.
    assert.equal(readFileSync(scopedFile, "utf8"), original);
  } finally {
    if (previous === undefined) delete process.env["FADER_STATE_ROOT"];
    else process.env["FADER_STATE_ROOT"] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("dashboard data: outside a repo it scans every project like fader list", () => {
  const previous = process.env["FADER_STATE_ROOT"];
  const root = mkdtempSync(join(tmpdir(), "fader-ui-data-all-"));
  try {
    process.env["FADER_STATE_ROOT"] = join(root, "state");
    const projects = join(process.env["FADER_STATE_ROOT"]!, "projects");
    for (const [dir, repo, id] of [
      ["a-11111111", "/repos/a", "task-a"],
      ["b-22222222", "/repos/b", "task-b"],
    ] as const) {
      mkdirSync(join(projects, dir), { recursive: true });
      writeFileSync(join(projects, dir, "tasks.json"), taskFile(repo, id));
    }

    const result = loadDashboardEntries();
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.entries.map((entry) => entry.task.id), ["task-a", "task-b"]);
    assert.deepEqual(result.entries.map((entry) => entry.repoRoot), ["/repos/a", "/repos/b"]);
  } finally {
    if (previous === undefined) delete process.env["FADER_STATE_ROOT"];
    else process.env["FADER_STATE_ROOT"] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("dashboard data: blocking review findings are exposed for the f hotkey guard", () => {
  const previous = process.env["FADER_STATE_ROOT"];
  const root = mkdtempSync(join(tmpdir(), "fader-ui-data-review-"));
  const repo = join(root, "repo");
  try {
    const state = join(root, "state");
    process.env["FADER_STATE_ROOT"] = state;
    const project = projectDir(repo);
    const reviewDir = join(state, "reviews", "reviewed", "run-1");
    mkdirSync(project, { recursive: true });
    mkdirSync(reviewDir, { recursive: true });
    writeFileSync(
      join(reviewDir, "findings.md"),
      "# Review\n\n## Findings\n\n### [blocking] Real bug\n- File: a.ts:1\n\n### [minor] Nit\n",
    );
    writeFileSync(
      join(project, "tasks.json"),
      JSON.stringify({
        version: 5,
        repoRoot: repo,
        tasks: [
          {
            id: "reviewed",
            branch: "fader/reviewed",
            worktree: "/tmp/reviewed",
            base: "main",
            status: "stopped",
            createdAt: "2026-01-01T00:00:00.000Z",
            workers: [
              {
                dir: reviewDir,
                startedAt: "2026-01-01T00:00:00.000Z",
                role: "review",
                outcome: "completed",
              },
            ],
          },
        ],
      }),
    );

    const result = loadDashboardEntries({ repoRoot: repo });
    assert.deepEqual(result.errors, []);
    assert.equal(result.entries[0]!.blockingFindings, 1);
  } finally {
    if (previous === undefined) delete process.env["FADER_STATE_ROOT"];
    else process.env["FADER_STATE_ROOT"] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
