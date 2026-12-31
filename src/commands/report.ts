import { existsSync, readFileSync } from "node:fs";
import { latestWorkerRun, reportPath, resolveTask, resolutionError } from "../lib/state.ts";
import { readWorkerOutcome } from "../lib/workers/store.ts";
import { finalizeReport } from "../lib/report.ts";
import { fail, info } from "../lib/ui.ts";
import { eventsPathForRun } from "../lib/trusted.ts";

export interface ReportOptions {
  slug: string;
}

/**
 * fader report <slug>: print the Markdown report saved by a read-only worker
 * (fader spawn --read-only or a profile with readOnly: true).
 *
 * The supervisor normally saves the report when the run completes. If the
 * file is not there yet (for example, fader wait returned just before the
 * detached supervisor finalized it), recover it on demand from the latest
 * completed run's captured event stream.
 */
export async function cmdReport(opts: ReportOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, null);
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { task, repoRoot } = resolution;
  const run = latestWorkerRun(task, "implementation");
  const canonical = reportPath(repoRoot, task.id);
  const reportFile = run?.reportOf ?? canonical;

  if (!existsSync(reportFile) && run?.reportOf) {
    const outcome = readWorkerOutcome(run.dir)?.status ?? run.outcome ?? null;
    if (outcome === "completed") {
      const result = finalizeReport(reportFile, eventsPathForRun(run.dir));
      if (!result.ok) {
        fail(`report not available for "${task.id}": ${result.reason}`);
      }
    }
  }

  if (!existsSync(reportFile)) {
    if (task.status === "running" || task.status === "starting") {
      fail(
        `report for "${task.id}" is not ready yet — the read-only worker is still running ` +
          `(fader status ${task.id} --deep, or fader wait ${task.id})`,
      );
    }
    if (run?.reportOf) {
      fail(
        `report file missing: ${reportFile} — the read-only run may have failed or written no final text; ` +
          `fader retry ${task.id} re-runs it`,
      );
    }
    fail(`task "${task.id}" has no report — spawn it with --read-only first (fader spawn ${task.id} --read-only --prompt ...)`);
  }
  info(readFileSync(reportFile, "utf8").trimEnd());
}
