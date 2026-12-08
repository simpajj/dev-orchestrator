/**
 * Review-findings ingestion for `dev retry <slug> --from-review`.
 *
 * A completed review records its assessment in
 * `~/.dev/reviews/<task-id>/<started-at>/findings.md` (format contract in
 * lib/review/workflow.ts reviewPrompt): one `### [blocking|minor|info]
 * <title>` section per finding under `## Findings`, preceded by a
 * `## Summary`. `--from-review` feeds the blocking findings back into the
 * implementation worker as a follow-up assignment.
 *
 * The parsing/planning rules are pure (text in, decisions out) so the
 * gating rules — what refuses, what the cap allows, what the worker is told
 * — are unit testable. The `latestReview*` helpers add the small amount of
 * task/run filesystem lookup shared by retry, start and restart.
 */

import { join } from "node:path";
import type { Task } from "../state.ts";
import { safeReadFile } from "../trusted.ts";

export type FindingSeverity = "blocking" | "minor" | "info";

export interface Finding {
  severity: FindingSeverity;
  title: string;
  /** Full section text, heading included — fed back to the worker verbatim. */
  text: string;
}

export interface FindingsDoc {
  /** Text of the `## Summary` section ("" when absent). */
  summary: string;
  findings: Finding[];
  counts: { blocking: number; minor: number; info: number };
}

/**
 * Parse a findings.md document. Tolerant (the format is
 * reviewer-model output, not machine-generated): unknown `##` sections are
 * skipped, findings keep their full section text, and a "None." under
 * `## Findings` yields zero findings.
 */
