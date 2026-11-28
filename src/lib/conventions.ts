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
 * org runs review-by-risk: the assessment weighs five dimensions — state
 * mutation, reversibility, blast radius, impact, uncertainty — and the
 * verdict and its reasons are stated in the PR itself so the decision is
 * auditable later. Trading, authentication/authorization, and data
 * migrations always require human review, no exceptions.
 *
 * The full rules live in DEFAULT_RISK_GUIDELINES, a separate section of
 * the conventions document — deliberately NOT inside the overridable PR
 * section: a config override may restyle descriptions, but cannot waive
 * the risk assessment or its hard floor for human review.
 *
 * Precedence: config override (prompts.commit / prompts.pullRequest /
 * prompts.verification in ~/.dev/config.json, replaces the built-in
 * section entirely) > built-in defaults > repository AGENTS.md (wins
 * where it specifies a DIFFERENT format — a repo's history is still the
 * repo's). This applies to the commit, PR and verification sections
 * only; the risk guidelines and GitHub access sections are always
 * appended.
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
  ## Testing — what CI cannot see: significant test changes (new,
              changed, or deleted coverage, and the reasoning — never a
              tally of which suites ran; CI already shows green/red)
              and any manual verification outside the CI suites
              (commands against running systems, checks that resist
              automation). If neither applies, one plain line saying
              so; "not tested" if that is the truth.
  ## Risk   — the human-review verdict and its audit trail, as
              governed by the Risk assessment guidelines section below.
              State the verdict first — "Human review required" or
              "No human review needed" — then justify it through the
              five risk dimensions. Never omit this section.
  ## Notes  — follow-ups, rollout/rollback concerns (the risk assessment
              lives in ## Risk).
- Tone: plain and brief. No "This PR ...", no "seamlessly"/"robustly"-
  style adjectives, no emoji, no AI footers, no summary tables of files.
- Line width: NEVER hard-wrap PR prose. Write each paragraph as a single
  line and let the renderer wrap it to the window — GitHub renders every
  newline inside a paragraph as a line break, so commit-style wrapping
  produces ragged right edges and orphaned words mid-sentence. The
  72-column wrap belongs to COMMIT MESSAGES only. Exception: lists,
  tables and code fences keep one item/row per line; keep table rows
  short enough to stay readable (roughly under 100 characters).
- If the repository's AGENTS.md defines a PR format, it wins.`;

/**
 * Risk assessment — the governance section that decides when human
 * review is required. A separate, always-on section of the conventions
 * document: it sits outside the overridable PR section so a config
 * override cannot weaken it. The ## Risk section of every PR description
 * is where its output is recorded.
 */
