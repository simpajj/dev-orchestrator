import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { loadConfig, resolveCloneDirs, resolveExecution } from "../config.ts";
import { gitOut, mergeBase, revParse } from "../git.ts";
import { redactJsonValue, redactSecrets } from "../redact.ts";
import { prepareSandbox } from "../sandbox/launch.ts";
import { safeReadFile, trustedRunDir, writeFileAtomic } from "../trusted.ts";
import {
  challengeDir,
  challengeReportPath,
  type ChallengeMode,
  type ChallengeVerdict,
  type Task,
  type TaskRepo,
} from "../state.ts";
import { findTasksEverywhere, latestWorkerRun, mutateTaskIf, reposOf } from "../state.ts";
import { capMutants, generateMutants, type Mutant } from "./diff.ts";
import {
  detectTestCommand,
  resolveVerdict,
  runCommand,
  runMutationPhase,
  summarizeMutants,
  type MutantResult,
  type TestCommand,
} from "./mutate.ts";
import {
  attackRunDir,
  buildAttackPrompt,
  parseAttackReport,
  readAttackReport,
  runAttackAgent,
  type AttackReport,
  type AttackRunner,
  type AttackRunResult,
  type AttackVerifyResult,
} from "./attack.ts";
import {
  renderChallengeReport,
  stripTerminalControls,
  survivingMutants,
  survivingMutantsJson,
  type ChallengeArtifacts,
} from "./report.ts";
import {
  cleanupEphemeralWorktrees,
  cloneChallengeDirs,
  createEphemeralWorktrees,
  type EphemeralWorktree,
} from "./worktree.ts";

const exec = promisify(execFile);

export interface ChallengeRunOptions {
  task: Task;
  /** Owning project repo root (needed for legacy tasks without repos[]). */
  repoRoot?: string;
  mode: ChallengeMode;
  focus?: string;
  model?: string;
  thinking?: string;
  /** Explicit verification command override (config or CLI). */
  testCommand?: string | string[];
  onProgress?: (line: string) => void;
  /** Test seam for the adversarial pass. */
  attackRunner?: AttackRunner;
}

export interface ChallengeRunResult {
  artifacts: ChallengeArtifacts;
  verdict: ChallengeVerdict;
  summary: ReturnType<typeof summarizeMutants>;
  head?: string;
}

interface RepoPlan {
  taskRepo: TaskRepo;
  name: string;
  base: string;
  head: string;
  mergeBase: string;
  diff: string;
  ephemeral?: EphemeralWorktree;
  testCommand: TestCommand | null;
}

function repoName(repo: TaskRepo): string {
  return basename(repo.repoRoot) || repo.repoRoot.split("/").filter(Boolean).pop() || "repo";
}

function logLine(opts: ChallengeRunOptions, line: string): void {
  opts.onProgress?.(line);
}

/**
 * Remove scratch dirs left by older challenge versions. Those dirs held the
 * worker-writable report, events and a seeded pi-agent/auth.json credential
 * copy; current runs keep only the five host-owned artifacts.
 */
