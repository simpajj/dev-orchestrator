import { reconcile } from "../lib/reconcile.ts";
import { info } from "../lib/ui.ts";

export interface DoctorOptions {
  slug?: string;
  fix?: boolean;
  /** Terminate orphaned test-runner processes (opt-in; never sessions). */
  killRunners?: boolean;
}

/**
 * dev doctor: diagnose lifecycle inconsistencies across ALL projects.
 * Report-only by default; --fix applies only safe, well-understood repairs.
 * Never kills sessions, never touches worktrees or branches.
 * --kill-runners additionally terminates orphaned test-runner processes
 * (jest/vitest left behind by stopped or crashed agents) — opt-in because
 * it kills processes, but safe: runners own no durable state.
 */
export async function cmdDoctor(opts: DoctorOptions): Promise<void> {
  const result = await reconcile({
    fix: opts.fix === true,
    killRunners: opts.killRunners === true,
    slug: opts.slug,
  });

  if (!result.rexAvailable && !result.tmuxAvailable) {
    info("⚠ No terminal backend available — session checks skipped (not evidence of missing sessions).");
    info("  rex server unreachable · tmux not on PATH. Install tmux or start the Rex app.");
    info("");
  } else if (!result.rexAvailable || !result.tmuxAvailable) {
    const missing = result.rexAvailable ? "tmux" : "rex";
    info(`ℹ ${missing} unavailable — ${missing} session checks skipped (legacy rex tasks need the rex server).`);
    info("");
  }

  if (result.problems.length === 0) {
    info("No problems found.");
    return;
  }

  let fixable = 0;
  for (const p of result.problems) {
    const prefix = p.taskId ? `task ${p.taskId}` : p.scope === "state" ? "state file" : p.scope;
    const mark = p.fixed ? "✔" : p.fix ? "⚠" : "⚠";
    info(`${mark} ${prefix}: ${p.message}`);
    if (p.fix) {
      info(p.fixed ? `    fixed: ${p.fix}` : `  would fix: ${p.fix}`);
      if (!p.fixed) fixable++;
    }
  }

  info("");
  if (opts.fix || opts.killRunners) {
    info(`${result.fixedCount} repair${result.fixedCount === 1 ? "" : "s"} applied.`);
    if (result.problems.some((p) => p.scope === "session" && !p.fixed && p.message.startsWith("orphan"))) {
      info("Orphan sessions were left alone — kill them manually if unwanted (commands above).");
    }
    if (opts.fix && !opts.killRunners) {
      const runnerProblems = result.problems.filter((p) => p.scope === "process");
      if (runnerProblems.length > 0) {
        info(`Orphaned test-runner processes were NOT terminated — run: dev doctor --kill-runners`);
      }
    }
  } else {
    info(
      fixable > 0
        ? `${result.problems.length} problem${result.problems.length === 1 ? "" : "s"} found, ${fixable} fixable — run: dev doctor --fix`
        : `${result.problems.length} problem${result.problems.length === 1 ? "" : "s"} found (none auto-fixable).`,
    );
  }
}
