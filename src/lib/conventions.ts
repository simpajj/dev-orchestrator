import type { Config } from "./config.ts";

/**
 * Commit-message and pull-request conventions — an ORCHESTRATOR concern
 * (repo-level concerns like code style live in the repo's AGENTS.md).
 *
 * Consistency across runs comes from three things: one canonical text for
 * both interactive and headless agents, rules stated as imperatives rather
 * than adjectives ("concise, descriptive" is how runs drifted), and an
 * explicit anti-pattern list for the LLMisms models drift toward.
 *
 * Precedence: config override (prompts.commit / prompts.pullRequest in
 * ~/.dev/config.json, replaces the built-in section entirely) > built-in
 * defaults > repository AGENTS.md (wins where it specifies a DIFFERENT
 * format — a repo's history is still the repo's).
 */

export const DEFAULT_COMMIT_CONVENTIONS = `Commit message rules — apply to every commit you make:

- Subject in imperative mood ("add retry to the sync worker"), max 50
  characters, capitalized, no trailing period.
- NO Conventional-Commit prefixes (feat:/fix:/chore:) — plain imperative
  subjects. Exception: the repository's AGENTS.md asks for them.
- Separate subject from body with a blank line; wrap the body at 72 chars.
- The body explains WHY the change is needed and what constrains it — not
  a line-by-line restatement of the diff (the diff already shows what
  changed). Include context a reviewer cannot get from the code: the
  behavior before/after, the alternative rejected, the bug it fixes.
- Reference the task id in a footer line: "Refs: <task id>".
- Never add tool footers ("Generated with ...") unless explicitly asked.
- If the repository's AGENTS.md defines a commit format, it wins.`;

export const DEFAULT_PR_CONVENTIONS = `Pull-request description rules — reviewability is the goal:

- Lead with WHY: the problem, the context, what prompted the change. The
  diff already describes the WHAT in detail — do not restate it file by
  file or commit by commit.
- Structure (omit sections that would be empty):
  ## Why    — the problem and context; link the Linear issue by task id.
  ## What   — at most a short paragraph or a few bullets; the interesting
              decisions, not the inventory.
  ## Testing — how you verified it (commands, cases); say "not tested"
              plainly if that is the truth.
  ## Notes  — risks, follow-ups, rollout/rollback concerns.
- Tone: plain and brief. No "This PR ...", no "seamlessly"/"robustly"-
  style adjectives, no emoji, no AI footers, no summary tables of files.
- If the repository's AGENTS.md defines a PR format, it wins.`;

export const DEFAULT_GH_ACCESS = `GitHub access — how authentication works in your sandbox:

- gh is authenticated server-side: the GH_TOKEN in your env is a placeholder
  that the gateway replaces. Never try to use it or inspect it — just use gh
  normally and it works.
- git remotes: https://github.com/ URLs are redirected to ssh automatically.
  Push/fetch authenticates through the 1Password agent — each use may show an
  approval dialog on the developer's screen. Do not attempt https push,
  osxkeychain, or the Git Data API as fallbacks; they are not wired.
- If a push or fetch fails, report it in your final answer — do not improvise
  credential workarounds.`;

/** The combined document appended to agent instructions (both modes). */
export function conventionsDocument(prompts?: Config["prompts"]): string {
  const commit = prompts?.commit?.trim() || DEFAULT_COMMIT_CONVENTIONS;
  const pr = prompts?.pullRequest?.trim() || DEFAULT_PR_CONVENTIONS;
  return `# Commit and pull-request conventions\n\n## Commit messages\n\n${commit}\n\n## Pull-request descriptions\n\n${pr}\n\n## GitHub access\n\n${DEFAULT_GH_ACCESS}\n`;
}
