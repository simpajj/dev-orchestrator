import {
  branchExists,
  defaultMergeTarget,
  repoRootFrom,
  siblingWorktreePath,
  worktreeAdd,
  worktreePathExists,
} from "./git.ts";
import { backendForTask } from "./backends/index.ts";
import { copyEnvFiles } from "./env-files.ts";
import { findTask, upsertTask, type Task, type TaskRepo } from "./state.ts";

export const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

export function validateSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) {
    throw new Error(`invalid task id "${slug}": use lowercase letters, digits, hyphens`);
  }
}

export interface CreateTaskOptions {
  base?: string;
}

/** Validate, create the worktree + branch, and persist a new task. */
export async function createTask(
  repoRoot: string,
  slug: string,
  base?: string,
): Promise<Task> {
  validateSlug(slug);
  const branch = `dev/${slug}`;
  const worktree = siblingWorktreePath(repoRoot, slug);
  const from = base ?? (await defaultMergeTarget(repoRoot));

  if (findTask(repoRoot, slug)) throw new Error(`task "${slug}" already exists (dev list to see tasks)`);
  if (await branchExists(repoRoot, branch)) throw new Error(`branch ${branch} already exists`);
  if (await worktreePathExists(repoRoot, worktree)) {
    throw new Error(`worktree path already exists: ${worktree}`);
  }

  await worktreeAdd(repoRoot, worktree, branch, from);

  // Propagate untracked .env* files (worktrees don't carry them) and
  // exclude from staging so agents can never commit secrets.
  const envCopied = await copyEnvFiles(repoRoot, worktree).catch(() => [] as string[]);

  const task: Task = {
    id: slug,
    branch,
    worktree,
    base: from,
    status: "new",
    createdAt: new Date().toISOString(),
    // Normalized: single-repo tasks carry repos[0] too, so every consumer
    // (supervisor, watch, doctor) can persist via repos[0].repoRoot.
    repos: [{ repoRoot, worktree, branch, base: from }],
  };
  upsertTask(repoRoot, task);
  if (envCopied.length > 0) {
    // eslint-disable-next-line no-console
    console.error(`[env] copied ${envCopied.join(", ")} into the worktree (excluded from staging)`);
  }
  return task;
}

/**
 * Multi-repo task: one branch + worktree per repo, one task record owned by
 * the primary (first) repo. All repos are validated before any worktree is
 * created, so partial failures are unlikely (not impossible — a mid-flight
 * failure leaves earlier worktrees in place; `dev clean` removes them).
 */
export async function createMultiRepoTask(
  repoPaths: string[],
  slug: string,
  base?: string,
): Promise<Task> {
  validateSlug(slug);
  const branch = `dev/${slug}`;

  // Resolve and validate every repo first.
  const repos: TaskRepo[] = [];
  const bases: string[] = [];
  for (const p of repoPaths) {
    const root = await repoRootFrom(p);
    if (!root) throw new Error(`not a git repository: ${p}`);
    if (repos.some((r) => r.repoRoot === root)) continue; // dedupe
    const worktree = siblingWorktreePath(root, slug);
    if (await branchExists(root, branch)) throw new Error(`branch ${branch} already exists in ${root}`);
    if (await worktreePathExists(root, worktree)) throw new Error(`worktree path already exists: ${worktree}`);
    const from = base ?? (await defaultMergeTarget(root));
    repos.push({ repoRoot: root, worktree, branch, base: from });
    bases.push(from);
  }
  if (repos.length === 0) throw new Error("no repositories resolved");

  for (let i = 0; i < repos.length; i++) {
    const r = repos[i]!;
    await worktreeAdd(r.repoRoot, r.worktree, r.branch, bases[i]);
    await copyEnvFiles(r.repoRoot, r.worktree).catch(() => [] as string[]);
  }

  const primary = repos[0]!;
  const task: Task = {
    id: slug,
    branch: primary.branch,
    worktree: primary.worktree,
    base: bases[0]!,
    status: "new",
    createdAt: new Date().toISOString(),
    repos,
  };
  upsertTask(primary.repoRoot, task);
  return task;
}

/**
 * Launch an agent pane in a task's EXISTING live Rex session (relaunch after
 * detach, or recovery from a crash mid-launch). Fails when the session is
 * gone or an agent is already running. Persists the new agent block id and
 * running status atomically after the launch succeeds.
 */
export async function relaunchInSession(
  task: Task,
  fallbackRepoRoot: string,
  args: string[],
  label = "Agent",
): Promise<string> {
  if (!task.sessionId) throw new Error("task has no session");
  const backend = backendForTask(task);
  if (!(await backend.sessionAlive(task.sessionId))) {
    throw new Error(`session ${task.sessionId} is gone`);
  }
  if (task.agentPaneId) {
    const ps = await backend.processState(task.sessionId, task.agentPaneId);
    if (ps.reachable && ps.running) {
      throw new Error(`agent for "${task.id}" is already running`);
    }
  }
  const cwd = task.worktree;
  // Split beside the shell pane (side-by-side UX); fall back to a new tab
  // when the shell pane no longer exists.
  const anchor = task.shellPaneId;
  const agentPaneId = (anchor && (await backend.sessionAlive(task.sessionId))
    ? await backend.split(task.sessionId, { cwd, anchorPaneId: anchor, label, keepOpen: true, args, ratio: 50 })
    : undefined)
    ?? (await backend.run(task.sessionId, { cwd, label, keepOpen: true, args }));
  if (!agentPaneId) throw new Error("backend returned no pane id");
  task.agentPaneId = agentPaneId;
  task.status = "running";
  upsertTask(fallbackRepoRoot, task);
  return agentPaneId;
}
