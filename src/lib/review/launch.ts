import { mkdirSync, writeFileSync } from "node:fs";

import { basename, join } from "node:path";
import { loadConfig } from "../config.ts";
import { backendForTask } from "../backends/index.ts";
import type { BackendKind } from "../backends/types.ts";
import { findTaskAnywhere, mutateTaskIf, reposOf, type Task, type TaskRepo } from "../state.ts";
import { buildReviewSnapshot, type ReviewSnapshot } from "./snapshot.ts";
import { latestOutcomeOf, reviewFindingsDir, reviewPrompt } from "./workflow.ts";
import { stopReviewRun } from "./stop.ts";
import { prepareSandbox } from "../sandbox/launch.ts";
import { writeRunSh } from "../workers/store.ts";
import {
  ensureTrustedRunDir,
  trustedEventsPath,
  trustedExitCodePath,
  trustedSandboxPrefix,
} from "../trusted.ts";

/**
 * Review worker launch — shared by the detached supervisor, `fader wait`
 * (workflow mode), and `fader doctor --fix`. The persisted stage gate
 * (reviewStatus starting/running) keeps concurrent callers safe;
 * launchReview is called only after the gate has been flipped atomically.
 */
export async function launchReviewWorker(task: Task): Promise<void> {
  const config = loadConfig();
  const repos = reposOf(task, "");
  const runStartedAt = new Date().toISOString();
  const runDir = reviewFindingsDir(task.id, runStartedAt);
  mkdirSync(runDir, { recursive: true });
  const findingsPath = join(runDir, "findings.md");
  writeFileSync(findingsPath, "", { flag: "wx" }); // reserve; reviewer fills it

  // Frozen snapshot per repo (cross-repo tasks review all of them).
  const snapshots: Array<ReviewSnapshot & { repo: TaskRepo; name: string }> = [];
  for (const repo of repos) {
    // Per-repo base: recorded at creation (multi-repo tasks may have
    // independent bases); legacy records fall back to the task-level base.
    const snap = await buildReviewSnapshot(repo, repo.base ?? task.base);
    snapshots.push({
      ...snap,
      repo,
      name: basename(repo.repoRoot) || repo.repoRoot.split("/").filter(Boolean).pop() || "repo",
    });
  }
  const primary = snapshots[0]!;
  const prompt = reviewPrompt({
    taskId: task.id,
    // Auto launches always see "completed" (the gate); anything else means a
    // manual force-launch mid-implementation or after a failed impl run —
    // the reviewer gets a calibration note.
    implOutcome: latestOutcomeOf(task, "implementation"),
    repos: snapshots.map((s) => ({
      name: s.name,
      reviewWorktree: s.worktree,
      base: s.base,
      implBranch: s.repo.branch,
      primary: s === primary,
    })),
    findingsPath,
  });

  // Sandbox: reviewer is sandboxed by default — read-only snapshots, writes
  // limited to the run dir (findings), network via the task gateway.
  const sandbox = await prepareSandbox({
    taskId: task.id,
    worktrees: [],
    readOnlyPaths: snapshots.map((s) => s.worktree),
    runDir,
  });
  // agentDir: the review worker's session store must be the run dir's
  // pi-agent dir (sandbox-denied otherwise — pi's default ~/.pi/agent/sessions
  // is not writable; the run-dir copy is seeded with auth.json by
  // prepareSandbox). Same contract as implementation workers.
  const trustedDir = ensureTrustedRunDir(runDir);
  const runSh = writeRunSh(
    trustedDir,
    sandbox.gatewayPort,
    trustedSandboxPrefix(sandbox.prefix, runDir),
    sandbox.agentDir,
    {
      // Review workers have no grants, but the launcher env (telemetry and
      // version-check disabled) must still apply to every pi invocation.
      // FADER_RUN_DIR keeps RUN_CACHE in the worker-writable run dir now that
      // events live in the trusted tree.
      env: { ...sandbox.env, FADER_RUN_DIR: runDir },
    },
  );
  const workerArgs = [
    "bash", runSh,
    primary.worktree, trustedEventsPath(runDir), trustedExitCodePath(runDir),
    config.defaultModel, config.defaultThinking,
    prompt,
  ];

  // Review pane: reuse the implementation's session when alive (easy to
  // watch side by side); otherwise a dedicated review session on the same
  // backend as the task.
  const backend = backendForTask(task);
  let sessionId = task.sessionId;
  let anchor: string | undefined = task.shellPaneId;
  if (!sessionId || !(await backend.sessionAlive(sessionId))) {
    const created = await backend.newSession(`fader-${task.id}-review`, primary.worktree, "Workspace");
    sessionId = created.sessionId;
    anchor = created.shellPaneId;
  }
  const paneId = (anchor
    ? await backend.split(sessionId, { cwd: primary.worktree, anchorPaneId: anchor, label: "Review", keepOpen: true, args: workerArgs, ratio: 50 })
    : undefined)
    ?? (await backend.run(sessionId, { cwd: primary.worktree, label: "Review", keepOpen: true, args: workerArgs }));
  if (!paneId) throw new Error("backend returned no pane id");

  const launchGeneration = task.workflow?.reviewGeneration;
  const mutated = mutateTaskIf(
    owningRoot(task),
    task.id,
    (fresh) =>
      fresh.workflow?.reviewStatus === "starting" &&
      fresh.workflow.reviewGeneration === launchGeneration,
    (fresh) => {
      fresh.backend = task.backend ?? ("rex" as BackendKind);
      fresh.workflow = { ...fresh.workflow!, reviewStatus: "running" };
      fresh.workers = [
        ...(fresh.workers ?? []),
        {
          dir: runDir,
          startedAt: runStartedAt,
          role: "review",
          sessionId,
          agentPaneId: paneId,
        },
      ];
    },
  );
  if (!mutated) {
    // A newer generation (restart/force) superseded this launch while the
    // snapshot/pane was being prepared. Stop our duplicate before it reviews
    // in parallel; the persisted workflow now belongs to the newer launch.
    await stopReviewRun(
      task,
      {
        dir: runDir,
        startedAt: runStartedAt,
        role: "review",
        sessionId,
        agentPaneId: paneId,
      },
      { closePane: true },
    );
  }
}

export function owningRoot(task: Task): string {
  const root = task.repos?.[0]?.repoRoot;
  if (root) return root;
  // Legacy pre-normalization records: derive from the sibling worktree path.
  const parts = task.worktree.split("/").filter(Boolean);
  const name = parts.at(-2)?.replace(/\.worktrees$/, "") ?? "repo";
  return `/${parts.slice(0, -2).join("/")}/${name}`;
}

export function implRepo(task: Task): TaskRepo {
  const r = task.repos?.[0];
  if (r) return r;
  return { repoRoot: owningRoot(task), worktree: task.worktree, branch: task.branch };
}