export function parseFindings(text: string): FindingsDoc {
  const doc: FindingsDoc = { summary: "", findings: [], counts: { blocking: 0, minor: 0, info: 0 } };
  let mode: "none" | "summary" | "finding" = "none";
  let current: Finding | undefined;
  const summaryLines: string[] = [];
  for (const line of text.split("\n")) {
    const finding = line.match(/^### \[(blocking|minor|info)\]\s*(.*)$/);
    if (finding) {
      if (current) doc.findings.push(current);
      current = { severity: finding[1] as FindingSeverity, title: finding[2]!.trim(), text: `${line}\n` };
      mode = "finding";
      continue;
    }
    if (/^##\s/.test(line) || /^#\s/.test(line)) {
      if (current) {
        doc.findings.push(current);
        current = undefined;
      }
      mode = /^##\s+Summary\s*$/.test(line) ? "summary" : "none";
      continue;
    }
    if (mode === "summary") summaryLines.push(line);
    else if (mode === "finding" && current) current.text += `${line}\n`;
  }
  if (current) doc.findings.push(current);
  doc.summary = summaryLines.join("\n").trim();
  for (const f of doc.findings) doc.counts[f.severity]++;
  return doc;
}

/** Review run metadata planReviewFix needs (structural subset of a worker run). */
export interface ReviewRunRef {
  dir: string;
  outcome?: string | null;
}

/** Latest review run recorded on a task (structural subset of a worker run). */
export function latestReviewRunOf(
  task: Pick<Task, "workers">,
): Pick<NonNullable<Task["workers"]>[number], "dir" | "outcome"> | undefined {
  return (task.workers ?? [])
    .filter((w) => (w.role ?? "implementation") === "review")
    .at(-1);
}

/** Parsed findings from the latest review run, or null when none exists. */
export function latestReviewFindings(task: Pick<Task, "workers">): FindingsDoc | null {
  const run = latestReviewRunOf(task);
  if (!run) return null;
  const text = safeReadFile(join(run.dir, "findings.md"));
  return text === null ? null : parseFindings(text);
}

/**
 * Load the latest review run's findings and plan a fix pass. `maxAttempts`
 * is enforced exactly as planReviewFix documents; interactive callers pass
 * Infinity because execution.recovery.maxReviewFixAttempts only bounds the
 * headless retry loop.
 */
export function latestReviewFixPlan(
  task: Task,
  maxAttempts: number,
  options: { allowActive?: boolean } = {},
): ReviewFixPlan {
  const reviewRun = latestReviewRunOf(task);
  const findingsText = reviewRun ? safeReadFile(join(reviewRun.dir, "findings.md")) : null;
  return planReviewFix({
    task,
    reviewRun: reviewRun ?? null,
    findingsText,
    maxAttempts,
    ...(options.allowActive === true ? { allowActive: true } : {}),
  });
}

export interface ReviewFixInput {
  /** Task fields the gating decision reads (id, status, workflow, attempts). */
  task: {
    id: string;
    status?: string;
    workflow?: { review?: boolean; stage?: string; reviewStatus?: string };
    reviewFixAttempts?: number;
  };
  /** Latest review run, or null when the task has none. */
  reviewRun: ReviewRunRef | null;
  /** Content of the run's findings.md, or null when it does not exist. */
  findingsText: string | null;
  /** execution.recovery.maxReviewFixAttempts (resolved, default 2). */
  maxAttempts: number;
  /**
   * Interactive start/restart: the live agent is deliberately replaced, so
   * an active worker is not a refusal. The headless retry path leaves this
   * unset and keeps the active-worker guard.
   */
  allowActive?: boolean;
}

export type ReviewFixPlan =
  | { ok: true; prompt: string; /** Review run dir the findings came from. */ reviewDir: string }
  | { ok: false; reason: string };

/**
 * Decide whether `dev retry <slug> --from-review` may run, and with what
 * prompt. Refusals, in order — each with an actionable message:
 * no review run → review still running/starting → active implementation
 * worker → findings file missing → no blocking findings → attempt cap.
 */
export function planReviewFix(input: ReviewFixInput): ReviewFixPlan {
  const { task, reviewRun, findingsText, maxAttempts } = input;
  if (!reviewRun) {
    return {
      ok: false,
      reason:
        `task "${task.id}" has no review run — launch one with: dev review ${task.id} --force ` +
        `(or re-spawn with --review)`,
    };
  }
  const reviewStatus = task.workflow?.reviewStatus;
  if (reviewStatus === "running" || reviewStatus === "starting") {
    return {
      ok: false,
      reason: `review is ${reviewStatus === "running" ? "still running" : "launching"} for "${task.id}" — check dev review ${task.id}`,
    };
  }
  if (!input.allowActive && (task.status === "running" || task.status === "starting")) {
    return {
      ok: false,
      reason: `worker for "${task.id}" appears active — check dev status ${task.id} --deep`,
    };
  }
  if (!input.allowActive && task.status === "needs_input") {
    return {
      ok: false,
      reason: `worker for "${task.id}" is waiting for input — run: dev answer ${task.id} "<response>"`,
    };
  }
  if (findingsText === null) {
    return {
      ok: false,
      reason: `review run of "${task.id}" wrote no findings file (${reviewRun.dir}/findings.md missing) — check dev review ${task.id}`,
    };
  }
  const doc = parseFindings(findingsText);
  if (doc.counts.blocking === 0) {
    return {
      ok: false,
      reason:
        `review of "${task.id}" found no blocking findings ` +
        `(${doc.counts.minor} minor, ${doc.counts.info} info) — nothing to fix; ` +
        `if it looks mergeable: dev merge ${task.id}`,
    };
  }
  const attempts = task.reviewFixAttempts ?? 0;
  if (attempts >= maxAttempts) {
    return {
      ok: false,
      reason:
        `review-fix attempt cap reached for "${task.id}" (${attempts} of max ${maxAttempts}) — ` +
        `address the remaining findings yourself, or raise ` +
        `execution.recovery.maxReviewFixAttempts in ~/.dev/config.json`,
    };
  }
  return { ok: true, prompt: reviewFixPrompt(task.id, reviewRun.dir, doc), reviewDir: reviewRun.dir };
}

/**
 * The follow-up assignment for the implementation worker: blocking findings
 * verbatim (must fix), minor findings clearly labeled non-blocking, and the
 * instruction to commit when done. Conventions and the closing instruction
 * are appended by the normal spawn composition — this text only carries the
 * findings and the intent.
 */
export function reviewFixPrompt(taskId: string, reviewDir: string, doc: FindingsDoc): string {
  const blocking = doc.findings.filter((f) => f.severity === "blocking");
  const minor = doc.findings.filter((f) => f.severity === "minor");
  const section = (heading: string, items: Finding[], intro?: string): string => {
    if (items.length === 0) return "";
    const body = items.map((f) => f.text.trim()).join("\n\n");
    return `\n## ${heading}\n${intro ? `\n${intro}\n` : "\n"}${body}\n`;
  };
  return (
    `An automated review of task ${taskId} found blocking issues that must be ` +
    `addressed before this work can merge. Fix them now.\n` +
    `\nThe full review record is at: ${reviewDir}/findings.md\n` +
    (doc.summary ? `\n## Review summary\n\n${doc.summary}\n` : "") +
    section("Blocking findings (address every one)", blocking) +
    section(
      "Minor findings (non-blocking)",
      minor,
      "Fix these only if trivial and only after the blocking work is done — " +
        "leaving them unaddressed is acceptable.",
    ) +
    `\nWhen every blocking finding above is addressed, commit your work ` +
    `following your commit-message conventions (they are part of your ` +
    `instructions). Do not push and do not merge.`
  );
}
