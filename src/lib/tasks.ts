import { basename } from "node:path";
import {
  branchExists,
  defaultMergeTarget,
  fetchRemotes,
  hasCommits,
  headBranch,
  mergeBase,
  refExists,
  repoRootFrom,
  resolveFreshBaseRef,
  siblingWorktreePath,
  worktreeAdd,
  worktreeAddOrphan,
  worktreeBranchAt,
  worktreeCheckout,
  worktreePathExists,
  type FetchOutcome,
} from "./git.ts";
import { backendForTask } from "./backends/index.ts";
import { cloneDirsIntoWorktree, logCloneOutcome } from "./clone-dirs.ts";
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

/**
 * --base value syntax: a bare ref applies to every repo in the task; a
 * `name:ref` entry scopes a ref to the repo whose directory basename is
 * `name` (e.g. --base core:fader/stack — other repos keep their default merge
 * target). Entries are comma-separated: --base core:fader/x,web-app:fader/y.
 * Refs never contain colons (git forbids them), so the first colon always
 * separates scope from ref.
 */
export interface BaseEntries {
  /** Unscoped ref, applied to repos without a scoped match. */
  bare?: string;
  /** Repo basename → ref. */
  scoped: Map<string, string>;
}

export function parseBaseEntries(base: string | undefined): BaseEntries {
  const parsed: BaseEntries = { scoped: new Map() };
  if (!base) return parsed;
  for (const entry of base.split(",")) {
    const value = entry.trim();
    if (!value) continue;
    const colon = value.indexOf(":");
    if (colon === -1) {
      if (parsed.bare !== undefined) {
        throw new Error(`--base: multiple unscoped refs ("${parsed.bare}", "${value}") — scope one with <repo>:<ref>`);
      }
      parsed.bare = value;
    } else {
      const name = value.slice(0, colon);
      const ref = value.slice(colon + 1);
      if (!name) throw new Error(`--base "${value}": empty repo name before ":"`);
      if (!ref) throw new Error(`--base "${value}": empty ref after "${name}:"`);
      if (parsed.scoped.has(name)) throw new Error(`--base: duplicate entry for repo "${name}"`);
      parsed.scoped.set(name, ref);
    }
  }
  return parsed;
}

/** Base for one repo: scoped match for its basename, else the bare ref. */
export function baseForRepo(repoRoot: string, parsed: BaseEntries): string | undefined {
  return parsed.scoped.get(basename(repoRoot)) ?? parsed.bare;
}

/**
 * Base for an adopted branch — the fork point is unknowable from git alone
 * (especially for stacked branches): the explicit --base wins; otherwise the
 * merge base with the repo's default merge target is the best diff base.
 */
async function adoptedBase(repoRoot: string, branch: string, base: string | undefined): Promise<string> {
  if (base) return base;
  const target = await defaultMergeTarget(repoRoot);
  return await mergeBase(repoRoot, branch, target).catch(() => target);
}

/** Fetch failures are warnings: creation continues from local refs. */
function reportFetchOutcome(repoRoot: string, outcome: FetchOutcome): void {
  for (const f of outcome.failed) {
    // eslint-disable-next-line no-console
    console.error(
      `[fetch] WARNING: ${f.remote} fetch failed (${f.reason}) — using local refs in ${basename(repoRoot)}`,
    );
  }
}

/**
 * Validate, create the worktree + branch, and persist a new task.
 *
 * Existing fader/<slug> branches are adopted, not rejected: a missing worktree
 * is checked out from the branch; a worktree already at the standard path is
 * registered as-is. The recorded base is the explicit --base when given, else
 * the merge base with the default merge target. An already-registered task
 * record still fails — callers (fader new) surface that as "already exists".
 */
