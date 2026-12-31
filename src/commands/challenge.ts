import { repoRootFrom } from "../lib/git.ts";
import { resolveTask, resolutionError, type ChallengeMode } from "../lib/state.ts";
import { fail, info } from "../lib/ui.ts";
import { runChallenge } from "../lib/challenge/run.ts";
import { stripTerminalControls } from "../lib/challenge/report.ts";
import { redactSecrets } from "../lib/redact.ts";

function clean(text: string): string {
  return stripTerminalControls(redactSecrets(text));
}

export interface ChallengeOptions {
  slug: string;
  focus?: string;
  mode?: ChallengeMode;
  model?: string;
  thinking?: string;
}

/**
 * fader challenge: try to break the implementation and prove whether its tests
 * are real. Runs diff-scoped mutation testing and an adversarial
 * attack/matrix pass in disposable detached worktrees, then records the
 * verdict on the task for fader status / fader ui / retry --from-challenge.
 */
export async function cmdChallenge(opts: ChallengeOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { task } = resolution;
  const mode = opts.mode ?? "all";
  if (mode !== "all" && mode !== "attack" && mode !== "mutate") {
    fail(`--mode must be one of: all, attack, mutate (got "${mode}")`);
  }
  if (task.status === "running" || task.status === "starting") {
    fail(
      `worker for "${task.id}" is still active — wait for it to finish ` +
        `(fader wait ${task.id}) or stop it before challenging`,
    );
  }
  if (task.status === "needs_input") {
    fail(`worker for "${task.id}" is waiting for input — run: fader answer ${task.id} "<response>"`);
  }

  const result = await runChallenge({
    task,
    repoRoot: resolution.repoRoot,
    mode,
    ...(opts.focus ? { focus: opts.focus } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.thinking ? { thinking: opts.thinking } : {}),
    onProgress: (line) => info(clean(line)),
  });

  const verified = result.artifacts.verifiedBreaks.filter((b) => b.verified);
  info("");
  info(`Challenge verdict: ${result.verdict.toUpperCase()}`);
  info(
    `  Mutants: ${result.summary.killed} killed · ${result.summary.survived} survived · ` +
      `${result.summary.timeout} timeout · ${result.summary.error} error (${result.summary.total} total)`,
  );
  const downgraded = result.artifacts.verifiedBreaks.filter((b) => !b.verified).length;
  info(
    `  Attacks: ${verified.length} verified break(s) · ` +
      `${(result.artifacts.attack?.unverifiedConcerns.length ?? 0) + downgraded} unverified concern(s)`,
  );
  for (const b of verified) {
    info(`    ✗ ${clean(b.title)}${b.file ? ` — ${clean(b.file)}` : ""}`);
  }
  for (const m of result.artifacts.mutants.filter((m) => m.status === "survived")) {
    info(`    ○ ${clean(m.file)}:${m.line} — ${clean(m.description)} (tests still passed)`);
  }
  if (result.artifacts.mutationError) info(`  Mutation phase: ${clean(result.artifacts.mutationError)}`);
  if (result.artifacts.attackError) info(`  Attack phase: ${clean(result.artifacts.attackError)}`);
  info(`  Report: ${clean(result.artifacts.reportPath)}`);
  if (result.artifacts.reproductionPatchPath) {
    info(`  Reproduction patch: ${clean(result.artifacts.reproductionPatchPath)}`);
  }
  const fixable = result.verdict !== "survived";
  info(
    fixable
      ? `Next: fader retry ${task.id} --from-challenge`
      : `Next: fader merge ${task.id} (or keep reviewing)`,
  );
}
