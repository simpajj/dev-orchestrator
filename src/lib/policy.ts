/**
 * Local approval policy for merge operations.
 *
 * Policy is stored in ~/.fader/policy.json. It lets the user declare rules
 * that the CLI enforces before a merge, independent of the interactive
 * confirmation prompt.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Task } from "./state.ts";

export interface ApprovalPolicy {
  /** Require a completed review workflow before merge. */
  requireReview?: boolean;
  /** Refuse merges made with --yes (insist on interactive confirmation). */
  forbidYes?: boolean;
  /** Additional hosts that do not require gateway approval. Kept here for
   *  visibility; the canonical network allowlist is in ~/.fader/config.json. */
  allowedHosts?: string[];
}

const DEFAULT_POLICY: Required<ApprovalPolicy> = {
  requireReview: false,
  forbidYes: false,
  allowedHosts: [],
};

function policyPath(): string {
  return join(process.env.FADER_STATE_ROOT ?? join(homedir(), ".fader"), "policy.json");
}

/** Load policy; missing file means the default (permissive) policy. */
export function loadPolicy(): ApprovalPolicy {
  try {
    const raw = JSON.parse(readFileSync(policyPath(), "utf8")) as Partial<ApprovalPolicy>;
    return { ...DEFAULT_POLICY, ...raw };
  } catch {
    return { ...DEFAULT_POLICY };
  }
}

/** True if the task has a completed review workflow outcome. */
function hasCompletedReview(task: Task): boolean {
  if (!task.workflow) return false;
  if (task.workflow.reviewStatus !== "done") return false;
  const reviewRuns = (task.workers ?? []).filter((w) => w.role === "review");
  const lastReview = reviewRuns[reviewRuns.length - 1];
  return lastReview?.outcome === "completed";
}

export interface MergePolicyCheck {
  allowed: boolean;
  reason?: string;
}

/**
 * Check whether a merge satisfies the local approval policy.
 * This is evaluated before the interactive confirmation.
 */
export function checkMergePolicy(task: Task, yesFlag: boolean): MergePolicyCheck {
  const policy = loadPolicy();
  if (policy.forbidYes && yesFlag) {
    return { allowed: false, reason: "policy forbids merges with --yes; run interactively" };
  }
  if (policy.requireReview && !hasCompletedReview(task)) {
    return { allowed: false, reason: "policy requires a completed review workflow before merge" };
  }
  return { allowed: true };
}
