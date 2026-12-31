/**
 * Review-findings ingestion for `fader retry <slug> --from-review`.
 *
 * A completed review records its assessment in
 * `~/.fader/reviews/<task-id>/<started-at>/findings.md` (format contract in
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
  /** `Suggested remediation` text, when the finding has one. */
  suggestion?: string;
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
 * Extract the `- Suggested remediation:` bullet, joining wrapped
 * continuation lines. Returns undefined when the reviewer omitted it.
 */
function suggestedRemediation(text: string): string | undefined {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^-\s*Suggested remediation\s*:/i.test(line));
  if (start < 0) return undefined;
  const parts: string[] = [];
  const first = lines[start]!.replace(/^-\s*Suggested remediation\s*:\s*/i, "").trim();
  if (first !== "") parts.push(first);
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() === "" || /^[-*+]\s+\S/.test(line) || /^#{1,6}\s/.test(line)) break;
    parts.push(line.trim());
  }
  const suggestion = parts.join(" ").replace(/\s+/g, " ").trim();
  return suggestion === "" ? undefined : suggestion;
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
  for (const f of doc.findings) {
    const suggestion = suggestedRemediation(f.text);
    if (suggestion !== undefined) f.suggestion = suggestion;
    doc.counts[f.severity]++;
  }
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
  options: { allowActive?: boolean; only?: string; ignore?: string } = {},
): ReviewFixPlan {
  const reviewRun = latestReviewRunOf(task);
  const findingsText = reviewRun ? safeReadFile(join(reviewRun.dir, "findings.md")) : null;
  return planReviewFix({
    task,
    reviewRun: reviewRun ?? null,
    findingsText,
    maxAttempts,
    ...(options.allowActive === true ? { allowActive: true } : {}),
    ...(options.only !== undefined ? { only: options.only } : {}),
    ...(options.ignore !== undefined ? { ignore: options.ignore } : {}),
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
  /** 1-based document-order findings to keep (--only). */
  only?: string;
  /** 1-based document-order findings to drop (--ignore). */
  ignore?: string;
}

export type ReviewFixPlan =
  | { ok: true; prompt: string; /** Review run dir the findings came from. */ reviewDir: string }
  | { ok: false; reason: string };

/** Parse a comma/whitespace-separated list of 1-based finding numbers. */
function parseFindingIndexes(
  raw: string,
  flag: "only" | "ignore",
): { ok: true; indexes: number[] } | { ok: false; reason: string } {
  const parts = raw.split(/[\s,]+/).filter(Boolean);
  if (parts.length === 0) {
    return {
      ok: false,
      reason: `--${flag} expects one or more 1-based finding numbers (e.g. --${flag} 1,3)`,
    };
  }
  const indexes = new Set<number>();
  for (const part of parts) {
    if (!/^\d+$/.test(part) || Number.parseInt(part, 10) < 1) {
      return {
        ok: false,
        reason: `--${flag} expects one or more 1-based finding numbers ("${part}" is not a finding number)`,
      };
    }
    indexes.add(Number.parseInt(part, 10));
  }
  return { ok: true, indexes: [...indexes].sort((a, b) => a - b) };
}

/** Rebuild counts after filtering, without changing finding text/order. */
function selectFindings(doc: FindingsDoc, only: readonly number[], ignore: readonly number[]): FindingsDoc {
  const kept = new Set(only.length > 0 ? only : doc.findings.map((_, index) => index + 1));
  for (const index of ignore) kept.delete(index);
  const findings = doc.findings.filter((_, index) => kept.has(index + 1));
  const counts = { blocking: 0, minor: 0, info: 0 };
  for (const finding of findings) counts[finding.severity]++;
  return { summary: doc.summary, findings, counts };
}

/**
 * Decide whether `fader retry <slug> --from-review` may run, and with what
 * prompt. Refusals, in order — each with an actionable message:
 * no review run → review still running/starting → active implementation
 * worker → findings file missing → no blocking findings → attempt cap.
 * `--only`/`--ignore` are applied before the blocking check, so a selection
 * that removes every blocker is refused with a selection-specific reason.
 */
export function planReviewFix(input: ReviewFixInput): ReviewFixPlan {
  const { task, reviewRun, findingsText, maxAttempts } = input;
  if (!reviewRun) {
    return {
      ok: false,
      reason:
        `task "${task.id}" has no review run — launch one with: fader review ${task.id} --force ` +
        `(or re-spawn with --review)`,
    };
  }
  const reviewStatus = task.workflow?.reviewStatus;
  if (reviewStatus === "running" || reviewStatus === "starting") {
    return {
      ok: false,
      reason: `review is ${reviewStatus === "running" ? "still running" : "launching"} for "${task.id}" — check fader review ${task.id}`,
    };
  }
  if (!input.allowActive && (task.status === "running" || task.status === "starting")) {
    return {
      ok: false,
      reason: `worker for "${task.id}" appears active — check fader status ${task.id} --deep`,
    };
  }
  if (!input.allowActive && task.status === "needs_input") {
    return {
      ok: false,
      reason: `worker for "${task.id}" is waiting for input — run: fader answer ${task.id} "<response>"`,
    };
  }
  if (findingsText === null) {
    return {
      ok: false,
      reason: `review run of "${task.id}" wrote no findings file (${reviewRun.dir}/findings.md missing) — check fader review ${task.id}`,
    };
  }
  const doc = parseFindings(findingsText);
  const only =
    input.only === undefined ? { ok: true as const, indexes: [] } : parseFindingIndexes(input.only, "only");
  if (!only.ok) return { ok: false, reason: only.reason };
  const ignore =
    input.ignore === undefined
      ? { ok: true as const, indexes: [] }
      : parseFindingIndexes(input.ignore, "ignore");
  if (!ignore.ok) return { ok: false, reason: ignore.reason };
  if (only.indexes.length > 0 && ignore.indexes.length > 0) {
    return { ok: false, reason: "use --only or --ignore, not both" };
  }
  for (const index of [...only.indexes, ...ignore.indexes]) {
    if (index > doc.findings.length) {
      return {
        ok: false,
        reason: `finding ${index} does not exist — the latest review has ${doc.findings.length} finding${
          doc.findings.length === 1 ? "" : "s"
        }`,
      };
    }
  }
  if (doc.counts.blocking === 0) {
    return {
      ok: false,
      reason:
        `review of "${task.id}" found no blocking findings ` +
        `(${doc.counts.minor} minor, ${doc.counts.info} info) — nothing to fix; ` +
        `if it looks mergeable: fader merge ${task.id}`,
    };
  }
  const selected = selectFindings(doc, only.indexes, ignore.indexes);
  if (selected.counts.blocking === 0) {
    return {
      ok: false,
      reason:
        `the selected findings contain no blocking findings — the latest review has ` +
        `${doc.counts.blocking} blocking finding${doc.counts.blocking === 1 ? "" : "s"}; ` +
        `choose at least one blocking finding`,
    };
  }
  const attempts = task.reviewFixAttempts ?? 0;
  if (attempts >= maxAttempts) {
    return {
      ok: false,
      reason:
        `review-fix attempt cap reached for "${task.id}" (${attempts} of max ${maxAttempts}) — ` +
        `address the remaining findings yourself, or raise ` +
        `execution.recovery.maxReviewFixAttempts in ~/.fader/config.json`,
    };
  }
  return { ok: true, prompt: reviewFixPrompt(task.id, reviewRun.dir, selected), reviewDir: reviewRun.dir };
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
    `Address only the findings listed below; leave any other findings from that ` +
    `record untouched for this pass.\n` +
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
