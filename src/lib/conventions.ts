import type { Config } from "./config.ts";

/**
 * Commit-message and pull-request conventions — an orchestrator concern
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
 * auditable later. Authentication/authorization and data migrations
 * always require human review, no exceptions. Teams can add their own
 * mandatory triggers with prompts.riskAddendum without weakening the
 * built-in floor.
 *
 * The full rules live in DEFAULT_RISK_GUIDELINES, a separate section of
 * the conventions document — not inside the overridable PR
 * section: a config override may restyle descriptions, but cannot waive
 * the risk assessment or its hard floor for human review.
 *
 * Precedence: config override (prompts.commit / prompts.pullRequest /
 * prompts.verification / prompts.report in ~/.fader/config.json, replaces
 * the built-in section entirely) > built-in defaults > repository AGENTS.md (wins
 * where it specifies a different format — a repo's history is still the
 * repo's). This applies to the commit, PR and verification sections
 * only; the risk guidelines (plus prompts.riskAddendum), worktree safety
 * and GitHub access sections are always appended.
 */

export const DEFAULT_COMMIT_CONVENTIONS = `Commit message rules — apply to every commit you make:

- Subject in imperative mood ("add retry to the sync worker"), max 50
  characters, capitalized, no trailing period.
- Follow the repository's existing commit style. Read recent history and
  any AGENTS.md format rules; use Conventional Commits (feat:, fix:,
  chore:) when that is the repo's established style, and plain imperative
  subjects when it is not. A prompts.commit override wins over this rule.
- Separate subject from body with a blank line; wrap the body at 72 chars.
- The body explains WHY the change is needed and what constrains it — not
  a line-by-line restatement of the diff (the diff already shows what
  changed). Include context a reviewer cannot get from the code: the
  behavior before/after, the alternative rejected, the bug it fixes.
- Reference the task id in a footer line: "Refs: <task id>".
- Never add tool footers ("Generated with ...") unless explicitly asked.
- Never use \`git stash\` in any form (\`git stash\`, \`git stash push\`,
  \`git stash pop\`, \`git stash apply\`). Git shares one stash stack across
  all worktrees, so a stash can collide with another worker's. If you need
  to save or set work aside, make a temporary commit on your task branch
  instead.
- If the repository's AGENTS.md defines a commit format, it wins.`;

export const DEFAULT_PR_CONVENTIONS = `Pull-request description rules. Reviewability is the goal.

- **Lead with WHY:** Explain the problem, the context, and what prompted the change. Start ## Why with a 1-2 sentence plain-English summary before naming classes, endpoints, or ticket IDs. The diff already shows WHAT changed, so never restate it file by file or commit by commit.
- **Structure:** Omit any section that would be empty, except ## Risk. Never omit ## Risk.
  - **## Why:** The problem and context. Link the Linear issue by task id.
  - **## What:** A short paragraph or a few bullets covering key decisions, not a file inventory.
  - **## Testing:** What CI cannot see. Cover significant test changes (new, changed, or deleted coverage and why) and any manual checks run outside CI. Never tally which suites ran, because CI already shows green or red. If neither applies, write one plain line saying so, or "not tested" if true.
  - **## Risk:** The human-review verdict and its audit trail, following the Risk assessment guidelines below. State the verdict first ("Human review required" or "No human review needed"), then justify it across the five dimensions.
  - **## Notes:** Follow-ups and rollout or rollback notes. Keep the risk assessment in ## Risk.
- **Tone:** Write plainly and directly. Do not use "This PR ...", filler adjectives like "seamlessly" or "robustly", emoji, AI footers, or summary tables of changed files.
- **Readability:**
  - Put one idea per sentence. Keep sentences under 25 words.
  - Never use semicolons in prose. Never nest parentheticals. Use at most one em-dash per paragraph.
  - Keep bullets to 1-2 short sentences. Split longer bullets into sub-bullets or a small table.
  - Start bullets with a bold 1-3 word lead-in (like **Read path:** or **Impact:**) so reviewers can scan the structure first.
- **Line width:** Never hard-wrap PR prose. Write each paragraph as a single line so GitHub wraps it to the window. The 72-column wrap applies to commit messages only. Keep lists, tables, and code fences to one item or row per line, with table rows roughly under 100 characters.
- **Repo override:** If the repository's AGENTS.md defines a PR format, it wins.`;

/**
 * Risk assessment — the governance section that decides when human
 * review is required. A separate, always-on section of the conventions
 * document: it sits outside the overridable PR section so a config
 * override cannot weaken it. The ## Risk section of every PR description
 * is where its output is recorded.
 */
