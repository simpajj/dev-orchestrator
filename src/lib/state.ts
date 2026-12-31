import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BackendKind } from "./backends/types.ts";
import type { HumanInputRequest } from "./human-input.ts";

export type TaskStatus =
  | "new"
  | "starting"
  | "running"
  /** Plan-first execution: plan saved, human approval pending (fader approve). */
  | "awaiting_approval"
  /** The worker blocked on ask_human and is waiting for `fader answer`. */
  | "needs_input"
  | "stopped"
  | "merged";

/** Pending model-initiated question persisted on the task record. */
export interface TaskNeedsInput extends HumanInputRequest {
  /** Worker run directory carrying input-request/input-answer IPC files. */
  runDir: string;
  /** Run role that asked (implementation today; review reserved). */
  role?: WorkerRole;
}

/** One repo's slice of a task. Multi-repo tasks have several. */
export interface TaskRepo {
  repoRoot: string;
  worktree: string;
  branch: string;
  /** Base ref this repo's branch forked from (reviews diff against it).
   *  Multi-repo tasks may have independent bases; absent on legacy records. */
  base?: string;
  /** Repo has no commits (unborn HEAD): the task branch starts empty and
   *  `base` names the not-yet-existing default branch. Absent on legacy. */
  unborn?: boolean;
}

export type WorkerRole = "implementation" | "review";

/** Overall verdict of an adversarial challenge (fader challenge). */
export type ChallengeVerdict = "broken" | "weak_tests" | "survived";

/** Techniques a challenge run may include. */
export type ChallengeMode = "all" | "attack" | "mutate";

/**
 * Result of the most recent adversarial challenge for a task. Presented in
 * fader status and fader ui; fader retry --from-challenge reads the full artifacts
 * from the challenge directory named here.
 */
export interface TaskChallenge {
  verdict: ChallengeVerdict;
  /** ISO timestamp when the challenge finished. */
  finishedAt: string;
  /** HEAD commit the challenge ran against (auto-challenges skip an
   *  unchanged HEAD on supervisor re-entry). */
  head?: string;
  /** Human-readable report (absolute path). */
  report: string;
  mutants?: {
    total: number;
    killed: number;
    survived: number;
    timeout: number;
    error: number;
  };
  attack?: {
    /** Failing tests the host re-ran and confirmed fail. */
    verified: number;
    /** Model-reported concerns without a verified failing test. */
    unverified: number;
  };
}

/** Plan-first execution (fader spawn --plan → fader plan → fader approve). */
export interface TaskPlan {
  /** Absolute path of the persisted plan (plans/<task-id>.md). */
  file: string;
  /** Workflow profile the plan was spawned with (re-applied on approve). */
  profile?: string;
  /** Review opt-in recorded at plan time (re-applied on approve). */
  review?: boolean;
  /** ISO timestamp when the plan was approved (fader approve). */
  approvedAt?: string;
}

/** Implementation → review workflow (opt-in via --review). */
export interface TaskWorkflow {
  review: true;
  stage: "implementation" | "review" | "done";
  /** Review execution status — distinct from the review's assessment. */
  reviewStatus: "pending" | "starting" | "running" | "done" | "failed" | "skipped";
  /**
   * Review launch generation. Incremented whenever a new review is claimed
   * (auto, force, restart). A supervisor may only record/flip the outcome of
   * the generation it was driving, so a restarted review cannot be
   * clobbered by a stale supervisor from the previous run.
   */
  reviewGeneration?: number;
}

