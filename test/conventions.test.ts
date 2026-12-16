import { test } from "node:test";
import { strict as assert } from "node:assert";
import { conventionsDocument, DEFAULT_COMMIT_CONVENTIONS, DEFAULT_PR_CONVENTIONS, DEFAULT_RISK_GUIDELINES, DEFAULT_GH_ACCESS, DEFAULT_VERIFICATION_CONVENTIONS, DEFAULT_WORKTREE_CONVENTIONS } from "../src/lib/conventions.ts";

test("default GitHub access section: the truth agents need (zero-secret model)", () => {
  const t = DEFAULT_GH_ACCESS;
  // GH_TOKEN is a placeholder — never use it directly
  assert.match(t, /placeholder/);
  assert.match(t, /Never try to use it/);
  // https remotes redirect to ssh; auth via the 1Password agent
  assert.match(t, /redirected to ssh/);
  assert.match(t, /1Password agent/);
  // the dead ends that burned earlier sessions, named as anti-patterns
  assert.match(t, /Do not attempt https push/);
  assert.match(t, /osxkeychain/);
  assert.match(t, /Git Data API/);
  // report, don't improvise
  assert.match(t, /report it in your final answer/);
});

test("default commit conventions: the rules that keep runs consistent", () => {
  const t = DEFAULT_COMMIT_CONVENTIONS;
  // the 7 rules, as imperatives — not adjectives like "concise, descriptive"
  assert.match(t, /imperative mood/);
  assert.match(t, /max 50\s*\n?\s*characters|50 chars/);
  assert.match(t, /no trailing period/);
  assert.match(t, /blank line/);
  assert.match(t, /72 chars/);
  assert.match(t, /WHY the change is needed/);
  // repo sovereignty: follow the existing style instead of banning prefixes
  assert.match(t, /existing commit style/);
  assert.match(t, /Conventional Commits/);
  assert.doesNotMatch(t, /NO Conventional-Commit prefixes/);
  assert.match(t, /prompts\.commit override wins/);
  assert.match(t, /Refs: <task id>/);
  assert.match(t, /Never add tool footers/);
  // repo sovereignty: AGENTS.md wins where it defines a format
  assert.match(t, /AGENTS\.md defines a commit format, it wins/);
});

