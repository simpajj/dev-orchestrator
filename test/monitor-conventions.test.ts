import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyzeCommand,
  assessDeviation,
  detectGitStash,
  discoverRepoCommands,
  emptyRepoCommands,
  scriptInvocation,
  wrappingScripts,
} from "../src/lib/monitor/conventions.ts";

function makeRepo(files: Record<string, string>, extraFiles: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "conv-repo-"));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  for (const f of extraFiles) {
    mkdirSync(join(dir, f), { recursive: true });
  }
  return dir;
}

const npmRepo = () =>
  makeRepo({
    "package.json": JSON.stringify({
      name: "app",
      scripts: {
        test: "jest --config jest.config.js",
        "test:unit": "jest --selectProjects unit",
        lint: "eslint .",
        typecheck: "tsc --noEmit",
        build: "tsc -p tsconfig.build.json",
      },
    }),
    "package-lock.json": "{}",
  });

// --- discovery ---------------------------------------------------------------

test("discovers package.json scripts and package manager", () => {
  const repo = discoverRepoCommands(npmRepo());
  assert.deepEqual(Object.keys(repo.scripts).sort(), ["build", "lint", "test", "test:unit", "typecheck"]);
  assert.equal(repo.packageManager, "npm");
});

test("lockfile refines the package manager", () => {
  const dir = makeRepo({
    "package.json": JSON.stringify({ name: "app", scripts: { test: "jest" } }),
    "pnpm-lock.yaml": "",
  });
  assert.equal(discoverRepoCommands(dir).packageManager, "pnpm");
});

test("packageManager field wins over lockfiles", () => {
  const dir = makeRepo({
    "package.json": JSON.stringify({ name: "app", packageManager: "pnpm@9.0.0", scripts: {} }),
    "package-lock.json": "{}",
  });
  assert.equal(discoverRepoCommands(dir).packageManager, "pnpm");
});

test("Makefile targets and AGENTS.md/CI presence discovered", () => {
  const dir = makeRepo({ Makefile: "test:\n\tnpm test\n\nlint:\n\teslint .\n" }, ["AGENTS.md", ".github/workflows"]);
  const repo = discoverRepoCommands(dir);
  assert.ok(repo.makeTargets.includes("test"));
  assert.ok(repo.makeTargets.includes("lint"));
  assert.equal(repo.hasAgentsMd, true);
  assert.equal(repo.hasCiWorkflows, true);
});

test("missing repo yields empty discovery (never throws)", () => {
  const repo = discoverRepoCommands(join(tmpdir(), "definitely-not-here-xyz"));
  assert.deepEqual(repo, emptyRepoCommands());
});

// --- command analysis --------------------------------------------------------

test("primary command strips cd/env/sudo/pipe wrappers", () => {
  assert.equal(analyzeCommand("cd /repo && npm test")?.primary, "npm test");
  assert.equal(analyzeCommand("FOO=bar npm run lint")?.primary, "npm run lint");
  assert.equal(analyzeCommand("cd ~/x && ./node_modules/.bin/jest -u | tail -5")?.primary, "./node_modules/.bin/jest -u");
});

test("npm/yarn/pnpm script invocations are NOT direct runner invocations", () => {
  assert.equal(analyzeCommand("npm test").directRunner, null);
  assert.equal(analyzeCommand("npm run lint").directRunner, null);
  assert.equal(analyzeCommand("npm run test -- src/sync").directRunner, null);
  assert.equal(analyzeCommand("yarn test").directRunner, null);
  assert.equal(analyzeCommand("pnpm lint").directRunner, null);
});

test("direct runner invocations detected: npx, node_modules/.bin, bare, node --test", () => {
  assert.equal(analyzeCommand("npx jest src/foo.test.ts").directRunner, "jest");
  assert.equal(analyzeCommand("./node_modules/.bin/jest --runInBand").directRunner, "jest");
  assert.equal(analyzeCommand("jest --coverage").directRunner, "jest");
  assert.equal(analyzeCommand("node --test test/").directRunner, "node --test");
  assert.equal(analyzeCommand("npx eslint .").directRunner, "eslint");
  assert.equal(analyzeCommand("pytest -k login").directRunner, "pytest");
});