export interface Task {
  id: string;
  branch: string;
  worktree: string;
  base: string;
  status: TaskStatus;
  createdAt: string;
  /** Canonical Linear issue identifier driving the task (fader spawn --issue). */
  issue?: string;
  /** Last workflow profile used to spawn this task (telemetry/replay). */
  profile?: string;
  /** Resolved custom profile parameters (fader spawn --param; reused by retry). */
  params?: Record<string, string>;
  /** Per-profile network allowlist entries, normalized host or host:port. */
  sandboxAllowedHosts?: string[];
  /** All repos this task touches, in work order (primary first). */
  repos?: TaskRepo[];
  /** Terminal backend this task's sessions run on (absent ⇒ legacy rex). */
  backend?: BackendKind;
  /** Backend session (rex session id / tmux session name). */
  sessionId?: string;
  agentPaneId?: string;
  shellPaneId?: string;
  /**
   * Read-only reference directories injected into every agent launch
   * (system-prompt appendix + read access). Managed via fader start --context
   * and fader edit --add-context/--rm-context; applied on (re)launch.
   */
  contextDirs?: string[];
  /** Implementation → review workflow, present when opted in via --review. */
  workflow?: TaskWorkflow;
  /** Plan-first execution state, present when spawned with --plan. */
  plan?: TaskPlan;
  /**
   * Model-initiated escalation (ask_human): the pending question, persisted
   * here so fader status/watch/ui and fader answer all agree. Present exactly
   * while status === "needs_input"; cleared when the answer is delivered.
   */
  needsInput?: TaskNeedsInput;
  /**
   * Review-fix launches performed for this task (fader retry --from-review).
   * Bounded by execution.recovery.maxReviewFixAttempts so the
   * review → fix → re-review loop cannot spin forever. Absent = 0.
   */
  reviewFixAttempts?: number;
  /**
   * Run an adversarial challenge automatically after implementation
   * completes (fader spawn --adversarial / profile adversarial: true).
   */
  adversarial?: boolean;
  /** Most recent adversarial challenge result (fader challenge). */
  challenge?: TaskChallenge;
  /**
   * Execution-reliability bookkeeping (monitoring/recovery), owned by the
   * detached supervisor. Additive-optional: older records read as absent.
   * `recoveryInProgress` is a short-lived CAS guard against double recovery.
   */
  execution?: {
    /** Fresh-context recoveries performed for this task (all lineages). */
    recoveries?: number;
    /** Model escalations performed. */
    escalations?: number;
    /** Reason of the most recent recovery/intervention. */
    lastRecoveryReason?: string;
    recoveryInProgress?: boolean;
    /** Human attention needed: recovery exhausted or limits hit. */
    interventionRequired?: boolean;
    /** Task-level model override for escalated recoveries (--fallback-model). */
    fallbackModel?: string;
    fallbackThinking?: string;
    /** Monitoring disabled for this task (fader spawn --monitor=off). */
    monitoring?: false;
  };
  /** Task-scoped network grants approved via the gateway dialog. */
  sandboxGrants?: string[];
  /** Detached gateway process pid (task lifetime). */
  gatewayPid?: number;
  /** Worker runs (spawn/start), oldest first. role defaults to implementation. */
  workers?: Array<{
    dir: string;
    startedAt: string;
    role?: WorkerRole;
    /** Backend resources for this run (review runs get their own pane). */
    sessionId?: string;
    agentPaneId?: string;
    piSessionId?: string;
    /** Classified terminal outcome, recorded by reconciliation. */
    outcome?: "completed" | "failed" | "interrupted" | "unknown";
    endedAt?: string;
    /**
     * How this run was launched: "headless" (fader spawn — an unattended
     * worker executing a task) or "interactive" (fader start/restart — a
     * user-driven pi TUI session in the task's session). Execution
     * monitoring/recovery applies to headless runs only: a human-driven
     * session legitimately spends turns without observable progress, and
     * the human owns the kill switch. Absent on legacy entries → treated
     * as headless (pre-flag behavior). Review runs are headless workers
     * and are monitored.
     */
    mode?: "headless" | "interactive";
    /**
     * Raw user prompt for headless spawn runs, before composition
     * (conventions, commit instruction, workspace map, context note are
     * re-generated fresh on each launch). Enables `fader retry`; absent on
     * runs from older versions and on interactive/review runs.
     */
    prompt?: string;
    /** Model + thinking level this run launched with (recovery relaunches
     *  reuse them; absent on runs from older versions). */
    model?: string;
    thinking?: string;
    /** Set when this run is a fresh-context recovery from an earlier run. */
    recoveredFrom?: string;
    /** Set when this run launched with the escalation fallback model. */
    escalated?: boolean;
    /**
     * Set when this run is plan-only (fader spawn --plan): the plan file this
     * run's final response becomes. The supervisor saves the plan and marks
     * the task awaiting_approval when the run completes; recovery relaunches
     * inherit it so a recovered run cannot start implementing.
     */
    planOf?: string;
    /**
     * Set when this run is read-only (fader spawn --read-only / profile
     * readOnly: true): the report file this run's final response becomes.
     * The supervisor saves it when the run completes; recovery relaunches
     * inherit it so a recovered run stays read-only.
     */
    reportOf?: string;
  }>;
}

