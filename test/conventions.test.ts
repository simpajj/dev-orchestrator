import { test } from "node:test";
import { strict as assert } from "node:assert";
import { conventionsDocument, DEFAULT_COMMIT_CONVENTIONS, DEFAULT_PR_CONVENTIONS, DEFAULT_GH_ACCESS } from "../src/lib/conventions.ts";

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
  // anti-LLMism / anti-drift
  assert.match(t, /NO Conventional-Commit prefixes/);
  assert.match(t, /Refs: <task id>/);
  assert.match(t, /Never add tool footers/);
  // repo sovereignty: AGENTS.md wins where it defines a format
  assert.match(t, /AGENTS\.md defines a commit format, it wins/);
});

test("default PR conventions: why-first, anti-LLMism", () => {
  const t = DEFAULT_PR_CONVENTIONS;
  assert.match(t, /Lead with WHY/);
  assert.match(t, /restate it file by\s+file or commit by commit/);
  for (const section of ["## Why", "## What", "## Testing", "## Notes"]) {
    assert.ok(t.includes(section), `missing section ${section}`);
  }
  assert.match(t, /No "This PR \.\.\."/);
  assert.match(t, /AI footers/);
});

test("default PR conventions: risk verdict is explicit and auditable", () => {
  const t = DEFAULT_PR_CONVENTIONS;
  // the verdict section exists and is never omitted
  assert.ok(t.includes("## Risk"), "missing ## Risk section");
  assert.match(t, /never omitted/);
  // fixed verdict vocabulary so labels are comparable across PRs
  assert.match(t, /Human review required/);
  assert.match(t, /No human review\s+needed/);
  // the no-exception categories
  assert.match(t, /trading/);
  assert.match(t, /rebalancing/);
  assert.match(t, /authn\/authz/);
  assert.match(t, /access rights/);
  assert.match(t, /data migrations/);
  // schema-only migrations are NOT "actual data migrations"
  assert.match(t, /schema-only structure changes do not count/);
  // the two assessment factors: state mutation and reversibility
  assert.match(t, /mutates state/);
  assert.match(t, /third-party system/);
  assert.match(t, /read-only/);
  assert.match(t, /revert/);
  assert.match(t, /hotfix/);
  assert.match(t, /exit path/);
  // the audit rationale
  assert.match(t, /audit trail/);
  assert.match(t, /spelled out|unexplained/);
});

test("conventionsDocument: both sections, config overrides replace wholesale", () => {
  const doc = conventionsDocument();
  assert.match(doc, /# Commit and pull-request conventions/);
  assert.match(doc, /## Commit messages/);
  assert.match(doc, /## Pull-request descriptions/);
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
});

test("conventionsDocument: empty-string overrides fall back to defaults", () => {
  const doc = conventionsDocument({ commit: "   ", pullRequest: "" });
  assert.match(doc, /imperative mood/);
  assert.match(doc, /Lead with WHY/);
});
