import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  parseIssueJson,
  slugFromIssue,
  substitutePlaceholders,
  substituteTemplate,
} from "../src/lib/issue.ts";
import {
  parseParamArgs,
  resolveProfile,
  resolveProfileParams,
} from "../src/lib/profile.ts";
import { expandTilde } from "../src/lib/git.ts";
import type { Config } from "../src/lib/config.ts";
import { validateSlug } from "../src/lib/tasks.ts";

// A captured (trimmed) `linear issue view --json` payload from linear-cli
// 3.1.0 — the shape fader parses. Large comment bodies are never touched.
const LINEAR_ISSUE_JSON = `{
  "identifier": "ACME-1",
  "title": "List all transactions",
  "description": "Allow advisors and clients to see transactions.",
  "url": "https://linear.app/acme/issue/ACME-1/list-all-transactions",
  "branchName": "acme-1-list-all-transactions",
  "state": { "name": "Done", "color": "#5e6ad2" },
  "labels": [],
  "parent": null,
  "children": [],
  "comments": []
}`;

test("parseIssueJson: the linear-cli shape resolves all three fields", () => {
  const issue = parseIssueJson(LINEAR_ISSUE_JSON);
  assert.equal(issue.identifier, "ACME-1");
  assert.equal(issue.title, "List all transactions");
  assert.equal(issue.branchName, "acme-1-list-all-transactions");
});

test("parseIssueJson: missing identifier throws (unexpected CLI shape), branchName is optional", () => {
  assert.throws(() => parseIssueJson('{"title": "no id"}'), /no identifier field/);
  const issue = parseIssueJson('{"identifier": "ACME-2", "title": "t"}');
  assert.equal(issue.branchName, undefined);
});

test("slugFromIssue: flat Linear branch names pass through as the task slug", () => {
  const slug = slugFromIssue({ identifier: "ACME-1", title: "List all transactions", branchName: "acme-1-list-all-transactions" });
  assert.equal(slug, "acme-1-list-all-transactions");
  // must satisfy fader's slug charset — the real validation createTask applies
  assert.doesNotThrow(() => validateSlug(slug));
});

test("slugFromIssue: slash-delimited workspace branch naming keeps the last segment", () => {
  const slug = slugFromIssue({ identifier: "ACME-1", title: "Fix the thing", branchName: "acme/alice/acme-1-fix-the-thing" });
  assert.equal(slug, "acme-1-fix-the-thing");
  assert.doesNotThrow(() => validateSlug(slug));
});

test("slugFromIssue: sanitizes non-slug characters (branch naming is workspace-configurable)", () => {
  const slug = slugFromIssue({ identifier: "ACME-3", title: "Weird: title", branchName: "ACME_3.Weird Title!!" });
  assert.equal(slug, "acme-3-weird-title");
  assert.doesNotThrow(() => validateSlug(slug));
});

test("slugFromIssue: falls back to identifier + slugged title when the CLI exposes no branch name", () => {
  const slug = slugFromIssue({ identifier: "ACME-42", title: "Fix the login redirect — again" });
  assert.equal(slug, "acme-42-fix-the-login-redirect-again");
  assert.doesNotThrow(() => validateSlug(slug));
  assert.throws(() => slugFromIssue({ identifier: "ACME-42", title: " /! " }), /cannot derive a task slug/);
});

test("substitutePlaceholders: fills every issue placeholder exactly once", () => {
  const out = substitutePlaceholders(
    "Fix {{issue}}: {{title}}. Task slug {{slug}}; branch {{linearBranch}}.",
    { issue: "ACME-1", title: "List all transactions", slug: "acme-1-list-all-transactions", linearBranch: "acme-1-list-all-transactions" },
  );
  assert.equal(out, "Fix ACME-1: List all transactions. Task slug acme-1-list-all-transactions; branch acme-1-list-all-transactions.");
});

test("substitutePlaceholders: unknown placeholders FAIL (headless runs cost tokens — typos must not change meaning)", () => {
  assert.throws(
    () => substitutePlaceholders("Look up {{issues}}", { issue: "ACME-1", title: "t", slug: "s", linearBranch: "b" }),
    /\{\{issues\}\}.*allowed: \{\{issue\}\}, \{\{title\}\}, \{\{slug\}\}, \{\{linearBranch\}\}/s,
  );
  // a template without placeholders passes through untouched
  assert.equal(substitutePlaceholders("no placeholders", { issue: "ACME-1", title: "t", slug: "s", linearBranch: "b" }), "no placeholders");
});

test("resolveProfile: applies defaults and tilde-expands repo paths and promptFile", () => {
  const config: Config = {
    defaultModel: "z-ai/glm-5.3-flash",
    defaultThinking: "max",
    profiles: {
      "bug-fix": {
        repos: ["~/projects/core", "~/projects/web-app"],
        promptFile: "~/.fader/profiles/bug-fix.md",
      },
    },
  };
  const p = resolveProfile(config, "bug-fix");
  // the repos mapping is the profile's own expansion logic — same helper the CLI uses
  assert.deepEqual(p.repos, [expandTilde("~/projects/core"), expandTilde("~/projects/web-app")]);
  assert.match(p.promptFile!, /profiles\/bug-fix\.md$/);
  assert.equal(p.prompt, undefined);
  assert.equal(p.closing, "commit");
  assert.equal(p.review, false);
});