export const DEFAULT_RISK_GUIDELINES = `## Risk assessment guidelines

- **Purpose:** Describe what could go wrong, how to mitigate it, and how to recover. Also decide whether human review is required. These are separate concerns. A change that does not require human review can still carry real operational risk.

### Risk dimensions

Assess every change across all five dimensions:

- **State mutation:** Check whether the change mutates state directly or indirectly. Include writes to our own systems (databases, queues, config, deployments) and actions on third-party systems (orders, payments, webhooks, emails). Third-party mutations carry higher risk because external systems act immediately and may not be reversible. Name the touched state, what a bad write would do, and whether read-only paths feed into state-changing processes.
- **Reversibility:** Distinguish between reverting code and recovering state. A revert commit or flag flip restores code, not database writes or external side effects. If rollback requires a data backfill, migration reversal, or manual third-party cleanup, it is not easily reversible. External state may not be reversible at all.
- **Scope:** Measure the scope of affected state, users, tenants, and downstream systems. Changes to shared or system-wide state carry more risk than changes isolated to one resource. Trace how a failure could propagate through downstream consumers and integrations.
- **Impact:** State what happens if the change behaves incorrectly. Consider data integrity, financial loss, security, availability, customer impact, and operational disruption. Distinguish between loud, immediate failures and silent data corruption.
- **Uncertainty:** Identify what is not fully understood. Consider unknown downstream consumers, implicit domain invariants, production config, and unverified assumptions. Lack of evidence is not evidence of low risk.

### Mandatory human review

Human review is required, without exceptions, when a change touches:

- **Authentication and authorization:** Login, sessions, tokens, permission checks, or any change to resource access rights.
- **Data migrations:** Scripts that write, transform, or delete data. Schema-only changes do not automatically count as data migrations, but still require assessment for data loss, locking, availability, and compatibility.

### Review decision

Assess all other changes on their own merits.

- **No human review needed:** Acceptable only when impact is limited, the change is read-only or trivially reversible, and its behavior and consequences are well understood.
- **Tests are not a waiver:** Passing tests provide supporting evidence, but do not independently justify skipping human review.
- **Default to review on uncertainty:** If you cannot confidently determine the affected state, downstream consumers, impact, or recovery path, require human review. Never treat uncertainty as low risk.

### Formatting ## Risk

The \`## Risk\` section is the audit trail for both the assessment and the verdict. Never reduce it to a one-line verdict or a generic "low risk" claim.

State the verdict on the first line, then use these exact bold lead-ins:

- **Impact:** What could go wrong, and how severe would it be?
- **Affected state and systems:** What systems, data, and downstream processes are involved? Does it mutate state directly or indirectly?
- **Scope:** Who or what is affected, and how widely could a failure spread?
- **Reversibility:** How do we recover? Can we restore affected state, or only revert code?
- **Uncertainty:** What assumptions or unknowns remain?

Keep the detail proportionate to the change, but always substantive. A missing or unexplained assessment defeats the process.`;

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

/**
 * Read-only investigation/audit report rules. Appended instead of the
 * commit/PR conventions for `fader spawn --read-only`; overridable via
 * prompts.report. The report is the only deliverable, so it leads with the
 * verdict and cites exact locations rather than narrating the investigation.
 */
export const DEFAULT_REPORT_CONVENTIONS = `Investigation report rules — the report is the only deliverable:

- **Lead with the answer:** Start with a 1-3 sentence summary or verdict before any details. A reader who stops there should know what you found and whether it needs action.
- **Cite exact evidence:** For every finding, name the exact \`file:line\` path and the relevant symbol. Never cite a file without a line when the finding is about code behavior.
- **Choose the compact format:** For 3 or more findings, use a Markdown table with the columns \`Location | Finding | Notes\`. For fewer findings, use short bullets with a bold 1-3 word lead-in. Keep sentences under 25 words. No nested parentheticals and no semicolons.
- **End with scope and gaps:** Finish with a brief \`## Scope and gaps\` section. List paths you did not examine, dynamic calls or generated code you could not trace, and assumptions the reader should verify.
- **Task format wins:** If the task prompt or profile specifies a different output format (JSON, ticket drafts, an existing template), follow that format instead of these defaults.`;

/**
 * Worktree safety — always-on because parallel workers share one Git
 * repository. A config override may restyle commit/PR prose, but it cannot
 * make the shared stash stack safe: `git stash` in one worktree can capture
 * or overwrite another worker's changes.
 */
export const DEFAULT_WORKTREE_CONVENTIONS = `## Worktree safety

- Never run \`git stash\` in any form (\`git stash\`, \`git stash push\`,
  \`git stash pop\`, \`git stash apply\`). Git keeps a single stash stack
  per repository, shared by every worktree, so a stash can capture or
  overwrite another worker's changes. If you need to save or set work
  aside, make a temporary commit on your task branch instead.`;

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
  const verification =
    prompts?.verification?.trim() || DEFAULT_VERIFICATION_CONVENTIONS;
  // Additive only: user-specific mandatory-review triggers follow the
  // built-in risk guidelines and can never replace or weaken them.
  const riskAddendum = prompts?.riskAddendum?.trim();
  const risk = riskAddendum
    ? `${DEFAULT_RISK_GUIDELINES}\n\n## Additional mandatory-review triggers\n\n${riskAddendum}`
    : DEFAULT_RISK_GUIDELINES;
  return `# Commit and pull-request conventions\n\n## Commit messages\n\n${commit}\n\n## Pull-request descriptions\n\n${pr}\n\n# Verification conventions\n\n${verification}\n\n${DEFAULT_WORKTREE_CONVENTIONS}\n\n${risk}\n\n## GitHub access\n\n${DEFAULT_GH_ACCESS}\n`;
}

/**
 * The conventions document for read-only report runs: report rules only
 * (no commit, PR, risk, GitHub-access or verification sections). A
 * prompts.report override replaces the built-in report section entirely,
 * exactly like the commit/PR/verification overrides.
 */
export function reportConventionsDocument(prompts?: Config["prompts"]): string {
  const report = prompts?.report?.trim() || DEFAULT_REPORT_CONVENTIONS;
  return `# Investigation report conventions\n\n${report}\n`;
}
