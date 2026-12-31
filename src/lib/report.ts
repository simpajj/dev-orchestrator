/**
 * Read-only investigation/audit reports (`fader spawn --read-only`).
 *
 * The worker runs with the task worktree(s) denied for writes by the
 * sandbox, and its final assistant response is the report. The detached
 * supervisor saves that response to
 * ~/.fader/projects/<repo-key>/reports/<task-id>.md; `fader report <slug>`
 * prints it back. Nothing is committed and no PR is created.
 *
 * Extraction and persistence are pure-ish functions so tests and the
 * supervisor share exactly one definition.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { extractFinalAssistantText } from "./plan.ts";

/**
 * The read-only instruction appended to the task prompt (in place of the
 * closing instruction, never suppressed by --raw). The sandbox enforces the
 * no-write rule; the prompt tells the worker what is expected.
 */
export const REPORT_INSTRUCTION = `READ-ONLY REPORT RUN — the worktree is READ-ONLY: do not create, modify, or
delete any file, and do not run state-changing commands. Do not commit,
push, or open pull requests. Investigate the code and answer the task, then
respond with a clean Markdown report as your FINAL message — no surrounding
code fence. Start with a short title and summary, then include the findings,
evidence (file paths and line references where relevant), and recommended
next steps. The orchestrator saves your final response verbatim as the
report for human review.`;

/** Extract the report from a completed read-only run. */
export function extractReport(eventsPath: string): string | null {
  return extractFinalAssistantText(eventsPath);
}

export type FinalizeReportResult =
  | { ok: true; reportFile: string }
  | { ok: false; reason: string };

/**
 * Save a completed run's final assistant response as the task report.
 * Idempotent: re-entry overwrites with the same captured final message.
 */
export function finalizeReport(reportFile: string, eventsPath: string): FinalizeReportResult {
  const report = extractReport(eventsPath);
  if (!report) return { ok: false, reason: `no report found in the worker output (${eventsPath})` };
  mkdirSync(dirname(reportFile), { recursive: true });
  writeFileSync(reportFile, report + "\n");
  return { ok: true, reportFile };
}
