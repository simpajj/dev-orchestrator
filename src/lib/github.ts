import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Config } from "./config.ts";
import { readSecretValue, toolGrantsFromConfig } from "./sandbox/grants.ts";

const run = promisify(execFile);

/**
 * GitHub PR feedback ingestion for `fader sync-pr`.
 *
 * The orchestrator talks to GitHub on the host through the gh CLI, using the
 * same brokered credential as the sandbox grant: FADER_GH_TOKEN or the
 * configured sandbox.toolGrants.ghToken ref. Workers never see that token.
 * Parsing and prompt composition are pure (text in, data out) so the gh
 * response shapes and truncation rules are unit-testable without network.
 */

/** Per-check failure-log cap. ~3k tokens of CI log is plenty for a prompt. */
export const DEFAULT_MAX_CHECK_LOG_CHARS = 12_000;

const GH_TIMEOUT_MS = 60_000;
const GH_LOG_TIMEOUT_MS = 120_000;
const GH_MAX_BUFFER = 32 * 1024 * 1024;

export interface PrSummary {
  number: number;
  url: string;
  title: string;
  headRefName: string;
  headRefOid?: string;
  baseRefName?: string;
}

export interface ReviewComment {
  author: string;
  body: string;
  createdAt?: string;
}

export interface ReviewThread {
  path: string;
  line: number | null;
  isResolved: boolean;
  comments: ReviewComment[];
}

export interface CheckRun {
  /** Stable id (number for API check runs, name for gh pr checks output). */
  id?: string | number;
  name: string;
  conclusion: string;
  status?: string;
  detailsUrl?: string;
  runId?: number;
  jobId?: number;
  /** GitHub App slug ("github-actions" for Actions checks). */
  appSlug?: string;
  /** Short output text (title/summary) when a full log is unavailable. */
  outputText?: string;
}

export type CheckFeedback = CheckRun & {
  /** Truncated failure log (or the check's own output when no log exists). */
  log?: string;
  logError?: string;
};

export type FailedCheck = CheckFeedback & { log: string };