function pruneLegacyScratch(artifactRoot: string): void {
  let entries: string[] = [];
  try {
    entries = readdirSync(artifactRoot);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (
      entry === "verification" ||
      entry === ".trusted" ||
      entry.startsWith(".sandbox-") ||
      /^attack-\d{4}-/.test(entry)
    ) {
      try {
        rmSync(join(artifactRoot, entry), { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
}

/** Host-owned artifact write: atomic, no-follow, 0600, redacted. */
function writeJson(path: string, value: unknown): void {
  writeFileAtomic(path, `${JSON.stringify(redactJsonValue(value), null, 2)}\n`, { mode: 0o600 });
}

/**
 * Run a challenge phase inside a transient Seatbelt sandbox. The run dir is
 * host-owned, removed afterwards, and never used after the phase returns —
 * sandbox preparation seeds a credential copy there, so retention matters.
 */
async function withTransientSandbox<T>(input: {
  taskId: string;
  worktrees: string[];
  artifactRoot: string;
  fn: (prefix: string[]) => Promise<T>;
}): Promise<T> {
  const runDir = mkdtempSync(join(input.artifactRoot, ".sandbox-"));
  try {
    const sandbox = await prepareSandbox({
      taskId: input.taskId,
      worktrees: input.worktrees,
      runDir,
      ephemeral: true,
    });
    // No Pi runs in these phases; remove the seeded OpenRouter credential so
    // an untrusted repo test script cannot read it from its writable run dir.
    try {
      rmSync(join(runDir, "pi-agent"), { recursive: true, force: true });
    } catch {
      // best effort
    }
    try {
      return await input.fn(sandbox.prefix);
    } finally {
      sandbox.prepared?.cleanup();
      if (sandbox.gatewayPid !== undefined) {
        try {
          process.kill(sandbox.gatewayPid, "SIGTERM");
        } catch {
          // already gone
        }
      }
    }
  } finally {
    // Includes the pi-agent/auth.json copy seeded by prepareSandbox.
    try {
      rmSync(runDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
    try {
      rmSync(trustedRunDir(runDir), { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

function findRepoFor(plans: readonly RepoPlan[], entry: { repo?: string }): RepoPlan {
  if (plans.length === 1) return plans[0]!;
  if (entry.repo) {
    const needle = entry.repo.trim();
    const match = plans.find(
      (p) => p.name === needle || p.taskRepo.repoRoot === needle || p.taskRepo.repoRoot.endsWith(`/${needle}`),
    );
    if (match) return match;
  }
  return plans[0]!;
}

async function makeReproductionPatch(worktrees: readonly EphemeralWorktree[]): Promise<string> {
  const parts: string[] = [];
  for (const wt of worktrees) {
    try {
      // -N records intent-to-add so untracked test files appear in the diff.
      await exec("git", ["add", "-A", "-N"], { cwd: wt.path, maxBuffer: 64 * 1024 * 1024 });
      const { stdout } = await exec("git", ["diff", "--no-color"], {
        cwd: wt.path,
        maxBuffer: 64 * 1024 * 1024,
      });
      if (stdout.trim()) parts.push(stdout.trimEnd());
    } catch {
      // A failed patch capture is non-fatal — the tests remain in the
      // disposable worktree until cleanup.
    }
  }
  return parts.length > 0 ? `${parts.join("\n")}\n` : "";
}

async function verifyAttackReport(input: {
  plans: readonly RepoPlan[];
  report: AttackReport;
  timeoutMs: number;
  /** Seatbelt argv prefix. Verification never runs unsandboxed: a model-
   *  supplied command must not become a host escape. */
  sandboxPrefix?: string[];
  onProgress?: (line: string) => void;
}): Promise<{ verifiedBreaks: AttackVerifyResult[]; attack: AttackReport }> {
  const verifiedBreaks: AttackVerifyResult[] = [];
  const run = async (entry: {
    title: string;
    command?: string;
    repo?: string;
    file?: string;
    testFile?: string;
    why?: string;
    risk?: string;
  }): Promise<AttackVerifyResult | null> => {
    if (!entry.command) {
      return {
        title: entry.title,
        ...(entry.file ? { file: entry.file } : {}),
        ...(entry.testFile ? { testFile: entry.testFile } : {}),
        ...(entry.repo ? { repo: entry.repo } : {}),
        ...(entry.why ? { why: entry.why } : {}),
        ...(entry.risk ? { risk: entry.risk } : {}),
        verified: false,
        reason: "no verification command supplied — kept as an unverified concern",
      };
    }
    if (!input.sandboxPrefix || input.sandboxPrefix.length === 0) {
      return {
        title: entry.title,
        ...(entry.file ? { file: entry.file } : {}),
        ...(entry.testFile ? { testFile: entry.testFile } : {}),
        ...(entry.command ? { command: entry.command } : {}),
        ...(entry.repo ? { repo: entry.repo } : {}),
        ...(entry.why ? { why: entry.why } : {}),
        ...(entry.risk ? { risk: entry.risk } : {}),
        verified: false,
        reason: "verification sandbox unavailable — refusing to re-run an agent-supplied command unsandboxed",
      };
    }
    const repo = findRepoFor(input.plans, entry);
    const [file, ...prefixArgs] = input.sandboxPrefix;
    const command: TestCommand = {
      file: file!,
      args: [...prefixArgs, "bash", "-lc", entry.command],
      label: entry.command,
    };
    input.onProgress?.(`challenge: verifying reported break "${entry.title}"`);
    const result = await runCommand(command, repo.ephemeral?.path ?? repo.taskRepo.worktree, input.timeoutMs);
    const verified = !result.timedOut && !result.error && result.exitCode !== 0;
    return {
      title: entry.title,
      ...(entry.file ? { file: entry.file } : {}),
      ...(entry.testFile ? { testFile: entry.testFile } : {}),
      ...(entry.command ? { command: entry.command } : {}),
      ...(entry.repo ? { repo: entry.repo } : {}),
      ...(entry.why ? { why: entry.why } : {}),
      ...(entry.risk ? { risk: entry.risk } : {}),
      verified,
      reason: result.timedOut
        ? "verification command timed out"
        : result.error
          ? `verification command failed to start: ${result.error}`
          : verified
            ? `re-ran command: exit ${result.exitCode} (failing, as reported)`
            : "re-ran command: exit 0 (passes — not a verified break)",
    };
  };

  for (const entry of input.report.verifiedBreaks) {
    const result = await run(entry);
    if (result) verifiedBreaks.push(result);
  }
  for (const matrix of input.report.matrix) {
    const result = await run({
      title: matrix.title,
      ...(matrix.command ? { command: matrix.command } : {}),
      ...(matrix.repo ? { repo: matrix.repo } : {}),
      ...(matrix.testFile ? { testFile: matrix.testFile } : {}),
      ...(matrix.counterexample ? { why: `counterexample: ${matrix.counterexample}` } : {}),
      risk: "matrix",
    });
    if (result) verifiedBreaks.push(result);
  }
  return { verifiedBreaks, attack: input.report };
}

/**
 * Run one complete challenge: deterministic diff-scoped mutation testing,
 * then the agentic attack/matrix pass, in disposable detached worktrees.
 * Writes report.md, mutants.json, surviving-mutants.json,
 * attack-report.json and reproduction.patch under
 * ~/.fader/projects/<repo-key>/challenges/<task-id>/.
 */
export async function runChallenge(opts: ChallengeRunOptions): Promise<ChallengeRunResult> {
  const config = loadConfig();
  const execCfg = resolveExecution(config.execution);
  const startedAt = new Date().toISOString();
  const task = opts.task;
  const primaryRoot = opts.repoRoot ?? task.repos?.[0]?.repoRoot ?? task.worktree;
  const repos = reposOf(task, primaryRoot);
  if (repos.length === 0) throw new Error(`task "${task.id}" has no repositories`);
  for (const repo of repos) {
    if (!existsSync(repo.worktree)) {
      throw new Error(`worktree missing for ${repo.repoRoot}: ${repo.worktree} (fader clean ${task.id} first)`);
    }
  }

  logLine(opts, `challenge: ${task.id} (mode ${opts.mode})`);
  const plans: RepoPlan[] = [];
  for (const repo of repos) {
    const base = repo.base ?? task.base;
    const head = await revParse(repo.worktree, "HEAD");
    if (!head) throw new Error(`cannot resolve HEAD in ${repo.worktree}`);
    const mb = await mergeBase(repo.worktree, base, "HEAD").catch(() => base);
    const diff = await gitOut(repo.worktree, ["diff", "--no-color", "--unified=0", mb, "HEAD"]).catch(
      () => "",
    );
    plans.push({
      taskRepo: repo,
      name: repoName(repo),
      base,
      head,
      mergeBase: mb,
      diff,
      testCommand: detectTestCommand(repo.worktree, opts.testCommand ?? execCfg.challenge.testCommand),
    });
  }
  const primary = plans[0]!;
  const head = primary.head;

  const artifactRoot = challengeDir(primary.taskRepo.repoRoot || primaryRoot, task.id);
  mkdirSync(artifactRoot, { recursive: true, mode: 0o700 });
  try {
    chmodSync(artifactRoot, 0o700);
  } catch {
    // best effort; the directory is still inside ~/.fader
  }
  pruneLegacyScratch(artifactRoot);
  const reportPath = challengeReportPath(primary.taskRepo.repoRoot || primaryRoot, task.id);
  const mutantsPath = join(artifactRoot, "mutants.json");
  const survivingPath = join(artifactRoot, "surviving-mutants.json");
  const attackReportPath = join(artifactRoot, "attack-report.json");
  const patchPath = join(artifactRoot, "reproduction.patch");

  // Previous run artifacts must not be mistaken for this run's output.
  for (const stale of [patchPath, attackReportPath]) {
    try {
      if (existsSync(stale)) unlinkSync(stale);
    } catch {
      // best effort
    }
  }

  // Everything below runs against disposable detached checkouts.
  const worktrees = await createEphemeralWorktrees(repos, "challenge");
  let mutants: MutantResult[] = [];
  let mutationError: string | undefined;
  let attack: AttackReport | undefined;
  let attackRan = false;
  let verifiedBreaks: AttackVerifyResult[] = [];
  let attackError: string | undefined;
  let reproductionPatch = "";
  let patchPathWritten: string | undefined;

  try {
    for (const plan of plans) {
      plan.ephemeral = worktrees.find((w) => w.repoRoot === plan.taskRepo.repoRoot);
    }
    const cloneDirs = [...resolveCloneDirs(config), "node_modules"];
    for (const plan of plans) {
      if (!plan.ephemeral) continue;
      await cloneChallengeDirs(
        plan.taskRepo.worktree,
        plan.taskRepo.repoRoot,
        plan.ephemeral.path,
        cloneDirs,
      );
    }

    // Phase 1: deterministic, diff-scoped mutation testing. The repo's test
    // script can be changed by the implementation, so it runs under Seatbelt
    // just like the adversarial worker — never as an unsandboxed host command.
    if (opts.mode === "all" || opts.mode === "mutate") {
      const generated: Mutant[] = [];
      for (const plan of plans) {
        for (const mutant of generateMutants({ diff: plan.diff, maxMutants: Number.MAX_SAFE_INTEGER })) {
          generated.push({ ...mutant, repo: plan.name });
        }
      }
      const budget = execCfg.challenge.maxMutants;
      const capped = capMutants(generated, budget);
      logLine(
        opts,
        `challenge: mutation phase — ${capped.length} mutant(s) from ${generated.length} candidate(s)`,
      );
      const runPhase = async (sandboxPrefix?: string[]): Promise<void> => {
        for (const plan of plans) {
          const own = capped.filter((m) => (m.repo ?? primary.name) === plan.name);
          if (own.length === 0 || !plan.ephemeral) continue;
          const result = await runMutationPhase({
            worktree: plan.ephemeral.path,
            mutants: own,
            testCommand: plan.testCommand,
            timeoutMs: execCfg.challenge.mutantTimeoutSeconds * 1_000,
            ...(sandboxPrefix ? { sandboxPrefix } : {}),
          });
          mutants.push(...result.results);
          if (result.error && !mutationError) mutationError = `${plan.name}: ${result.error}`;
        }
      };
      if (capped.length === 0) {
        // nothing to execute
      } else {
        try {
          await withTransientSandbox({
            taskId: `${task.id}-challenge-mutate`,
            worktrees: worktrees.map((w) => w.path),
            artifactRoot,
            fn: (prefix) => runPhase(prefix),
          });
        } catch (err) {
          mutationError = `sandboxed mutation phase unavailable: ${
            err instanceof Error ? err.message : String(err)
          }`;
          const recorded = new Set(
            mutants.map((m) => `${m.repo ?? ""}\0${m.file}\0${m.line}\0${m.description}`),
          );
          for (const mutant of capped) {
            const key = `${mutant.repo ?? ""}\0${mutant.file}\0${mutant.line}\0${mutant.description}`;
            if (recorded.has(key)) continue;
            mutants.push({ ...mutant, status: "error", reason: mutationError });
          }
        }
      }
    }

    // Phase 2: agentic attack + matrix/property probing.
    if (opts.mode === "all" || opts.mode === "attack") {
      attackRan = true;
      const surviving = survivingMutants(mutants);
      const combinedDiff = plans
        .map((p) => (plans.length > 1 ? `### repo: ${p.name}\n${p.diff}` : p.diff))
        .join("\n");
      const runDir = attackRunDir(artifactRoot);
      const agentReportPath = join(runDir, "attack-report.json");
      const prompt = buildAttackPrompt({
        taskId: task.id,
        ...(opts.focus ? { focus: opts.focus } : {}),
        diff: combinedDiff,
        survivingMutants: surviving,
        repos: plans.map((p) => ({
          name: p.name,
          worktree: p.ephemeral?.path ?? p.taskRepo.worktree,
          base: p.mergeBase,
        })),
        reportPath: agentReportPath,
        ...(primary.testCommand ? { detectedCommand: primary.testCommand.label } : {}),
      });
      const model = opts.model ?? config.defaultModel;
      const thinking = opts.thinking ?? config.defaultThinking;
      logLine(opts, `challenge: attack phase — adversarial worker (model ${model})`);
      const runner = opts.attackRunner ?? runAttackAgent;
      let result!: AttackRunResult;
      let fileReport: AttackReport | null = null;
      try {
        result = await runner({
          taskId: task.id,
          primaryRepoRoot: primary.taskRepo.repoRoot,
          worktrees: worktrees.map((w) => w.path),
          cwd: primary.ephemeral?.path ?? primary.taskRepo.worktree,
          prompt,
          model,
          thinking,
          timeoutMs: execCfg.challenge.attackTimeoutSeconds * 1_000,
          runDir,
        });
        // Read before cleanup, through the no-follow helper. The worker can
        // create this path but never make the host follow a symlink.
        fileReport = readAttackReport(agentReportPath);
      } finally {
        // Remove the worker-writable run dir AND its trusted events tree.
        // This also removes the pi-agent/auth.json credential copy seeded
        // by prepareSandbox.
        try {
          rmSync(runDir, { recursive: true, force: true });
        } catch {
          // best effort
        }
        try {
          rmSync(trustedRunDir(runDir), { recursive: true, force: true });
        } catch {
          // best effort
        }
        try {
          // Only remove the parent when empty; a concurrent challenge may
          // still be writing its own trusted events there.
          rmSync(join(artifactRoot, ".trusted"), { force: true });
        } catch {
          // still in use or already gone
        }
      }
      if (!result.ok) attackError = result.error ?? "adversarial worker failed";
      // Never write back into the worker-writable run dir: parse the final
      // text in memory and write only the host-owned normalized artifact.
      const workerReport: AttackReport = fileReport ?? parseAttackReport(result.text);
      attack = workerReport;

      // Re-run reported commands INSIDE a Seatbelt sandbox. The adversarial
      // worker could name any command; the host must never execute it raw.
      let verified: Awaited<ReturnType<typeof verifyAttackReport>> | undefined;
      try {
        await withTransientSandbox({
          taskId: `${task.id}-challenge-verify`,
          worktrees: worktrees.map((w) => w.path),
          artifactRoot,
          fn: async (prefix) => {
            verified = await verifyAttackReport({
              plans,
              report: workerReport,
              timeoutMs: execCfg.challenge.mutantTimeoutSeconds * 1_000,
              sandboxPrefix: prefix,
              ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
            });
          },
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        attackError = attackError ?? `verification sandbox unavailable: ${reason}`;
        logLine(opts, `challenge: verification sandbox unavailable — reported breaks stay unverified`);
        verified = await verifyAttackReport({
          plans,
          report: workerReport,
          timeoutMs: execCfg.challenge.mutantTimeoutSeconds * 1_000,
          ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
        });
      }
      const finalAttack = verified?.attack ?? workerReport;
      if (verified) verifiedBreaks = verified.verifiedBreaks;
      attack = finalAttack;
      // Stable artifact = the HOST-VERIFIED report. Raw worker claims stay
      // in memory; a downgraded break must never look verified to
      // fader retry --from-challenge.
      const hostReport: AttackReport = {
        verifiedBreaks: verifiedBreaks
          .filter((b) => b.verified)
          .map((b) => ({
            title: b.title,
            ...(b.file ? { file: b.file } : {}),
            ...(b.testFile ? { testFile: b.testFile } : {}),
            ...(b.command ? { command: b.command } : {}),
            ...(b.repo ? { repo: b.repo } : {}),
            ...(b.why ? { why: b.why } : {}),
            ...(b.risk ? { risk: b.risk } : {}),
          })),
        unverifiedConcerns: [
          ...finalAttack.unverifiedConcerns,
          ...verifiedBreaks
            .filter((b) => !b.verified)
            .map((b) => ({
              title: b.title,
              ...(b.file ? { file: b.file } : {}),
              why: b.reason,
              ...(b.command ? { suggestedTest: b.command } : {}),
            })),
        ],
        matrix: finalAttack.matrix,
        ...(finalAttack.notes ? { notes: finalAttack.notes } : {}),
      };
      writeJson(attackReportPath, hostReport);
      logLine(
        opts,
        `challenge: attack phase — ${verifiedBreaks.filter((b) => b.verified).length} verified break(s), ` +
          `${finalAttack.unverifiedConcerns.length} unverified concern(s)`,
      );
    }

    reproductionPatch = await makeReproductionPatch(worktrees);
    if (reproductionPatch) {
      reproductionPatch = redactSecrets(stripTerminalControls(reproductionPatch));
      writeFileAtomic(patchPath, reproductionPatch, { mode: 0o600 });
      patchPathWritten = patchPath;
    }
  } finally {
    await cleanupEphemeralWorktrees(worktrees);
  }

  const verifiedCount = verifiedBreaks.filter((b) => b.verified).length;
  const downgradedCount = verifiedBreaks.filter((b) => !b.verified).length;
  const verdict: ChallengeVerdict = resolveVerdict({
    verifiedBreaks: verifiedCount,
    survivingMutants: survivingMutants(mutants).length,
  });
  const finishedAt = new Date().toISOString();
  const artifacts: ChallengeArtifacts = {
    taskId: task.id,
    mode: opts.mode,
    ...(opts.focus ? { focus: opts.focus } : {}),
    verdict,
    startedAt,
    finishedAt,
    head,
    repos: plans.map((p) => ({
      name: p.name,
      repoRoot: p.taskRepo.repoRoot,
      worktree: p.taskRepo.worktree,
      base: p.mergeBase,
    })),
    mutants,
    ...(mutationError ? { mutationError } : {}),
    ...(attack ? { attack } : {}),
    verifiedBreaks,
    ...(attackError ? { attackError } : {}),
    ...(primary.testCommand ? { detectedCommand: primary.testCommand.label } : {}),
    reportPath,
    mutantsPath,
    survivingMutantsPath: survivingPath,
    attackReportPath: attackRan && existsSync(attackReportPath) ? attackReportPath : undefined,
    ...(patchPathWritten ? { reproductionPatchPath: patchPathWritten } : {}),
    ...(reproductionPatch ? { reproductionPatch } : {}),
  };

  writeFileAtomic(reportPath, redactSecrets(renderChallengeReport(artifacts)), { mode: 0o600 });
  writeJson(mutantsPath, mutants);
  writeFileAtomic(survivingPath, survivingMutantsJson(mutants), { mode: 0o600 });

  const summary = summarizeMutants(mutants);
  const attackState = attackRan
    ? {
        verified: verifiedCount,
        unverified: (attack?.unverifiedConcerns.length ?? 0) + downgradedCount,
      }
    : undefined;
  mutateTaskIf(primary.taskRepo.repoRoot || primaryRoot, task.id, () => true, (fresh) => {
    fresh.challenge = {
      verdict,
      finishedAt,
      head,
      report: reportPath,
      mutants: summary,
      ...(attackState ? { attack: attackState } : {}),
    };
  });

  return { artifacts, verdict, summary, head };
}

/**
 * Auto-challenge hook for the supervisor (fader spawn --adversarial). Skips a
 * task whose HEAD has not moved since the last challenge, so supervisor
 * re-entry never re-runs (or re-charges) the same work.
 */
export async function runAutoChallenge(
  taskId: string,
  log: (line: string) => void = () => {},
): Promise<void> {
  const match = findTasksEverywhere(taskId)[0];
  if (!match) return;
  const task = match.task;
  if (!task.adversarial) return;
  if (task.status === "merged" || task.status === "awaiting_approval") return;
  // Plan-only and read-only runs have no implementation to challenge.
  const latest = latestWorkerRun(task, "implementation");
  if (latest?.planOf || latest?.reportOf) return;
  const head = await revParse(task.worktree, "HEAD").catch(() => null);
  if (head && task.challenge?.head === head) {
    log(`[challenge] ${taskId}: HEAD unchanged since the last challenge — skipped`);
    return;
  }
  try {
    log(`[challenge] ${taskId}: starting automatic adversarial challenge`);
    const result = await runChallenge({
      task,
      ...(match.repoRoot ? { repoRoot: match.repoRoot } : {}),
      mode: "all",
      onProgress: (line) => log(`[challenge] ${taskId}: ${line}`),
    });
    log(`[challenge] ${taskId}: verdict ${result.verdict}`);
  } catch (err) {
    log(`[challenge] ${taskId}: failed — ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Read a challenge artifact as text (null when missing). */
export function readChallengeArtifact(path: string): string | null {
  return safeReadFile(path);
}