export const DEFAULT_RISK_GUIDELINES = `## Risk assessment guidelines

- **Purpose** — the risk assessment describes the potential consequences
  of a change, how those consequences can be mitigated, and what
  recovery looks like if something goes wrong. It also determines
  whether human review is required. These are related but separate
  concerns: a change that doesn't require human review can still carry
  meaningful operational risk.

- **Risk dimensions** — assess every change across the following
  dimensions:

  - **State mutation:** Does the change mutate state, directly or
    indirectly? Consider writes to our own systems (databases, queues,
    configuration, deployments) as well as actions on third-party
    systems (orders, payments, webhooks, emails). Third-party mutation
    is generally riskier: the external system may act on it immediately,
    and we may not be able to undo it.

    Name what state the change touches, what a bad write would do, and
    whether the change directly or indirectly influences state-changing
    operations. This includes read-only paths consumed by state-changing
    processes, where changing the data or decisions they produce can
    have the same consequences as changing the mutation itself.

  - **Reversibility:** How easily can we recover if the change goes
    wrong? Distinguish between reverting code and recovering state: a
    revert commit or flag flip may restore the previous implementation,
    but does not undo database writes, external actions or other side
    effects already produced.

    A rollback that requires data backfill, migration reversal or manual
    third-party cleanup is not easily reversible. State already mutated
    outside our control may not be reversible at all. Assess whether
    affected state can actually be restored, not just whether the
    previous implementation can be redeployed.

  - **Blast radius:** Consider the scope of affected state, users,
    tenants and downstream systems. A change affecting shared or
    system-wide state carries greater risk than one isolated to a single
    resource. Consider how widely a failure could propagate, including
    through downstream consumers and integrations.

  - **Impact:** What happens if the change behaves incorrectly? Consider
    the severity of potential consequences, including data integrity,
    financial impact, security, availability, customer impact and
    operational disruption. Distinguish between a failure that is
    immediately visible and one that can silently produce incorrect
    results.

  - **Uncertainty:** How well understood are the change's behaviour and
    consequences? Consider unknown downstream consumers, implicit domain
    invariants, production configuration and assumptions that haven't
    been verified. Lack of evidence is not evidence of low risk.

- **Mandatory human review:** Regardless of the overall risk assessment,
  human review is required, without exceptions, when the change touches:

  - Trading (trade orders, rebalancing — anything that places, alters or
    cancels orders or changes portfolio state).
  - Authentication and authorization (login, sessions, tokens,
    permission checks — including any change to access rights on a
    resource).
  - Data migrations (scripts that write, transform or delete data).

  Schema-only changes do not automatically count as data migrations, but
  must still be assessed for data loss, locking, availability and
  compatibility risks.

- **Review decision:** Everything else is assessed on its own merits.
  "No human review needed" is acceptable when the change has limited
  impact, is read-only or trivially reversible, and its behaviour and
  consequences are sufficiently understood. Tests provide supporting
  evidence but do not independently justify waiving human review.

  If the agent cannot confidently determine the affected state,
  downstream consumers, potential impact or recovery path, human review
  is required. Uncertainty must not be interpreted as low risk.

- **PR description:** The \`## Risk\` section is the audit trail for both
  the risk assessment and the review decision. It must not be reduced to
  a verdict or a generic statement that the change is low risk.

  It should communicate:

  - **Impact:** What could go wrong, and how severe would the
    consequences be?
  - **Affected state and systems:** What systems, data and downstream
    processes are involved? Does the change mutate state directly or
    indirectly?
  - **Blast radius:** Who or what could be affected, and how widely
    could a failure propagate?
  - **Reversibility:** How would we recover? Can we restore affected
    state, or only revert the code?
  - **Uncertainty:** What assumptions or unknowns remain?
  - **Review verdict:** Is human review required? Why or why not?

  The assessment should be proportionate to the change, but substantive
  enough to be useful. A missing or unexplained assessment or verdict
  defeats the process.`;

export const DEFAULT_VERIFICATION_CONVENTIONS = `Verification conventions — how to run tests and checks in our repos:

- Discover the repo's own entry points first: package.json scripts,
  AGENTS.md, Makefile. Run them as written ("npm test",
  "npm run test:unit") — they encode the runner and flags the repo wants.
- NEVER invoke test runners directly ("npx jest", "jest",
  "node --test", "npx vitest", "pytest") and never add tuning flags on
  top of a repo command ("--runInBand", "--maxWorkers", "--watch",
  "--silent"). If the repo has no script for what you need, say so in
  your final answer instead of improvising an invocation.
- "npx <tool>" is not a substitute for an installed dependency: it may
  prompt for install confirmation, silently install into a throwaway
  cache, or hang under the sandbox. If node_modules is missing, run the
  repo's install command first, then use its scripts.
- Scope verification to the change. If your work is additive, run the
  narrowest suite that covers the files you touched — a specific test
  file or directory passed through the repo's script (e.g.
  "npm test -- src/sync"). The full suite belongs to CI; do not run it
  to "make sure". Widen the scope only when you changed shared code,
  configuration, or interfaces that other suites consume.
- Stream test output: never pipe a test run into tail/head/less — you
  will see nothing while it runs and a hung run will look alive. If
  output must be captured, redirect it to a file and inspect the file
  afterwards.
- Every long-running command gets an explicit timeout on the tool call.
  A verification command with no deadline can hang the whole session.
- If tests need services (databases, brokers) that are not running,
  stop and report what is missing — never fake passing results.
- If the repository's AGENTS.md specifies how to run its tests, it wins.`;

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
  const verification = prompts?.verification?.trim() || DEFAULT_VERIFICATION_CONVENTIONS;
  return `# Commit and pull-request conventions\n\n## Commit messages\n\n${commit}\n\n## Pull-request descriptions\n\n${pr}\n\n# Verification conventions\n\n${verification}\n\n${DEFAULT_RISK_GUIDELINES}\n\n## GitHub access\n\n${DEFAULT_GH_ACCESS}\n`;
}
