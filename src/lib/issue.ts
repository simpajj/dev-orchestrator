import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Linear issue resolution for `fader spawn --issue <id>`.
 *
 * The linear CLI resolves the issue orchestrator-side (host PATH, host
 * credentials — workers never see this). Only three fields are needed:
 * the canonical identifier, the title, and Linear's own branch name —
 * which is exactly what "copy branch name" in the Linear UI yields
 * (linear-cli 3.1.0 emits flat slugs like "acme-1-list-all-transactions";
 * branch naming is workspace-configurable and may be slash-delimited, so
 * sanitize).
 */

/** The subset of a Linear issue fader resolves for a task. */
export interface IssueRef {
  /** Canonical identifier as Linear spells it, e.g. ACME-123. */
  identifier: string;
  title: string;
  /** Linear's own branch name for the issue; absent when the CLI does not expose it. */
  branchName?: string;
}

/**
 * Parse `linear issue view <id> --json` output. Tolerant: the
 * CLI's JSON shape is its own contract and includes large comment bodies we
 * never touch. Throws when the identifier is missing (unparseable output,
 * wrong CLI version); branchName is optional and may be undefined.
 */
export function parseIssueJson(text: string): IssueRef {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const identifier = typeof raw.identifier === "string" ? raw.identifier.trim() : "";
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!identifier) {
    throw new Error("linear issue JSON has no identifier field (unexpected CLI output shape)");
  }
  const branchName =
    typeof raw.branchName === "string" && raw.branchName.trim() ? raw.branchName.trim() : undefined;
  return { identifier, title, branchName };
}

/**
 * The fader task slug for an issue. Linear's branch name is the natural
 * choice — it is what the workflow copies today — but fader slugs must be a
 * single filesystem-safe segment ([a-z0-9-]); when a workspace's branch
 * naming is slash-delimited, the last segment is the meaningful one
 * (team/user/id-slug → id-slug). Falls back to
 * `<identifier>-<slugged title>` when no branch name is available.
 * The result always satisfies fader's SLUG_RE.
 */
export function slugFromIssue(issue: IssueRef): string {
  const raw = issue.branchName ?? `${issue.identifier}-${issue.title}`;
  const last = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  const slug = last
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) {
    throw new Error(`cannot derive a task slug from issue ${issue.identifier}`);
  }
  return slug;
}

/** Template placeholders a prompt may reference (fader spawn --issue). */
export const ISSUE_PLACEHOLDERS = ["issue", "title", "slug", "linearBranch"] as const;

/**
 * Substitute {{placeholder}} tokens from an arbitrary value map. Unknown or
 * unresolved placeholders fail rather than passing through: headless runs
 * cost tokens, and a typo like {{issues}} would silently change meaning.
 * `allowedKeys` controls the error text; pass the declared names when the
 * values map only contains supplied subset.
 */
export function substituteTemplate(
  template: string,
  values: Record<string, string>,
  allowedKeys: readonly string[] = Object.keys(values),
): string {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    out = out.replaceAll(`{{${key}}}`, value);
  }
  const leftover = [
    ...new Set(
      [...out.matchAll(/\{\{\s*([a-zA-Z][a-zA-Z0-9_-]*)\s*\}\}/g)].map((m) => m[1]!),
    ),
  ];
  if (leftover.length > 0) {
    const allowed = allowedKeys.map((p) => `{{${p}}}`).join(", ");
    throw new Error(
      `unknown prompt placeholder(s): ${leftover.map((p) => `{{${p}}}`).join(", ")}` +
        (allowed ? ` — allowed: ${allowed}` : " — no placeholders are defined"),
    );
  }
  return out;
}

export type IssuePlaceholderValues = {
  issue: string;
  title: string;
  slug: string;
  linearBranch: string;
};

/**
 * Substitute the built-in --issue placeholders in a prompt template. Kept as
 * a focused wrapper so existing callers/tests retain their exact error text.
 */
export function substitutePlaceholders(template: string, values: IssuePlaceholderValues): string {
  return substituteTemplate(template, values, ISSUE_PLACEHOLDERS);
}

/**
 * Fetch a Linear issue with the host's `linear` CLI. Exit-code semantics
 * are documented by the CLI: 3 = not found, 4 = authentication. Anything
 * else surfaces the CLI's stderr. A 30s timeout bounds a hung CLI.
 */
export async function fetchIssue(id: string): Promise<IssueRef> {
  let stdout: string;
  try {
    ({ stdout } = await run("linear", ["issue", "view", id, "--json"], {
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
    }));
  } catch (err) {
    const e = err as { code?: string | number; stderr?: string; message?: string };
    if (e.code === "ENOENT") {
      throw new Error("`linear` not found on PATH — install the linear CLI to use --issue");
    }
    if (e.code === 3) throw new Error(`linear: no such issue: ${id}`);
    if (e.code === 4) throw new Error("linear: not authenticated (run `linear auth login`)");
    const detail = e.stderr?.trim() || e.message || "";
    throw new Error(`linear issue view ${id} --json failed${detail ? `: ${detail}` : ""}`);
  }
  return parseIssueJson(stdout);
}