const FAILED_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
  "cancelled",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number.parseInt(value, 10);
  return undefined;
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new Error(`${what} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Parse `gh pr list --json …` output. Tolerant of extra fields. */
export function parsePrListJson(text: string): PrSummary[] {
  const raw = parseJson(text, "gh pr list");
  const items = Array.isArray(raw) ? raw : asRecord(raw)?.["prs"];
  if (!Array.isArray(items)) throw new Error("gh pr list returned an unexpected JSON shape");
  const out: PrSummary[] = [];
  for (const item of items) {
    const r = asRecord(item);
    if (!r) continue;
    const number = asNumber(r["number"]);
    if (number === undefined) continue;
    out.push({
      number,
      url: asString(r["url"]) ?? "",
      title: asString(r["title"]) ?? "",
      headRefName: asString(r["headRefName"]) ?? "",
      ...(asString(r["headRefOid"]) ? { headRefOid: asString(r["headRefOid"]) } : {}),
      ...(asString(r["baseRefName"]) ? { baseRefName: asString(r["baseRefName"]) } : {}),
    });
  }
  return out;
}

function threadNodes(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  const root = asRecord(raw);
  if (!root) return [];
  const data = asRecord(root["data"]);
  const repository = asRecord(data?.["repository"]) ?? asRecord(root["repository"]);
  const pullRequest = asRecord(repository?.["pullRequest"]) ?? asRecord(root["pullRequest"]);
  const reviewThreads = asRecord(pullRequest?.["reviewThreads"]) ?? asRecord(root["reviewThreads"]);
  const nodes = reviewThreads?.["nodes"] ?? reviewThreads?.["items"];
  return Array.isArray(nodes) ? nodes : [];
}

function parseReviewComment(raw: unknown): ReviewComment | null {
  const r = asRecord(raw);
  if (!r) return null;
  const authorRec = asRecord(r["author"]) ?? asRecord(r["user"]);
  const body = asString(r["body"]) ?? asString(r["bodyText"]) ?? "";
  return {
    author: asString(authorRec?.["login"]) ?? "ghost",
    body,
    ...(asString(r["createdAt"]) ? { createdAt: asString(r["createdAt"]) } : {}),
  };
}

/**
 * Parse review threads from the GitHub GraphQL reviewThreads response (or a
 * direct nodes array). Returns every thread, resolved or not; callers filter.
 */
export function parseReviewThreadsJson(text: string): ReviewThread[] {
  const raw = parseJson(text, "gh api graphql");
  const out: ReviewThread[] = [];
  for (const item of threadNodes(raw)) {
    const r = asRecord(item);
    if (!r) continue;
    const commentsRec = asRecord(r["comments"]);
    const commentsRaw = commentsRec?.["nodes"] ?? r["comments"];
    // REST review-comment objects (path + user + body) have no thread wrapper;
    // treat each as one unresolved thread so those fixtures work too.
    const isRestComment = !Array.isArray(commentsRaw) && typeof r["body"] === "string";
    const comments = Array.isArray(commentsRaw)
      ? commentsRaw.map(parseReviewComment).filter((c): c is ReviewComment => c !== null)
      : isRestComment
        ? [parseReviewComment(r)].filter((c): c is ReviewComment => c !== null)
        : [];
    const line =
      asNumber(r["line"]) ??
      asNumber(r["originalLine"]) ??
      asNumber(r["original_line"]) ??
      asNumber(r["startLine"]) ??
      null;
    out.push({
      path: asString(r["path"]) ?? "",
      line,
      isResolved: r["isResolved"] === true || r["is_resolved"] === true,
      comments,
    });
  }
  return out;
}

/** Unresolved review threads only. */
export function unresolvedReviewThreads(threads: ReviewThread[]): ReviewThread[] {
  return threads.filter((t) => !t.isResolved);
}

/** Parse `gh api …/check-runs` (REST) or `gh pr checks --json` output. */
export function parseCheckRunsJson(text: string): CheckRun[] {
  const raw = parseJson(text, "gh check runs");
  const root = asRecord(raw);
  const items = Array.isArray(raw)
    ? raw
    : (root?.["check_runs"] ?? root?.["checkRuns"] ?? root?.["checks"]);
  if (!Array.isArray(items)) throw new Error("gh check runs returned an unexpected JSON shape");
  const out: CheckRun[] = [];
  for (const item of items) {
    const r = asRecord(item);
    if (!r) continue;
    const name = asString(r["name"]) ?? asString(r["workflow"]) ?? "(unnamed check)";
    const conclusion = normalizeConclusion(
      asString(r["conclusion"]) ?? asString(r["state"]) ?? asString(r["bucket"]),
    );
    const detailsUrl = asString(r["details_url"]) ?? asString(r["detailsUrl"]) ?? asString(r["link"]) ?? asString(r["html_url"]);
    const ids = extractActionsRunIds(detailsUrl);
    const output = asRecord(r["output"]);
    const outputText = [asString(output?.["title"]), asString(output?.["summary"]), asString(output?.["text"])]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .join("\n\n");
    const app = asRecord(r["app"]);
    out.push({
      ...(asNumber(r["id"]) !== undefined ? { id: asNumber(r["id"])! } : {}),
      name,
      conclusion,
      ...(asString(r["status"]) ? { status: asString(r["status"]) } : {}),
      ...(detailsUrl ? { detailsUrl } : {}),
      ...(asNumber(r["run_id"]) !== undefined ? { runId: asNumber(r["run_id"])! } : ids.runId !== undefined ? { runId: ids.runId } : {}),
      ...(asNumber(r["job_id"]) !== undefined ? { jobId: asNumber(r["job_id"])! } : ids.jobId !== undefined ? { jobId: ids.jobId } : {}),
      ...(asString(app?.["slug"]) ? { appSlug: asString(app?.["slug"]) } : {}),
      ...(outputText ? { outputText } : {}),
    });
  }
  return out;
}

/** Normalize GitHub's conclusion/state/bucket spellings to one vocabulary. */
export function normalizeConclusion(raw: string | undefined): string {
  const value = (raw ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  switch (value) {
    case "failure":
    case "failed":
    case "fail":
    case "error":
    case "errored":
      return "failure";
    case "timed_out":
    case "timedout":
      return "timed_out";
    case "action_required":
      return "action_required";
    case "startup_failure":
      return "startup_failure";
    case "cancelled":
    case "canceled":
    case "cancel":
      return "cancelled";
    case "success":
    case "successful":
    case "pass":
    case "passing":
    case "passed":
      return "success";
    case "skipped":
    case "skip":
    case "skipping":
      return "skipped";
    case "neutral":
      return "neutral";
    case "pending":
    case "queued":
    case "in_progress":
    case "waiting":
      return "pending";
    default:
      return value;
  }
}

export function isFailedConclusion(conclusion: string): boolean {
  return FAILED_CONCLUSIONS.has(normalizeConclusion(conclusion));
}

/**
 * Failed GitHub Actions checks. Checks from other apps are ignored (their
 * logs are not available through `gh run view`); checks without an app slug
 * are kept because older gh output omits it.
 */
export function failedCheckRuns(checks: CheckRun[]): CheckRun[] {
  return checks.filter(
    (c) =>
      isFailedConclusion(c.conclusion) &&
      (c.appSlug === undefined || c.appSlug === "github-actions"),
  );
}

/** Extract workflow-run / job ids from a GitHub Actions details URL. */
export function extractActionsRunIds(url: string | undefined): { runId?: number; jobId?: number } {
  if (!url) return {};
  const match = url.match(/\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/) ?? url.match(/\/runs\/(\d+)(?:\/job\/(\d+))?/);
  if (!match) return {};
  return {
    ...(match[1] ? { runId: Number.parseInt(match[1], 10) } : {}),
    ...(match[2] ? { jobId: Number.parseInt(match[2], 10) } : {}),
  };
}

/**
 * Cap a CI log for the follow-up prompt. Long logs keep their beginning and
 * end (the command and the failure summary) with a truncation marker in the
 * middle. The returned string never exceeds maxChars.
 */
export function truncateLog(text: string, maxChars = DEFAULT_MAX_CHECK_LOG_CHARS): string {
  const normalized = text.replace(/\r\n/g, "\n").trimEnd();
  if (normalized.length <= maxChars) return normalized;
  const marker = `\n\n[... CI log truncated to ${maxChars} characters ...]\n\n`;
  if (maxChars <= marker.length + 2) return normalized.slice(0, Math.max(0, maxChars));
  const budget = maxChars - marker.length;
  const head = Math.floor(budget * 0.6);
  const tail = budget - head;
  return normalized.slice(0, head) + marker + normalized.slice(normalized.length - tail);
}

function formatThreadLocation(thread: ReviewThread): string {
  if (!thread.path) return "(general comment)";
  return thread.line !== null ? `${thread.path}:${thread.line}` : thread.path;
}

function indentBody(body: string): string {
  const trimmed = body.trim();
  return trimmed.length > 0 ? trimmed.replace(/\n/g, "\n  ") : "(empty comment)";
}

/**
 * Compose the structured follow-up assignment. Conventions (and no closing
 * instruction) are appended by the normal spawn composition.
 */
export function syncPrPrompt(
  taskId: string,
  pr: PrSummary,
  threads: ReviewThread[],
  checks: CheckFeedback[],
): string {
  const lines: string[] = [
    `The pull request for task ${taskId} needs attention before it can merge.`,
    `Address every unresolved review thread and failed CI check below, then commit and push the fixes to the existing PR branch.`,
    "",
    `## Pull request`,
    "",
    `PR #${pr.number}: ${pr.title}`,
    pr.url,
  ];
  if (pr.headRefName) lines.push(`Branch: ${pr.headRefName}`);

  if (threads.length > 0) {
    lines.push("", `## Unresolved review threads (${threads.length})`);
    threads.forEach((thread, index) => {
      lines.push("", `### ${index + 1}. ${formatThreadLocation(thread)}`);
      if (thread.comments.length === 0) {
        lines.push("- (no comment text)");
        return;
      }
      for (const comment of thread.comments) {
        lines.push(`- @${comment.author}: ${indentBody(comment.body)}`);
      }
    });
  }

  if (checks.length > 0) {
    lines.push("", `## Failed GitHub Actions checks (${checks.length})`);
    checks.forEach((check, index) => {
      lines.push("", `### ${index + 1}. ${check.name} — ${check.conclusion}`);
      if (check.detailsUrl) lines.push(`Check: ${check.detailsUrl}`);
      lines.push("", "Failure log (truncated):", "```text", check.log?.trim() || "(no log available)", "```");
      if (check.logError) lines.push(`Log fetch note: ${check.logError}`);
    });
  }

  lines.push(
    "",
    "After addressing all feedback: run the relevant tests, commit your changes, and push to the existing PR branch. Do not open another pull request and do not merge.",
  );
  return lines.join("\n");
}