export function workerRunsOf(task: Task, role: WorkerRole): Array<NonNullable<Task["workers"]>[number]> {
  return (task.workers ?? []).filter((w) => (w.role ?? "implementation") === role);
}

export function latestWorkerRun(task: Task, role: WorkerRole = "implementation") {
  const runs = workerRunsOf(task, role);
  return runs[runs.length - 1];
}

/**
 * Normalize a task to its repo list. Legacy single-repo tasks (no `repos`)
 * are treated as one repo rooted at the repo the command runs against.
 */
export function reposOf(task: Task, fallbackRepoRoot: string): TaskRepo[] {
  if (task.repos && task.repos.length > 0) return task.repos;
  return [{ repoRoot: fallbackRepoRoot, worktree: task.worktree, branch: task.branch }];
}

/**
 * Thrown when task state cannot be read or written. The message is
 * self-contained: it names the file and how to recover. The original file
 * is never modified by a failed read.
 */
export class StateFileError extends Error {
  readonly filePath: string;
  constructor(message: string, filePath: string) {
    super(message);
    this.name = "StateFileError";
    this.filePath = filePath;
  }
}

/** State root; FADER_STATE_ROOT exists for tests. */
export function stateRoot(): string {
  return process.env.FADER_STATE_ROOT ?? join(homedir(), ".fader");
}

/**
 * Stable per-project key so state is global but scoped per repo:
 * <state-root>/projects/<basename>-<hash8>/tasks.json
 */
export function projectKey(repoRoot: string): string {
  const hash = createHash("sha256").update(repoRoot).digest("hex").slice(0, 8);
  const name = repoRoot.split("/").filter(Boolean).pop() ?? "repo";
  return `${name}-${hash}`;
}

/** A project's state dir (~/.fader/projects/<key>) — approvals live here too. */
export function projectDir(repoRoot: string): string {
  return join(stateRoot(), "projects", projectKey(repoRoot));
}

/** Saved plans for a project (~/.fader/projects/<key>/plans). */
export function plansDir(repoRoot: string): string {
  return join(projectDir(repoRoot), "plans");
}

/** Path of the plan file for one task. */
export function planPath(repoRoot: string, taskId: string): string {
  return join(plansDir(repoRoot), `${taskId}.md`);
}

/** Saved read-only worker reports for a project. */
export function reportsDir(repoRoot: string): string {
  return join(projectDir(repoRoot), "reports");
}

/** Path of the saved report for one task. */
export function reportPath(repoRoot: string, taskId: string): string {
  return join(reportsDir(repoRoot), `${taskId}.md`);
}

/** Adversarial challenge artifacts for a project. */
export function challengesDir(repoRoot: string): string {
  return join(projectDir(repoRoot), "challenges");
}

/** Artifact directory for one task's challenges (~/.fader/projects/<key>/challenges/<task-id>). */
export function challengeDir(repoRoot: string, taskId: string): string {
  return join(challengesDir(repoRoot), taskId);
}

/** Path of the human-readable challenge report. */
export function challengeReportPath(repoRoot: string, taskId: string): string {
  return join(challengeDir(repoRoot, taskId), "report.md");
}

function stateDir(repoRoot: string): string {
  return projectDir(repoRoot);
}

function stateFile(repoRoot: string): string {
  return join(stateDir(repoRoot), "tasks.json");
}

// --- schema -----------------------------------------------------------------

const SCHEMA_VERSION = 5;

interface TaskFile {
  version: typeof SCHEMA_VERSION;
  repoRoot: string;
  tasks: Task[];
}