test("npx of a non-runner package is recorded as npxPkg, not a runner", () => {
  const a = analyzeCommand("npx cowsay hello");
  assert.equal(a.directRunner, null);
  assert.equal(a.npxPkg, "cowsay");
});

test("non-runner binaries produce no direct runner", () => {
  assert.equal(analyzeCommand("git status").directRunner, null);
  assert.equal(analyzeCommand("node scripts/migrate.js").directRunner, null);
  assert.equal(analyzeCommand("ls -la").directRunner, null);
});

// --- worktree safety ---------------------------------------------------------

test("git stash detection: every stash form, including chained commands", () => {
  for (const command of [
    "git stash",
    "git stash push -m wip",
    "git stash pop",
    "git stash apply",
    "git add . && git stash",
    "cd /repo && git stash",
    "FOO=bar git stash",
    "sudo git stash",
    "git -C /repo stash",
    "git -c core.pager=cat stash",
    "bash -c 'git stash'",
  ]) {
    assert.equal(detectGitStash(command), true, command);
  }
});

test("git stash detection ignores status and prose that mentions stash", () => {
  for (const command of [
    "git status",
    "git commit -m 'stash cleanup'",
    'git commit -m "do not git stash"',
    "git log --grep stash",
    "echo 'git stash'",
    "git diff -- stash",
  ]) {
    assert.equal(detectGitStash(command), false, command);
  }
});

// --- deviation assessment ----------------------------------------------------

test("npx jest deviates when the repo defines a test script wrapping jest", () => {
  const repo = discoverRepoCommands(npmRepo());
  const a = assessDeviation("npx jest src/foo.test.ts", repo);
  assert.equal(a.deviation, true);
  assert.ok(a.established.includes("npm test"));
  assert.match(a.reason, /npm test/);
});

test("npm test itself never deviates", () => {
  const repo = discoverRepoCommands(npmRepo());
  assert.equal(assessDeviation("npm test -- src/sync", repo).deviation, false);
});

test("no deviation when the repo defines no wrapping script", () => {
  const dir = makeRepo({ "package.json": JSON.stringify({ name: "app", scripts: { build: "tsc" } }) });
  const repo = discoverRepoCommands(dir);
  assert.equal(assessDeviation("npx jest", repo).deviation, false);
  assert.equal(assessDeviation("pytest -k x", repo).deviation, false);
});

test("targeted scope through the script is still the established path", () => {
  const repo = discoverRepoCommands(npmRepo());
  assert.equal(assessDeviation("npm run test:unit -- --selectProjects unit", repo).deviation, false);
});

test("bare yarn jest deviates only when no such script exists", () => {
  const repo = discoverRepoCommands(npmRepo());
  const a = assessDeviation("yarn jest", repo);
  assert.equal(a.deviation, true);
  const withScript = makeRepo({
    "package.json": JSON.stringify({ name: "app", scripts: { jest: "jest --config custom.js" } }),
  });
  assert.equal(assessDeviation("yarn jest", discoverRepoCommands(withScript)).deviation, false);
});

test("wrappingScripts prefers hinted names and body matches", () => {
  const scripts = { test: "jest --ci", ci: "jest --ci --coverage", build: "tsc" };
  assert.deepEqual(wrappingScripts("jest", scripts), ["test", "ci"]);
});

test("scriptInvocation follows the package manager", () => {
  assert.equal(scriptInvocation("npm", "test"), "npm test");
  assert.equal(scriptInvocation("npm", "lint"), "npm run lint");
  assert.equal(scriptInvocation("pnpm", "lint"), "pnpm lint");
  assert.equal(scriptInvocation("yarn", "lint"), "yarn lint");
  assert.equal(scriptInvocation("bun", "lint"), "bun run lint");
});