export interface SyncPrPlanInput {
  task: { id: string; status?: string };
  pr: PrSummary | null;
  threads: ReviewThread[];
  checks: CheckFeedback[];
  ciOnly?: boolean;
  commentsOnly?: boolean;
}

export type SyncPrPlan =
  | { ok: true; prompt: string; threads: ReviewThread[]; checks: CheckFeedback[] }
  | { ok: false; reason: string };

/**
 * Decide whether there is actionable PR feedback and how the follow-up reads.
 * Refuses active/merged tasks, a missing PR, and an empty filtered feedback
 * set — launching a worker with nothing to do would burn tokens for no reason.
 */
export function planSyncPr(input: SyncPrPlanInput): SyncPrPlan {
  const { task, pr } = input;
  if (task.status === "merged") {
    return { ok: false, reason: `task "${task.id}" is already merged — create a new task for more work` };
  }
  if (task.status === "running" || task.status === "starting") {
    return { ok: false, reason: `worker for "${task.id}" appears active — check fader status ${task.id} --deep` };
  }
  if (task.status === "needs_input") {
    return {
      ok: false,
      reason: `worker for "${task.id}" is waiting for input — run: fader answer ${task.id} "<response>"`,
    };
  }
  if (!pr) {
    return { ok: false, reason: `no open PR found for task "${task.id}"` };
  }
  const threads = input.ciOnly ? [] : unresolvedReviewThreads(input.threads);
  const checks = input.commentsOnly ? [] : failedCheckRuns(input.checks);
  if (threads.length === 0 && checks.length === 0) {
    const what = input.ciOnly
      ? "failed GitHub Actions checks"
      : input.commentsOnly
        ? "unresolved review comments"
        : "unresolved review comments and no failed GitHub Actions checks";
    return { ok: false, reason: `no ${what} for "${task.id}" — nothing to sync` };
  }
  return {
    ok: true,
    prompt: syncPrPrompt(task.id, pr, threads, checks),
    threads,
    checks,
  };
}