/**
 * Migrate a parsed state file to the current schema.
 * v1 → v2: strip the dead task-level `piSessionId` (moved to worker runs).
 * v2 → v3: no transform ("starting" status, per-run outcomes — all optional).
 * v3 → v4: no transform (worker role + workflow fields — all optional; older
 * runs read as "implementation").
 * v4 → v5: rename rex-flavored session fields to backend-neutral ones and
 * pin the backend to "rex" (v4 records could only ever have rex sessions).
 * Anything newer than the known schema is an error, never a guess.
 */
function migrate(raw: Record<string, unknown>, filePath: string): { file: TaskFile; fromVersion: number } {
  const version = raw["version"];
  if (typeof version !== "number") {
    throw new StateFileError(
      `unrecognized task state file (missing version field): ${filePath}\n` +
        `     Fix it manually or move it aside to start fresh:\n` +
        `       mv ${filePath} ${filePath}.corrupt-$(date +%s)\n` +
        `     The file has NOT been modified.`,
      filePath,
    );
  }
  if (version > SCHEMA_VERSION) {
    throw new StateFileError(
      `task state file uses unsupported schema version ${version} (this build supports up to ${SCHEMA_VERSION}): ${filePath}\n` +
        `     Update fader, or move the file aside:\n` +
        `       mv ${filePath} ${filePath}.unsupported-$(date +%s)`,
      filePath,
    );
  }
  if (version < 1 || version > SCHEMA_VERSION || !Array.isArray(raw["tasks"])) {
    throw new StateFileError(
      `corrupt task state file (version ${version}, malformed structure): ${filePath}\n` +
        `     Fix it manually or move it aside to start fresh:\n` +
        `       mv ${filePath} ${filePath}.corrupt-$(date +%s)\n` +
        `     The file has NOT been modified.`,
      filePath,
    );
  }

  const tasks = raw["tasks"] as Array<Record<string, unknown>>;
  let clean = tasks as unknown as Task[];
  if (version === 1) {
    // v1 → v2: drop the dead task-level piSessionId.
    clean = tasks.map((t) => {
      if (typeof t !== "object" || t === null) return t as unknown as Task;
      const { piSessionId: _dead, ...rest } = t;
      return rest as unknown as Task;
    });
  }
  // v2 → v3, v3 → v4: no transform needed (new fields are optional).
  if (version <= 4) {
    // v4 → v5: backend-neutral session field names.
    clean = clean.map((t) => migrateV4Task(t) as unknown as Task);
  }
  const repoRoot = typeof raw["repoRoot"] === "string" ? raw["repoRoot"] : "";
  return { file: { version: SCHEMA_VERSION, repoRoot, tasks: clean }, fromVersion: version };
}

/**
 * v4 → v5: rename rex-flavored session fields to backend-neutral ones and
 * pin backend "rex" on any task that carries session state. Worker runs
 * get the same rename (review runs carry their own session).
 */
function migrateV4Task(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const t = raw as Record<string, unknown> & {
    rexSessionId?: string;
    agentBlockId?: string;
    shellBlockId?: string;
    sessionId?: string;
    agentPaneId?: string;
    shellPaneId?: string;
    backend?: string;
  };
  const { rexSessionId, agentBlockId, shellBlockId, ...rest } = t;
  const hasLegacy =
    rexSessionId !== undefined || agentBlockId !== undefined || shellBlockId !== undefined;
  const workers = Array.isArray(rest.workers)
    ? rest.workers.map((w) => {
        const r = w as Record<string, unknown> & {
          rexSessionId?: string;
          agentBlockId?: string;
          sessionId?: string;
          agentPaneId?: string;
        };
        const { rexSessionId: rs, agentBlockId: ap, ...wrest } = r;
        return {
          ...wrest,
          sessionId: wrest.sessionId ?? rs,
          agentPaneId: wrest.agentPaneId ?? ap,
        };
      })
    : undefined;
  return {
    ...rest,
    backend: rest.backend ?? (hasLegacy ? "rex" : undefined),
    sessionId: rest.sessionId ?? rexSessionId,
    agentPaneId: rest.agentPaneId ?? agentBlockId,
    shellPaneId: rest.shellPaneId ?? shellBlockId,
    ...(workers !== undefined ? { workers } : {}),
  };
}