export async function createTask(
  repoRoot: string,
  slug: string,
  base?: string,
  cloneDirs: readonly string[] = [],
): Promise<Task> {
  validateSlug(slug);
  const branch = `fader/${slug}`;
  const worktree = siblingWorktreePath(repoRoot, slug);

  if (findTask(repoRoot, slug)) throw new Error(`task "${slug}" already exists (fader list to see tasks)`);

  const branchTaken = await branchExists(repoRoot, branch);
  const worktreeTaken = await worktreePathExists(repoRoot, worktree);
  if (worktreeTaken && (await worktreeBranchAt(repoRoot, worktree)) !== branch) {
    throw new Error(`worktree path already exists: ${worktree}`);
  }
  const adopt = branchTaken || worktreeTaken;
  const unborn = !(await hasCommits(repoRoot));
  let from: string;
  if (unborn) {
    if (base) {
      throw new Error(
        `--base ${base}: repo has no commits yet (${repoRoot}) — omit --base; the task branch starts empty`,
      );
    }
    from = (await headBranch(repoRoot)) ?? "main";
  } else {
    // New branches fork from up-to-date remote refs; adopted branches
    // already have a HEAD, so they need no network round-trip.
    if (!adopt) reportFetchOutcome(repoRoot, await fetchRemotes(repoRoot));
    from = adopt
      ? await adoptedBase(repoRoot, branch, base)
      : base ?? (await defaultMergeTarget(repoRoot));
  }
  // Local ref wins, unless it is behind its remote-tracking counterpart
  // (post-fetch) — then the remote ref is the current base. Falls back to
  // <remote>/<ref> when no local ref exists. Unresolvable refs keep their
  // name so the validation error below shows the user's original spelling.
  // Unborn repos have no refs to resolve — their base names the (unborn)
  // default branch.
  const baseRef = unborn ? from : ((await resolveFreshBaseRef(repoRoot, from)) ?? from);

  // Mutations only after every check (atomic failure). Unborn repos have no
  // refs to validate — their base names the unborn default branch.
  if (!unborn && !(await refExists(repoRoot, baseRef))) {
    throw new Error(`base ref does not exist (local or remote): ${from} (in ${repoRoot}) — git fetch --all may help`);
  }
  if (!worktreeTaken) {
    if (branchTaken) await worktreeCheckout(repoRoot, worktree, branch);
    else if (unborn) await worktreeAddOrphan(repoRoot, worktree, branch);
    else await worktreeAdd(repoRoot, worktree, branch, baseRef);
  }

  // Propagate untracked .env* files (worktrees don't carry them) and
  // exclude from staging so agents can never commit secrets.
  const envCopied = await copyEnvFiles(repoRoot, worktree).catch(() => [] as string[]);

  // APFS-clone configured untracked directories (node_modules …) into the
  // worktree — new worktrees only; adopted ones are not new. Best-effort:
  // failures are logged, never fatal (see lib/clone-dirs.ts).
  if (!worktreeTaken && cloneDirs.length > 0) {
    logCloneOutcome(await cloneDirsIntoWorktree(repoRoot, worktree, cloneDirs));
  }

  const task: Task = {
    id: slug,
    branch,
    worktree,
    base: baseRef,
    status: "new",
    createdAt: new Date().toISOString(),
    // Normalized: single-repo tasks carry repos[0] too, so every consumer
    // (supervisor, watch, doctor) can persist via repos[0].repoRoot.
    repos: [{ repoRoot, worktree, branch, base: baseRef, ...(unborn ? { unborn: true } : {}) }],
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
 * the primary (first) repo. Base refs may be scoped per repo via
 * `--base <repo>:<ref>` (see parseBaseEntries). Existing fader/<slug> branches
 * are adopted per repo (worktree checked out or registered as-is). Every
 * repo's resolved base is validated before any mutation — a bad ref fails
 * atomically with a per-repo report instead of leaving earlier repos
 * half-created with no task record for `fader clean` to find. (Residual risk:
 * a non-base mid-flight failure, e.g. disk full, still leaves earlier
 * worktrees in place.)
 */
interface RepoPlan {
  repo: TaskRepo;
  /** Branch or worktree already exists for this repo → adopt, don't create. */
  adopt: boolean;
  /** Adopted worktree already registered at the standard path. */
  worktreeTaken: boolean;
  /** Repo has no commits (unborn HEAD) — no base exists; the task branch
   *  starts empty via an orphan worktree. */
  unborn: boolean;
}

/** One repo before its base is resolved (after classification, before fetch). */
interface RepoSlot {
  root: string;
  worktree: string;
  adopt: boolean;
  worktreeTaken: boolean;
  unborn: boolean;
  /** Scoped --base entry for this repo, if any. */
  scoped?: string;
}

export async function createMultiRepoTask(
  repoPaths: string[],
  slug: string,
  base?: string,
  cloneDirs: readonly string[] = [],
): Promise<Task> {
  validateSlug(slug);
  const branch = `fader/${slug}`;
  const baseSpecs = parseBaseEntries(base);

  // Resolve and classify every repo first — no mutations until all checks
  // pass. Fetching is deferred: adopted repos need no fresh base, and unborn
  // repos have no refs at all.
  const slots: RepoSlot[] = [];
  for (const p of repoPaths) {
    const root = await repoRootFrom(p);
    if (!root) throw new Error(`not a git repository: ${p}`);
    if (slots.some((s) => s.root === root)) continue; // dedupe
    const worktree = siblingWorktreePath(root, slug);
    const branchTaken = await branchExists(root, branch);
    let worktreeTaken = false;
    if (await worktreePathExists(root, worktree)) {
      if ((await worktreeBranchAt(root, worktree)) !== branch) {
        throw new Error(`worktree path already exists: ${worktree}`);
      }
      worktreeTaken = true; // existing worktree on our branch: adopt in place
    }
    const adopt = branchTaken || worktreeTaken;
    const scoped = baseForRepo(root, baseSpecs);
    // A repo with no commits (freshly `git init`-ed) has no refs at all:
    // no base can exist, so the task branch starts empty (orphan worktree).
    const unborn = !(await hasCommits(root));
    if (unborn && scoped) {
      throw new Error(
        `--base ${scoped} (${basename(root)}): repo has no commits yet — omit --base for it; the task branch starts empty`,
      );
    }
    slots.push({ root, worktree, adopt, worktreeTaken, unborn, ...(scoped ? { scoped } : {}) });
  }
  if (slots.length === 0) throw new Error("no repositories resolved");

  // Refresh remote-tracking refs in parallel for repos that will get a new
  // branch, then resolve every base afterwards. Fetch is best-effort: a
  // failure warns and falls back to the local refs.
  const fetchSlots = slots.filter((s) => !s.adopt && !s.unborn);
  const fetchOutcomes = await Promise.all(fetchSlots.map((s) => fetchRemotes(s.root)));
  fetchOutcomes.forEach((outcome, i) => reportFetchOutcome(fetchSlots[i]!.root, outcome));

  const plans: RepoPlan[] = [];
  for (const s of slots) {
    let raw: string;
    if (s.unborn) {
      raw = (await headBranch(s.root)) ?? "main";
    } else {
      raw = s.adopt
        ? await adoptedBase(s.root, branch, s.scoped)
        : s.scoped ?? (await defaultMergeTarget(s.root));
    }
    // Local ref wins unless it is behind its remote-tracking counterpart
    // (post-fetch); missing local refs fall back to <remote>/<ref>. Unborn
    // repos have nothing to resolve — their base names the (unborn) default
    // branch the task branch starts empty on.
    const from = s.unborn ? raw : ((await resolveFreshBaseRef(s.root, raw)) ?? raw);
    plans.push({
      repo: { repoRoot: s.root, worktree: s.worktree, branch, base: from, ...(s.unborn ? { unborn: true } : {}) },
      adopt: s.adopt,
      worktreeTaken: s.worktreeTaken,
      unborn: s.unborn,
    });
  }
  const repos = plans.map((pl) => pl.repo);

  // A scoped entry naming no repo is a typo — fail before creating anything.
  const repoNames = repos.map((r) => basename(r.repoRoot));
  for (const name of baseSpecs.scoped.keys()) {
    if (!repoNames.includes(name)) {
      throw new Error(`--base ${name}:… matches no repo (repos: ${repoNames.join(", ")})`);
    }
  }

  // Atomic base validation (see doc comment above) — adopted bases too.
  const missing: string[] = [];
  for (const r of repos) {
    // Unborn repos have no refs to validate — their base names the default
    // branch the task branch starts empty on.
    if (!r.unborn && !(await refExists(r.repoRoot, r.base!))) {
      missing.push(`  ${basename(r.repoRoot)}: ${r.base} does not exist`);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `--base validation failed; nothing was created:\n${missing.join("\n")}\n` +
        "  (a ref that only exists on a remote is used automatically as <remote>/<ref> — git fetch --all may help)",
    );
  }

  for (const pl of plans) {
    const r = pl.repo;
    if (!pl.worktreeTaken) {
      if (pl.adopt) await worktreeCheckout(r.repoRoot, r.worktree, r.branch);
      else if (pl.unborn) await worktreeAddOrphan(r.repoRoot, r.worktree, r.branch);
      else await worktreeAdd(r.repoRoot, r.worktree, r.branch, r.base!);
    }
    await copyEnvFiles(r.repoRoot, r.worktree).catch(() => [] as string[]);
    if (!pl.worktreeTaken && cloneDirs.length > 0) {
      logCloneOutcome(await cloneDirsIntoWorktree(r.repoRoot, r.worktree, cloneDirs));
    }
  }

  const primary = repos[0]!;
  const task: Task = {
    id: slug,
    branch: primary.branch,
    worktree: primary.worktree,
    base: primary.base!,
    status: "new",
    createdAt: new Date().toISOString(),
    repos,
  };
  upsertTask(primary.repoRoot, task);
  return task;
}

/**
 * Launch an agent pane in a task's existing live Rex session (relaunch after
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