// --- host-side gh access -----------------------------------------------------

/**
 * Resolve the orchestrator's brokered gh token. This mirrors the
 * sandbox grant resolution (FADER_GH_TOKEN first, then the configured op://
 * reference) and does not fall back to `gh auth token`: the user's full CLI
 * credential must never be forwarded somewhere the broker did not intend.
 */
export async function resolveGhToken(config: Config): Promise<string> {
  const grants = toolGrantsFromConfig(config);
  if (!grants.gh) {
    throw new Error(
      "gh is not configured: the gh tool grant is disabled (sandbox.toolGrants.gh) — enable it in ~/.fader/config.json",
    );
  }
  const envToken = (process.env.FADER_GH_TOKEN ?? process.env.DEV_GH_TOKEN)?.trim();
  const token = envToken || (await readSecretValue(grants.ghToken ?? ""))?.trim();
  if (!token) {
    throw new Error(
      "gh is not configured: set sandbox.toolGrants.ghToken to an op:// reference or literal in ~/.fader/config.json, " +
        "or set FADER_GH_TOKEN — fader sync-pr uses the same brokered gh credential as sandboxed workers",
    );
  }
  return token;
}

async function gh(
  args: string[],
  cwd: string,
  token: string,
  timeout = GH_TIMEOUT_MS,
): Promise<string> {
  try {
    const { stdout } = await run("gh", args, {
      cwd,
      timeout,
      maxBuffer: GH_MAX_BUFFER,
      env: {
        ...process.env,
        GH_TOKEN: token,
        GH_PROMPT_DISABLED: "1",
        GH_PAGER: "cat",
        NO_COLOR: "1",
      },
    });
    return stdout;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    if (e.code === "ENOENT") {
      throw new Error("`gh` not found on PATH — install the GitHub CLI to use fader sync-pr");
    }
    const detail = e.stderr?.trim() || e.message || String(err);
    throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${detail}`);
  }
}

export function parseRepoFromPrUrl(url: string): { owner: string; name: string } | null {
  const match = url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/);
  if (!match?.[1] || !match[2]) return null;
  return { owner: match[1], name: match[2] };
}

async function repoForPr(
  cwd: string,
  pr: PrSummary,
  token: string,
): Promise<{ owner: string; name: string }> {
  const fromUrl = parseRepoFromPrUrl(pr.url);
  if (fromUrl) return fromUrl;
  const stdout = await gh(["repo", "view", "--json", "nameWithOwner"], cwd, token);
  const raw = parseJson(stdout, "gh repo view") as Record<string, unknown>;
  const nameWithOwner = asString(raw["nameWithOwner"]) ?? "";
  const [owner, name] = nameWithOwner.split("/");
  if (!owner || !name) throw new Error("gh repo view returned no nameWithOwner (unexpected gh output)");
  return { owner, name };
}

/** Find the open PR whose head is `branch`, or null. */
export async function findOpenPrForBranch(
  cwd: string,
  branch: string,
  token: string,
): Promise<PrSummary | null> {
  const stdout = await gh(
    [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "open",
      "--limit",
      "10",
      "--json",
      "number,url,title,headRefName,headRefOid,baseRefName",
    ],
    cwd,
    token,
  );
  const prs = parsePrListJson(stdout);
  return prs.find((p) => p.headRefName === branch) ?? prs[0] ?? null;
}

const REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { nodes { isResolved path line originalLine startLine comments(first: 100) { nodes { author { login } body createdAt } } } } } } }`;

/** Fetch every review thread on a PR; the caller keeps the unresolved ones. */
export async function fetchReviewThreads(
  cwd: string,
  pr: PrSummary,
  token: string,
): Promise<ReviewThread[]> {
  const repo = await repoForPr(cwd, pr, token);
  const stdout = await gh(
    [
      "api",
      "graphql",
      "-f",
      `query=${REVIEW_THREADS_QUERY}`,
      "-F",
      `owner=${repo.owner}`,
      "-F",
      `name=${repo.name}`,
      "-F",
      `number=${pr.number}`,
    ],
    cwd,
    token,
  );
  return parseReviewThreadsJson(stdout);
}

/** Fetch check runs for the PR head commit. */
export async function fetchCheckRuns(
  cwd: string,
  pr: PrSummary,
  token: string,
): Promise<CheckRun[]> {
  if (!pr.headRefOid) return [];
  const repo = await repoForPr(cwd, pr, token);
  const stdout = await gh(
    [
      "api",
      `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/commits/${encodeURIComponent(pr.headRefOid)}/check-runs?per_page=100`,
    ],
    cwd,
    token,
  );
  return parseCheckRunsJson(stdout);
}

/** Fetch failed Actions checks and their failure logs, capped per check. */
export async function fetchFailedChecks(
  cwd: string,
  pr: PrSummary,
  token: string,
  maxLogChars = DEFAULT_MAX_CHECK_LOG_CHARS,
): Promise<FailedCheck[]> {
  const failed = failedCheckRuns(await fetchCheckRuns(cwd, pr, token));
  const out: FailedCheck[] = [];
  for (const check of failed) {
    let log = "";
    let logError: string | undefined;
    if (check.runId !== undefined) {
      try {
        const args = ["run", "view", String(check.runId)];
        if (check.jobId !== undefined) args.push("--job", String(check.jobId));
        args.push("--log-failed");
        log = await gh(args, cwd, token, GH_LOG_TIMEOUT_MS);
      } catch (err) {
        logError = err instanceof Error ? err.message : String(err);
      }
    } else {
      logError = "no GitHub Actions run id in the check details URL";
    }
    const fallback = log.trim() ? log : (check.outputText?.trim() ?? "");
    out.push({
      ...check,
      log: truncateLog(fallback || "(no failure log available)", maxLogChars),
      ...(logError ? { logError } : {}),
    });
  }
  return out;
}