test("worktree safety: git stash is banned because the stash stack is shared", () => {
  for (const t of [DEFAULT_COMMIT_CONVENTIONS, DEFAULT_WORKTREE_CONVENTIONS, conventionsDocument()]) {
    assert.match(t, /git stash/);
    assert.match(t, /temporary commit/);
  }
  // The always-on rule survives a commit-convention override.
  const custom = conventionsDocument({ commit: "Use CONVENTIONAL COMMITS for this org." });
  assert.match(custom, /## Worktree safety/);
  assert.match(custom, /git stash/);
});

test("default PR conventions: why-first, anti-LLMism", () => {
  const t = DEFAULT_PR_CONVENTIONS;
  assert.match(t, /Lead with WHY/);
  assert.match(t, /never restate it file by\s+file or commit by commit/);
  for (const section of ["## Why", "## What", "## Testing", "## Notes"]) {
    assert.ok(t.includes(section), `missing section ${section}`);
  }
  assert.match(t, /Do not use "This PR \.\.\."/);
  assert.match(t, /AI footers/);
  // ## Testing: what CI cannot see — never a tally of suites
  assert.match(t, /What CI cannot see/);
  assert.match(t, /CI already shows green or red/);
  assert.match(t, /manual checks run outside CI/);
  assert.match(t, /not tested/);
});

test("default PR conventions: risk verdict is explicit and auditable", () => {
  const t = DEFAULT_PR_CONVENTIONS;
  // the verdict section exists and is never omitted
  assert.ok(t.includes("## Risk"), "missing ## Risk section");
  assert.match(t, /Never omit ## Risk/);
  // fixed verdict vocabulary so labels are comparable across PRs
  assert.match(t, /Human review required/);
  assert.match(t, /No human review\s+needed/);
  // the risk rules live in their own always-on section, not here
  assert.match(t, /Risk assessment guidelines below/);
  // the audit rationale
  assert.match(t, /audit trail/);
});

test("risk assessment guidelines: five dimensions and a hard floor for review", () => {
  const t = DEFAULT_RISK_GUIDELINES;
  // purpose: assessment and the review decision are separate concerns
  assert.match(t, /Purpose/);
  assert.match(t, /decide whether human review is required/);
  assert.match(t, /separate concerns/);
  // the five risk dimensions, all present
  for (const d of ["State mutation", "Reversibility", "Scope", "Impact", "Uncertainty"]) {
    assert.ok(t.includes(d), `missing risk dimension ${d}`);
  }
  // state mutation: own systems vs third-party; indirect paths named
  assert.match(t, /mutates state directly or\s+indirectly/);
  assert.match(t, /third-party\s+systems/);
  assert.match(t, /read-only paths feed into state-changing/);
  // reversibility: code revert is not state recovery
  assert.match(t, /revert commit or flag flip/);
  assert.match(t, /Can we restore affected state, or only revert code/);
  // uncertainty is never silently treated as low risk
  assert.match(t, /Lack of evidence is not evidence of low risk/);
  assert.match(t, /Never treat uncertainty as low risk/);
  // the no-exception categories are domain-neutral
  assert.match(t, /Mandatory human review/);
  assert.doesNotMatch(t, /Trading|trade orders|rebalancing|portfolio state/);
  assert.match(t, /Authentication and authorization/);
  assert.match(t, /access rights/);
  assert.match(t, /Data migrations/);
  // schema-only changes are not data migrations but are still assessed
  assert.match(t, /Schema-only changes do not automatically count/);
  assert.match(t, /data loss, locking, availability, and\s+compatibility/);
  // tests support evidence but never waive review
  assert.match(t, /do not independently justify skipping human review/);
  // ## Risk is the audit trail for both assessment and verdict
  assert.match(t, /`## Risk` section is the audit trail for both/);
  assert.match(t, /Affected state and systems/);
  assert.match(t, /Review decision/);
  assert.match(t, /unexplained/);
});

test("conventionsDocument: both sections, config overrides replace wholesale", () => {
  const doc = conventionsDocument();
  assert.match(doc, /# Commit and pull-request conventions/);
  assert.match(doc, /## Commit messages/);
  assert.match(doc, /## Pull-request descriptions/);
  assert.match(doc, /## Risk assessment guidelines/);
  assert.match(doc, /## GitHub access/);
  assert.match(doc, /imperative mood/);

  const custom = conventionsDocument({
    commit: "Use CONVENTIONAL COMMITS for this org.",
    pullRequest: "One paragraph. That's it.",
  });
  assert.match(custom, /CONVENTIONAL COMMITS for this org/);
  assert.doesNotMatch(custom, /imperative mood/); // default fully replaced
  assert.match(custom, /One paragraph\. That's it\./);
  assert.doesNotMatch(custom, /reviewability is the goal/);
  // governance is not a style preference: the risk guidelines survive
  // a pullRequest override — only the commit/PR sections are replaced
  assert.match(custom, /## Risk assessment guidelines/);
  assert.match(custom, /Mandatory human review/);
});

test("default PR conventions: prose is never hard-wrapped (GitHub renders newlines as breaks)", () => {
  const t = DEFAULT_PR_CONVENTIONS;
  assert.match(t, /Never hard-wrap PR prose/);
  assert.match(t, /single\s+line/);
  // the 72-column wrap is scoped to commit messages so it cannot leak
  assert.match(t, /72-column wrap applies to commit messages only/);
  // lists/tables keep line structure, but stay short
  assert.match(t, /code fences to one item or row per line/);
  assert.match(t, /under 100 characters/);
});

test("conventionsDocument: empty-string overrides fall back to defaults", () => {
  const doc = conventionsDocument({ commit: "   ", pullRequest: "" });
  assert.match(doc, /imperative mood/);
  assert.match(doc, /Lead with WHY/);
});

test("default verification conventions: repo scripts over direct runner invocations, narrow scope", () => {
  const t = DEFAULT_VERIFICATION_CONVENTIONS;
  // use the repo's own entry points, never raw runner invocations
  assert.match(t, /package\.json scripts/);
  assert.match(t, /NEVER invoke test runners directly/);
  assert.match(t, /npx jest/);
  assert.match(t, /--runInBand/);
  // additive work → narrowest suite; full suite belongs to CI
  assert.match(t, /narrowest suite/);
  assert.match(t, /full suite belongs to CI/);
  // anti-hang hygiene: stream output, explicit deadlines, npx caveat
  assert.match(t, /never pipe a test run into tail\/head\/less/);
  assert.match(t, /explicit timeout/);
  assert.match(t, /throwaway\s+cache/);
  // AGENTS.md still wins where it specifies how to run tests
  assert.match(t, /AGENTS\.md specifies how to run its tests, it wins/);
});

test("risk guidelines: no hardcoded trading rule; riskAddendum appends only", () => {
  assert.doesNotMatch(DEFAULT_RISK_GUIDELINES, /Trading|trade orders|rebalancing|portfolio state/);
  assert.match(DEFAULT_RISK_GUIDELINES, /Authentication and authorization/);
  assert.match(DEFAULT_RISK_GUIDELINES, /Data migrations/);

  const withAddendum = conventionsDocument({
    riskAddendum: "Billing and pricing changes always require human review.",
  });
  assert.match(withAddendum, /## Additional mandatory-review triggers/);
  assert.match(withAddendum, /Billing and pricing changes/);
  // additive: the built-in floor is still present in full
  assert.match(withAddendum, /## Risk assessment guidelines/);
  assert.match(withAddendum, /Mandatory human review/);
  assert.match(withAddendum, /Never treat uncertainty as low risk/);

  // a style override cannot remove the addendum or the built-in guidelines
  const overridden = conventionsDocument({
    commit: "Anything goes.",
    pullRequest: "Short.",
    riskAddendum: "Trading changes always require human review.",
  });
  assert.match(overridden, /Trading changes always require human review/);
  assert.match(overridden, /## Risk assessment guidelines/);
  assert.match(overridden, /Authentication and authorization/);

  // blank addenda add nothing
  assert.doesNotMatch(
    conventionsDocument({ riskAddendum: "   " }),
    /Additional mandatory-review triggers/,
  );
});

test("conventionsDocument: verification section present and overridable", () => {
  const doc = conventionsDocument();
  assert.match(doc, /# Verification conventions/);
  assert.match(doc, /NEVER invoke test runners directly/);

  const custom = conventionsDocument({ verification: "Run make check. Nothing else." });
  assert.match(custom, /Run make check\. Nothing else\./);
  assert.doesNotMatch(custom, /NEVER invoke test runners directly/); // replaced wholesale
  // non-overridable sections survive
  assert.match(custom, /## Risk assessment guidelines/);
  assert.match(custom, /## GitHub access/);
});
