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
 * PR descriptions also carry a human-review risk verdict (## Risk). The
 * org is moving to review-by-risk: low-risk changes may skip human
 * review, but the verdict and its reasons must be stated in the PR
 * itself so the decision is auditable later. The verdict weighs the
 * type of change plus two factors: whether the change mutates state
 * (in our systems or a third party's) and how easily it can be reverted
 * or hotfixed when it turns out wrong. Trading, authn/authz, and
 * data-touching migrations always require human review, no exceptions.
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
- Structure (omit a section only if it would be empty — except ## Risk,
  which is never omitted):
  ## Why    — the problem and context; link the Linear issue by task id.
  ## What   — at most a short paragraph or a few bullets; the interesting
              decisions, not the inventory.
  ## Testing — how you verified it (commands, cases); say "not tested"
              plainly if that is the truth.
  ## Risk   — the human-review verdict and its audit trail. State the
              verdict first — "Human review required" or "No human review
              needed" — then justify it by the type of change, what state
              (if any) it mutates, and how it would be reverted or
              hotfixed if wrong (rules below). Never omit this section.
  ## Notes  — follow-ups, rollout/rollback concerns (the risk verdict
              lives in ## Risk).
- Risk rules — the verdict follows from the type of change plus two
  questions asked of every change: does it mutate state, and how easily
  can we get back to a good state if it turns out wrong?
  - "Human review required" is mandatory, no exceptions, when the change
    touches trading (trade orders, rebalancing — anything that places,
    alters, or cancels orders or moves portfolio weights), authn/authz
    (login, sessions, tokens, permission checks — including any change to
    access rights on a resource), or data migrations (scripts that write,
    transform, or delete data; schema-only structure changes do not count
    as data migrations).
  - State mutation: a change that mutates state is riskier than a
    read-only one — whether it writes to our own systems (databases,
    queues, config, deploys) or acts on a third-party system (orders,
    payments, webhooks, emails). Third-party mutation is the worse of
    the two: their side may act on it instantly, and we may not be able
    to undo it at all. Name what state the change touches and what a
    bad write would do.
  - Reversibility: a change is only as safe as its exit path. A revert
    commit or a flag flip is an easy undo; a rollback that needs data
    backfill, migration reversal, or manual third-party cleanup is not.
    The harder and slower the undo, the higher the risk — state already
    mutated outside our control cannot be un-mutated at all.
  - Everything else is assessed on its own merits: "No human review
    needed" is acceptable when the change is isolated, read-only or
    trivially reversible, and covered by tests — but the reasons must be
    spelled out. The ## Risk section is the audit trail for these
    decisions; a missing or unexplained verdict defeats the process.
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