// --- locking ----------------------------------------------------------------

const LOCK_STALE_MS = 30_000;
function lockTimeoutMs(): number {
  // Overridable for tests; default 5s bounded wait.
  const v = Number.parseInt(process.env["FADER_LOCK_TIMEOUT_MS"] ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : 5_000;
}

const heldLocks = new Map<string, number>(); // path -> reentrancy depth

function lockPath(repoRoot: string): string {
  return `${stateFile(repoRoot)}.lock`;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // alive but not ours
  }
}

/** Break a stale lock (dead holder or too old). Same-PID locks are stale too. */
function breakStaleLock(path: string): boolean {
  let pid: number | undefined;
  let ageMs = Infinity;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
    if (typeof raw.pid === "number") pid = raw.pid;
    ageMs = Date.now() - statSync(path).mtimeMs;
  } catch {
    ageMs = Infinity; // unreadable lock: judge by age alone
  }
  const stale =
    (pid !== undefined && (pid === process.pid || !isPidAlive(pid))) ||
    ageMs > LOCK_STALE_MS;
  if (stale) {
    try {
      unlinkSync(path);
    } catch {
      // someone else broke it first; fine
    }
  }
  return stale;
}

function acquireLock(repoRoot: string): string {
  const path = lockPath(repoRoot);

  // Reentrant fast path: this process already holds it.
  const depth = heldLocks.get(path) ?? 0;
  if (depth > 0) {
    heldLocks.set(path, depth + 1);
    return path;
  }

  const deadline = Date.now() + lockTimeoutMs();
  for (;;) {
    try {
      const fd = openSync(path, "wx"); // O_EXCL create: atomic on POSIX
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      heldLocks.set(path, 1);
      return path;
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT") {
        mkdirSync(stateDir(repoRoot), { recursive: true });
        continue;
      }
      if (e.code !== "EEXIST") {
        throw new StateFileError(`cannot create state lock ${path}: ${e.message}`, path);
      }
      if (breakStaleLock(path)) continue; // lock removed; retry immediately
      if (Date.now() > deadline) {
        throw new StateFileError(
          `timed out waiting for state lock ${path} (held by another fader process)\n` +
            `     If no other fader command is running, remove it:\n` +
            `       rm ${path}`,
          path,
        );
      }
      // bounded wait: block 50ms without burning CPU (dependency-free sleep)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

function releaseLock(repoRoot: string): void {
  const path = lockPath(repoRoot);
  const depth = (heldLocks.get(path) ?? 1) - 1;
  if (depth <= 0) {
    heldLocks.delete(path);
    try {
      unlinkSync(path);
    } catch {
      // already gone
    }
  } else {
    heldLocks.set(path, depth);
  }
}

// --- read / write -----------------------------------------------------------

function readTasks(repoRoot: string): TaskFile {
  const path = stateFile(repoRoot);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") {
      return { version: SCHEMA_VERSION, repoRoot, tasks: [] };
    }
    throw new StateFileError(
      `cannot read task state file ${path}: ${e.message}\n` +
        `     Check permissions, or move it aside:\n` +
        `       mv ${path} ${path}.corrupt-$(date +%s)\n` +
        `     The file has NOT been modified.`,
      path,
    );
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch (err) {
    throw new StateFileError(
      `corrupt task state file: ${path} (${err instanceof Error ? err.message : String(err)})\n` +
        `     Fix it manually or move it aside to start fresh:\n` +
        `       mv ${path} ${path}.corrupt-$(date +%s)\n` +
        `     The file has NOT been modified.`,
      path,
    );
  }

  const { file, fromVersion } = migrate(parsed, path);

  // Eager migration: timestamped backup of the original, then write the
  // migrated file. Read-only failures never block the read itself.
  if (fromVersion !== SCHEMA_VERSION) {
    try {
      const backup = `${path}.v${fromVersion}-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
      writeFileSync(backup, text);
      const lock = acquireLock(repoRoot);
      try {
        persist(file, repoRoot);
      } finally {
        releaseLock(repoRoot);
      }
    } catch {
      // keep going with the in-memory migration; next write will persist it
    }
  }
  return file;
}

function persist(file: TaskFile, repoRoot: string): void {
  const dir = stateDir(repoRoot);
  mkdirSync(dir, { recursive: true });
  const tmp = `${stateFile(repoRoot)}.${process.pid}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "w");
    writeFileSync(fd, JSON.stringify(file, null, 2) + "\n");
    fsyncSync(fd); // survive power loss without a torn file
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new StateFileError(
      `failed to write task state ${stateFile(repoRoot)}: ${msg}\n` +
        `     The previous state file is untouched.`,
      stateFile(repoRoot),
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  try {
    renameSync(tmp, stateFile(repoRoot));
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // best effort
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new StateFileError(
      `failed to replace task state ${stateFile(repoRoot)}: ${msg}\n` +
        `     The previous state file is untouched.`,
      stateFile(repoRoot),
    );
  }
}

// --- public API -------------------------------------------------------------

/** All tasks for a repo. Throws StateFileError on corrupt/unreadable state. */
export function loadTasks(repoRoot: string): Task[] {
  return readTasks(repoRoot).tasks;
}

/**
 * Read a project's state strictly: throws StateFileError on corrupt or
 * unsupported state (ENOENT passes through for skip-by-caller). Used by
 * diagnosis; soft loading stays available for cross-repo scans.
 */
export function loadProjectStrict(dir: string): { repoRoot: string; tasks: Task[] } {
  const filePath = join(dir, "tasks.json");
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") throw err;
    throw new StateFileError(`cannot read task state file ${filePath}: ${e.message}`, filePath);
  }
  try {
    const { file } = migrate(JSON.parse(text) as Record<string, unknown>, filePath);
    return { repoRoot: file.repoRoot, tasks: file.tasks };
  } catch (err) {
    if (err instanceof StateFileError) throw err;
    throw new StateFileError(
      `corrupt task state file: ${filePath} (${err instanceof Error ? err.message : String(err)})\n` +
        `     Fix it manually or move it aside to start fresh:\n` +
        `       mv ${filePath} ${filePath}.corrupt-$(date +%s)\n` +
        `     The file has NOT been modified.`,
      filePath,
    );
  }
}

/**
 * Read tasks from an explicit state directory (cross-repo lookup). Soft:
 * callers scanning many projects treat unreadable dirs as no tasks.
 */
export function loadTasksFromDir(dir: string): Task[] {
  try {
    const text = readFileSync(join(dir, "tasks.json"), "utf8");
    const { file } = migrate(JSON.parse(text) as Record<string, unknown>, join(dir, "tasks.json"));
    return file.tasks;
  } catch {
    return [];
  }
}

export function findTask(repoRoot: string, id: string): Task | undefined {
  return loadTasks(repoRoot).find((t) => t.id === id);
}

/** Search every project's state file — used when a task lives in another repo. */
export function findTaskAnywhere(id: string): Task | undefined {
  const projectsDir = join(stateRoot(), "projects");
  let entries: string[] = [];
  try {
    entries = readdirSync(projectsDir);
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    const found = loadTasksFromDir(join(projectsDir, entry)).find((t) => t.id === id);
    if (found) return found;
  }
  return undefined;
}

/** A task found anywhere, together with the project it belongs to. */
export interface GlobalTaskMatch {
  /** Project state dir (~/.fader/projects/<key>). */
  projectDir: string;
  /** Repo root recorded in the project's state file. */
  repoRoot: string;
  task: Task;
}

/**
 * Find every project containing a task with this id. Soft scan: missing or
 * corrupt state dirs are skipped (same semantics as loadTasksFromDir).
 * Unlike findTaskAnywhere (first match wins — gateway use), this returns
 * all matches so commands can disambiguate instead of guessing by
 * directory order.
 */
export function findTasksEverywhere(id: string): GlobalTaskMatch[] {
  const projectsDir = join(stateRoot(), "projects");
  let entries: string[] = [];
  try {
    entries = readdirSync(projectsDir);
  } catch {
    return [];
  }
  const out: GlobalTaskMatch[] = [];
  for (const entry of entries) {
    try {
      const { repoRoot, tasks } = loadProjectStrict(join(projectsDir, entry));
      const task = tasks.find((t) => t.id === id);
      if (task) out.push({ projectDir: join(projectsDir, entry), repoRoot, task });
    } catch {
      // soft scan — skip unreadable/missing/corrupt state dirs
    }
  }
  return out;
}

export type TaskResolution =
  | { kind: "found"; repoRoot: string; task: Task }
  | { kind: "ambiguous"; matches: GlobalTaskMatch[] }
  | { kind: "missing" };

/**
 * Resolve a task id: the cwd repo first (preserves the existing semantics —
 * being inside a repo scopes the lookup), then a global scan across every
 * project so slug commands work from anywhere. Ambiguity is surfaced to the
 * caller, never silently resolved by directory order.
 */
export function resolveTask(id: string, cwdRepoRoot: string | null): TaskResolution {
  if (cwdRepoRoot) {
    const local = findTask(cwdRepoRoot, id);
    if (local) return { kind: "found", repoRoot: cwdRepoRoot, task: local };
  }
  const matches = findTasksEverywhere(id);
  if (matches.length === 1) {
    return { kind: "found", repoRoot: matches[0]!.repoRoot, task: matches[0]!.task };
  }
  if (matches.length > 1) return { kind: "ambiguous", matches };
  return { kind: "missing" };
}

/**
 * Standard user-facing error for a non-found resolution: ambiguity lists
 * every matching repo with a --repo hint. Returns null for "found" so
 * callers can do `if (resolution.kind !== "found") fail(resolutionError(..)!)`
 * and keep the narrowing.
 */
export function resolutionError(id: string, resolution: TaskResolution): string | null {
  if (resolution.kind === "ambiguous") {
    return (
      `task "${id}" exists in multiple projects — pass --repo to disambiguate:\n` +
      resolution.matches.map((m) => `  ${m.repoRoot}`).join("\n")
    );
  }
  if (resolution.kind === "missing") return `no task "${id}" (fader list to see tasks)`;
  return null;
}

/**
 * Replace-or-append by id. The read-modify-write happens under the state
 * lock against a fresh read, so concurrent writers to different tasks never
 * lose each other's updates. The task object passed in is authoritative for
 * its id.
 */
export function upsertTask(repoRoot: string, task: Task): void {
  const lock = acquireLock(repoRoot);
  try {
    const file = readTasks(repoRoot);
    const idx = file.tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) file.tasks[idx] = task;
    else file.tasks.push(task);
    persist(file, repoRoot);
  } finally {
    releaseLock(repoRoot);
  }
}

export function removeTask(repoRoot: string, id: string): void {
  const lock = acquireLock(repoRoot);
  try {
    const file = readTasks(repoRoot);
    file.tasks = file.tasks.filter((t) => t.id !== id);
    persist(file, repoRoot);
  } finally {
    releaseLock(repoRoot);
  }
}

/**
 * Atomic compare-and-swap on a task: under the state lock, re-read the
 * task fresh, apply mut only when pred(fresh) holds, persist. Returns the
 * mutated task, or null when the predicate failed (another writer won the
 * race). This keeps workflow transitions idempotent.
 */
export function mutateTaskIf(
  repoRoot: string,
  taskId: string,
  pred: (fresh: Task) => boolean,
  mut: (fresh: Task) => void,
): Task | null {
  const lock = acquireLock(repoRoot);
  try {
    const file = readTasks(repoRoot);
    const idx = file.tasks.findIndex((t) => t.id === taskId);
    if (idx < 0) return null;
    const fresh = file.tasks[idx]!;
    if (!pred(fresh)) return null;
    mut(fresh);
    file.tasks[idx] = fresh;
    persist(file, repoRoot);
    return fresh;
  } finally {
    releaseLock(repoRoot);
  }
}