test("resolveProfile: profile model/thinking override passthrough — undefined falls back up the chain", () => {
  const config: Config = {
    defaultModel: "z-ai/glm-5.3-flash",
    defaultThinking: "max",
    profiles: {
      // a heavier analysis profile: its own model + thinking level
      "security-audit": { prompt: "audit", model: "anthropic/claude-opus-4.6", thinking: "xhigh" },
      // a cheap churn profile: no model/thinking — spawn falls back to the
      // top-level defaults (opts.model ?? profile?.model ?? config.defaultModel)
      quick: { prompt: "churn" },
    },
  };
  const audit = resolveProfile(config, "security-audit");
  assert.equal(audit.model, "anthropic/claude-opus-4.6");
  assert.equal(audit.thinking, "xhigh");
  const quick = resolveProfile(config, "quick");
  assert.equal(quick.model, undefined);
  assert.equal(quick.thinking, undefined);
});

test("resolveProfile: unknown profile fails listing known names; empty config names the remedy", () => {
  const config: Config = {
    defaultModel: "m",
    defaultThinking: "max",
    profiles: { "bug-fix": { prompt: "x" } },
  };
  assert.throws(() => resolveProfile(config, "bugg-fix"), /no profile "bugg-fix".*known: bug-fix/s);
  assert.throws(
    () => resolveProfile({ defaultModel: "m", defaultThinking: "max" }, "bug-fix"),
    /no profiles configured/,
  );
});

test("resolveProfile: prompt and promptFile are mutually exclusive", () => {
  const config: Config = {
    defaultModel: "m",
    defaultThinking: "max",
    profiles: { ambiguous: { prompt: "a", promptFile: "b.md" } },
  };
  assert.throws(() => resolveProfile(config, "ambiguous"), /both prompt and promptFile/);
});


test("profile params: required, defaults, unknown keys and no-profile use", () => {
  const config: Config = {
    defaultModel: "m",
    defaultThinking: "max",
    profiles: {
      pentest: {
        prompt: "Probe {{target}} on {{port}}",
        params: {
          target: { required: true, description: "Target hostname or URL" },
          port: { default: "8080", description: "Target API port" },
          scope: { description: "Optional focus area" },
        },
      },
      token: {
        prompt: "Use the token",
        params: { token: { required: true, description: "API token from 1Password" } },
      },
    },
  };
  const pentest = resolveProfile(config, "pentest");
  assert.deepEqual(resolveProfileParams(pentest, { target: "api.example.com" }), {
    target: "api.example.com",
    port: "8080",
  });
  assert.deepEqual(
    resolveProfileParams(pentest, { target: "api.example.com", port: "9090", scope: "authz" }),
    { target: "api.example.com", port: "9090", scope: "authz" },
  );
  // Required missing shows the declared description.
  assert.throws(
    () => resolveProfileParams(resolveProfile(config, "token"), {}),
    /missing required --param "token".*API token from 1Password/s,
  );
  // Unknown keys are never silently ignored.
  assert.throws(
    () => resolveProfileParams(pentest, { target: "x", typo: "y" }),
    /unknown --param "typo".*allowed: target, port, scope/,
  );
  // --param without --profile is a usage error (also when a profile has no
  // declared params at all).
  assert.throws(() => resolveProfileParams(undefined, { target: "x" }), /requires --profile/);
  assert.throws(
    () => resolveProfileParams(resolveProfile({ ...config, profiles: { plain: { prompt: "x" } } }, "plain"), { x: "1" }),
    /unknown --param "x".*defines no params/,
  );
});

test("profile params: reserved --issue placeholder names are rejected", () => {
  for (const reserved of ["issue", "title", "slug", "linearBranch"]) {
    const config: Config = {
      defaultModel: "m",
      defaultThinking: "max",
      profiles: { bad: { prompt: "x", params: { [reserved]: { default: "v" } } } },
    };
    assert.throws(() => resolveProfile(config, "bad"), /reserved placeholder name/, reserved);
  }
});

test("parseParamArgs: repeatable key=value, equals in values, malformed names", () => {
  assert.deepEqual(parseParamArgs(["port=8080", "query=a=b", "scope=tenant isolation"]), {
    port: "8080",
    query: "a=b",
    scope: "tenant isolation",
  });
  assert.throws(() => parseParamArgs(["port"]), /expects <key>=<value>/);
  assert.throws(() => parseParamArgs(["=8080"]), /empty key/);
  assert.throws(() => parseParamArgs(["9port=8080"]), /invalid --param name/);
});

test("substituteTemplate: custom params and issue placeholders share one prompt; unknown still fails", () => {
  assert.equal(
    substituteTemplate("{{issue}} on {{port}} ({{scope}})", {
      issue: "ACME-1",
      port: "8080",
      scope: "authz",
    }),
    "ACME-1 on 8080 (authz)",
  );
  assert.throws(
    () => substituteTemplate("{{issue}} {{unknown}}", { issue: "ACME-1" }, ["issue"]),
    /unknown prompt placeholder\(s\): \{\{unknown\}\}.*allowed: \{\{issue\}\}/,
  );
});
