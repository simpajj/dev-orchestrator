import { reconcile } from "../lib/reconcile.ts";
import { existsSync } from "node:fs";
import { probePiVersion, TESTED_PI_VERSION_RANGE, type PiVersionResult } from "../lib/pi.ts";
import { faderCaCertPath } from "../lib/sandbox/ca.ts";
import { faderCaTrustStatus } from "../lib/sandbox/trust.ts";
import { info } from "../lib/ui.ts";

export interface DoctorOptions {
  slug?: string;
  fix?: boolean;
  /** Terminate orphaned test-runner processes (opt-in; never sessions). */
  killRunners?: boolean;
}

/** Test seams; production uses live reconciliation and the real probe. */
export interface DoctorDependencies {
  reconcile?: typeof reconcile;
  probePiVersion?: () => Promise<PiVersionResult>;
}

/** Render the Pi compatibility check. Report-only: no install/upgrade action. */
export function piCheckLines(result: PiVersionResult): string[] {
  if (result.status === "ok") {
    return [`✔ pi ${result.version ?? "?"} (compatible)`];
  }
  if (result.status === "missing") {
    return [
      "⚠ pi: not found on PATH.",
      "  Install: npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
    ];
  }
  if (result.status === "out_of_range") {
    return [
      `⚠ pi ${result.version ?? "?"}: outside the tested range ${TESTED_PI_VERSION_RANGE}.`,
      "  Event classification and worker extensions are tested against this range;",
      "  a global Pi upgrade may change event/extension semantics.",
    ];
  }
  return [
    "⚠ pi: could not parse `pi --version` output.",
    "  Verify the installation with: pi --version",
  ];
}

/**
 * fader doctor: diagnose lifecycle inconsistencies across all projects.
 * Report-only by default; --fix applies only safe, well-understood repairs.
 * Never kills sessions, never touches worktrees or branches.
 * --kill-runners additionally terminates orphaned test-runner processes
 * (jest/vitest left behind by stopped or crashed agents) — opt-in because
 * it kills processes, but safe: runners own no durable state.
 */
export async function cmdDoctor(opts: DoctorOptions, deps: DoctorDependencies = {}): Promise<void> {
  const result = await (deps.reconcile ?? reconcile)({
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

  // Pi is globally installed, not a runtime dependency. Surface upgrades that
  // drift away from the event/extension semantics the worker code assumes.
  const pi = await (deps.probePiVersion ?? probePiVersion)();
  for (const line of piCheckLines(pi)) info(line);
  info("");

  // Sandbox gh grant: the gateway MITM leaf is signed by the persistent
  // local CA. `gh` (Go >= 1.27) reads SSL_CERT_FILE, but gh-stack ships Go
  // 1.26 and only trusts keychain anchors — surface the one-time fix.
  if (existsSync(faderCaCertPath())) {
    const trust = await faderCaTrustStatus();
    if (trust.installed) {
      info("✔ sandbox: local MITM CA is trusted (gh stack / Go <1.27 traffic works).");
    } else {
      info(`⚠ sandbox: local MITM CA is NOT trusted (${trust.detail}).`);
      info("  gh works, but gh-stack / other Go <1.27 tools fail with a certificate error.");
      info("  Fix once: fader sandbox trust --install");
    }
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
        info(`Orphaned test-runner processes were NOT terminated — run: fader doctor --kill-runners`);
      }
    }
  } else {
    info(
      fixable > 0
        ? `${result.problems.length} problem${result.problems.length === 1 ? "" : "s"} found, ${fixable} fixable — run: fader doctor --fix`
        : `${result.problems.length} problem${result.problems.length === 1 ? "" : "s"} found (none auto-fixable).`,
    );
  }
}
