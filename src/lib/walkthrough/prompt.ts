import type { CollectedRepoDiff } from "./types.ts";

export const WALKTHROUGH_SYSTEM_PROMPT = `You are a read-only review guide for one code change.

Your job is to give a reviewer a logical reading order, not a file listing.
- Never modify files, create or delete files, commit, push, or change git state.
- You may read the worktree with read, grep, find, ls and read-only shell commands.
- Return exactly one JSON object. No prose before or after it.
- Use short sentences. Lead with the point. No nested parentheticals. No semicolons.
- Be concrete. Name the symbols and behaviours that matter, not every changed line.`;

export const ASK_SYSTEM_PROMPT = `You answer a reviewer's question about one code change.

- Never modify files, create or delete files, commit, push, or change git state.
- You may read the worktree with read, grep, find, ls and read-only shell commands.
- Cite every important claim as an exact path:line with the relevant symbol.
- Use short sentences. Lead with the answer. No nested parentheticals. No semicolons.
- Stay under 20 lines. No preamble, no restating the question.
- If the evidence is insufficient, say exactly what is missing rather than guessing.`;

function repoHeading(diff: CollectedRepoDiff, multiRepo: boolean): string {
  const head = diff.head ?? "unborn";
  const mb = diff.mergeBase ?? "(none)";
  return [
    `${multiRepo ? `[${diff.name}]` : "Repo"}: ${diff.repoRoot}`,
    `  worktree: ${diff.worktree}`,
    `  branch: ${diff.branch}`,
    `  base: ${diff.base}`,
    `  merge-base: ${mb}`,
    `  HEAD: ${head}`,
  ].join("\n");
}

function pathForPrompt(diff: CollectedRepoDiff, path: string, multiRepo: boolean): string {
  return multiRepo ? `${diff.name}/${path}` : path;
}

/** Build the walkthrough user prompt from the collected diff slices. */
export function buildWalkthroughPrompt(input: {
  taskId: string;
  issue?: string;
  repos: CollectedRepoDiff[];
}): string {
  const multiRepo = input.repos.length > 1;
  const sections: string[] = [
    `Task: ${input.taskId}`,
    ...(input.issue ? [`Linear issue: ${input.issue}`] : []),
    "",
    "Repos in scope:",
    ...input.repos.map((diff) => repoHeading(diff, multiRepo)),
    "",
  ];

  for (const diff of input.repos) {
    sections.push(`Diffstat${multiRepo ? ` (${diff.name})` : ""}:`);
    sections.push(diff.stat.trim() || "(no committed diffstat)");
    if (diff.untracked.length > 0) {
      sections.push("", `Untracked files${multiRepo ? ` (${diff.name})` : ""}:`);
      for (const file of diff.untracked) sections.push(`- ${pathForPrompt(diff, file, multiRepo)}`);
    }
    sections.push(
      "",
      `Unified diff${multiRepo ? ` (${diff.name})` : ""}:`,
      "<diff>",
      diff.diff.trim() || "(no diff)",
      "</diff>",
      ...(diff.truncated ? ["[The diff was truncated. Inspect the worktree for the rest.]"] : []),
      "",
    );
  }

  sections.push(
    "Return exactly this JSON object:",
    "{",
    '  "summary": "2-3 sentences on what changed and why it matters.",',
    '  "steps": [',
    "    {",
    '      "title": "Short title for this reading step.",',
    '      "why": "Why this step comes here and what to look for.",',
    '      "files": [',
    `        { "path": "${multiRepo ? "<repo-name>/" : ""}path/from/the/diff", "lineRange": "12-48", "notes": "What changed in this file." }`,
    "      ],",
    '      "riskCallout": "Optional risk to pause on."',
    "    }",
    "  ]",
    "}",
    "",
    "Order rules:",
    "1. Core design, policy and domain changes first.",
    "2. Wiring, callers and plumbing next.",
    "3. Tests after the code they cover.",
    "4. Boilerplate and mechanical edits last. Collapse them into one step when possible.",
    "",
    "Path rules:",
    multiRepo
      ? "- Prefix every path with the repo directory name shown above, e.g. core/src/auth.ts."
      : "- Use repo-relative paths exactly as they appear in the diff.",
    "- lineRange is optional. Use the changed lines, e.g. 12-48.",
    "- Only include files that appear in the diff or untracked list.",
    "",
    "Style rules:",
    "- Summary: 2-3 sentences.",
    "- Why and notes: short sentences, one idea each.",
    "- Risk callouts: only when the reviewer must pause. Omit the field otherwise.",
  );
  return sections.join("\n");
}

/** Build the reviewer Q&A prompt. */
export function buildAskPrompt(input: {
  taskId: string;
  issue?: string;
  question: string;
  repos: CollectedRepoDiff[];
  cachedSummary?: string;
}): string {
  const multiRepo = input.repos.length > 1;
  const sections: string[] = [
    `Task: ${input.taskId}`,
    ...(input.issue ? [`Linear issue: ${input.issue}`] : []),
    "",
    "Repos in scope:",
    ...input.repos.map((diff) => repoHeading(diff, multiRepo)),
    "",
    ...(input.cachedSummary
      ? ["Cached walkthrough summary:", input.cachedSummary, ""]
      : []),
  ];

  for (const diff of input.repos) {
    if (diff.untracked.length > 0) {
      sections.push(`Untracked files${multiRepo ? ` (${diff.name})` : ""}:`);
      for (const file of diff.untracked) sections.push(`- ${pathForPrompt(diff, file, multiRepo)}`);
      sections.push("");
    }
    sections.push(
      `Unified diff${multiRepo ? ` (${diff.name})` : ""}:`,
      "<diff>",
      diff.diff.trim() || "(no diff)",
      "</diff>",
      ...(diff.truncated ? ["[The diff was truncated. Inspect the worktree for the rest.]"] : []),
      "",
    );
  }

  sections.push(
    "Reviewer question:",
    input.question.trim(),
    "",
    "Answer the question from the worktree and diff above.",
    "Cite exact path:line locations for every claim about behaviour.",
    "If a referenced file is unchanged, say so.",
  );
  return sections.join("\n");
}
