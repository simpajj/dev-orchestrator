import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdInit, initInvocationError } from "../src/commands/init.ts";
import { configPath, loadConfig, saveConfig, type Config } from "../src/lib/config.ts";
import {
  buildEnvChecks,
  missingRequired,
  nodeVersionSupported,
  renderEnvironmentReport,
  type EnvironmentProbe,
} from "../src/lib/init/environment.ts";
import {
  DEFAULT_INIT_CLONE_DIRS,
  defaultInitAnswers,
  isSecretRef,
  mergeInitConfig,
  normalizeCloneDirs,
  parseCloneDirsAnswer,
  type InitAnswers,
} from "../src/lib/init/config.ts";

const OK_PROBE: EnvironmentProbe = {
  nodeVersion: "26.6.6",
  gitVersion: "git version 2.50.1",
  pi: { status: "ok", version: "1.9.0" },
  rexAvailable: true,
  tmuxAvailable: true,
  openRouterEnv: true,
  openRouterStored: false,
  ghVersion: "gh version 2.62.0",
  opVersion: "2.30.0",
  typescriptLanguageServer: true,
  faderGhToken: false,
  faderLinearApiKey: false,
};

const MISSING_PROBE: EnvironmentProbe = {
  nodeVersion: "26.6.6",
  gitVersion: "git version 2.50.1",
  pi: { status: "missing" },
  rexAvailable: false,
  tmuxAvailable: false,
  openRouterEnv: false,
  openRouterStored: false,
  typescriptLanguageServer: false,
  faderGhToken: false,
  faderLinearApiKey: false,
};

const BASE_ANSWERS: InitAnswers = {
  defaultModel: "new/model",
  defaultThinking: "low",
  terminalBackend: "tmux",
  credentialMode: "skip",
  cloneDirs: ["node_modules"],
};

function withStateRoot<T>(fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "fader-init-test-"));
  const previous = process.env.FADER_STATE_ROOT;
  process.env.FADER_STATE_ROOT = root;
  try {
    return fn(root);
  } finally {
    if (previous === undefined) delete process.env.FADER_STATE_ROOT;
    else process.env.FADER_STATE_ROOT = previous;
    rmSync(root, { recursive: true, force: true });
  }
}

async function withStateRootAsync<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "fader-init-test-"));
  const previous = process.env.FADER_STATE_ROOT;
  process.env.FADER_STATE_ROOT = root;
  try {
    return await fn(root);
  } finally {
    if (previous === undefined) delete process.env.FADER_STATE_ROOT;
    else process.env.FADER_STATE_ROOT = previous;
    rmSync(root, { recursive: true, force: true });
  }
}

async function withoutConsole<T>(fn: () => Promise<T>): Promise<T> {
  const log = console.log;
  const error = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("init environment: required and optional checks, install commands", () => {
  assert.equal(nodeVersionSupported("26.6.6"), true);
  assert.equal(nodeVersionSupported("v26.1.0"), true);
  assert.equal(nodeVersionSupported("25.9.0"), false);

  const checks = buildEnvChecks(MISSING_PROBE);
  const keys = checks.map((check) => check.key);
  for (const key of [
    "node",
    "git",
    "pi",
    "terminal",
    "openrouter",
    "gh",
    "op",
    "tls",
    "fader-gh-token",
    "fader-linear-key",
  ]) {
    assert.ok(keys.includes(key), `missing environment check: ${key}`);
  }

  const report = renderEnvironmentReport(checks);
  assert.match(report, /Environment/);
  assert.match(report, /Missing required — install, then re-run fader init:/);
  assert.match(report, /npm install -g --ignore-scripts @earendil-works\/pi-coding-agent/);
  assert.match(report, /brew install tmux/);
  assert.match(report, /export OPENROUTER_API_KEY=/);
  // optional tools are reported but never block init
  assert.deepEqual(
    missingRequired(checks).map((check) => check.key),
    ["pi", "terminal", "openrouter"],
  );
  for (const line of report.split("\n")) {
    assert.ok(line.length <= 80, `environment line exceeds 80: ${JSON.stringify(line)}`);
  }
});

test("init environment: compatible and out-of-range pi, optional tools missing", () => {
  const ok = buildEnvChecks(OK_PROBE);
  assert.equal(ok.find((check) => check.key === "pi")?.status, "ok");
  assert.deepEqual(missingRequired(ok), []);
  const report = renderEnvironmentReport(ok);
  assert.doesNotMatch(report, /Missing required/);

  const outOfRange = buildEnvChecks({
    ...OK_PROBE,
    pi: { status: "out_of_range", version: "2.1.0" },
  });
  assert.equal(
    outOfRange.find((check) => check.key === "pi")?.status,
    "warn",
    "an installed-but-untested pi is a warning, not a missing required tool",
  );
  assert.doesNotMatch(renderEnvironmentReport(outOfRange), /Missing required/);
});

test("init merge: preserves existing unrelated config while applying answers", () => {
  const existing: Partial<Config> = {
    defaultModel: "old/model",
    defaultThinking: "high",
    notify: false,
    profiles: {
      "bug-fix": {
        repos: ["~/projects/core"],
        prompt: "Fix the bug.",
        closing: "pr",
      },
    },
    sandbox: {
      allowedHosts: ["api.example.com", "registry.npmjs.org"],
      toolGrants: {
        gh: true,
        linear: true,
        onePasswordSigning: true,
        ghToken: "op://Dev/GitHub/old-pat",
        linearToken: "op://Dev/Linear/old-key",
      },
    },
    prompts: {
      commit: "Custom commit rules.",
      riskAddendum: "Billing changes require review.",
    },
    execution: {
      monitoring: { enabled: false },
      limits: { maxEstimatedCostUsd: 12 },
    },
    worktree: { cloneDirs: [".next"] },
  };
  const before = structuredClone(existing);

  const next = mergeInitConfig(existing, {
    defaultModel: "new/model",
    defaultThinking: "low",
    terminalBackend: "tmux",
    credentialMode: "1password",
    ghToken: "op://Dev/GitHub/new-pat",
    linearToken: "op://Dev/Linear/new-key",
    onePasswordSigning: false,
    cloneDirs: ["node_modules", ".next"],
  });

  // answers applied
  assert.equal(next.defaultModel, "new/model");
  assert.equal(next.defaultThinking, "low");
  assert.equal(next.terminal?.backend, "tmux");
  assert.deepEqual(next.worktree?.cloneDirs, ["node_modules", ".next"]);
  assert.equal(next.sandbox?.toolGrants?.ghToken, "op://Dev/GitHub/new-pat");
  assert.equal(next.sandbox?.toolGrants?.linearToken, "op://Dev/Linear/new-key");
  assert.equal(next.sandbox?.toolGrants?.onePasswordSigning, false);

  // everything else is preserved
  assert.deepEqual(next.profiles, existing.profiles);
  assert.deepEqual(next.sandbox?.allowedHosts, [
    "api.example.com",
    "registry.npmjs.org",
  ]);
  assert.deepEqual(next.prompts, existing.prompts);
  assert.deepEqual(next.execution, existing.execution);
  assert.equal(next.notify, false);
  assert.deepEqual(existing, before, "the existing config object must not be mutated");
});

test("init merge: literal secrets are rejected; env mode stores no refs", () => {
  assert.equal(isSecretRef("op://Dev/GitHub/pat"), true);
  assert.equal(isSecretRef("ghp_literal"), false);
  assert.throws(
    () =>
      mergeInitConfig({}, {
        ...BASE_ANSWERS,
        credentialMode: "1password",
        ghToken: "ghp_literal",
        linearToken: "op://Dev/Linear/key",
      }),
    /must be a 1Password op:\/\/ reference/,
  );

  const envMode = mergeInitConfig(
    {
      sandbox: {
        allowedHosts: ["api.example.com"],
        toolGrants: {
          ghToken: "op://Dev/GitHub/old",
          linearToken: "op://Dev/Linear/old",
        },
      },
    },
    { ...BASE_ANSWERS, credentialMode: "env" },
  );
  assert.equal(envMode.sandbox?.toolGrants?.ghToken, undefined);
  assert.equal(envMode.sandbox?.toolGrants?.linearToken, undefined);
  assert.deepEqual(envMode.sandbox?.allowedHosts, ["api.example.com"]);

  const localOnly = mergeInitConfig({}, {
    ...BASE_ANSWERS,
    credentialMode: "skip",
  });
  assert.equal(localOnly.sandbox?.toolGrants?.ghToken, undefined);
  assert.equal(localOnly.sandbox?.toolGrants?.linearToken, undefined);
});

test("init merge: clone dirs are normalized and confined to the repo", () => {
  assert.deepEqual(parseCloneDirsAnswer("node_modules, .next"), [
    "node_modules",
    ".next",
  ]);
  assert.deepEqual(parseCloneDirsAnswer("none"), []);
  assert.deepEqual(normalizeCloneDirs(["node_modules", "./node_modules"]), [
    "node_modules",
  ]);
  assert.throws(() => parseCloneDirsAnswer("/tmp/outside"), /inside the repo/);
  assert.throws(() => parseCloneDirsAnswer("../outside"), /inside the repo/);
});

test("init defaults: pre-fill from the existing config without changing it", () => {
  const answers = defaultInitAnswers({
    defaultModel: "existing/model",
    defaultThinking: "medium",
    terminal: { backend: "rex" },
    sandbox: {
      toolGrants: {
        ghToken: "op://Dev/GitHub/pat",
        onePasswordSigning: false,
      },
    },
    worktree: { cloneDirs: [".next"] },
  });
  assert.equal(answers.defaultModel, "existing/model");
  assert.equal(answers.defaultThinking, "medium");
  assert.equal(answers.terminalBackend, "rex");
  assert.equal(answers.credentialMode, "1password");
  assert.equal(answers.ghToken, "op://Dev/GitHub/pat");
  assert.equal(answers.onePasswordSigning, false);
  assert.deepEqual(answers.cloneDirs, [".next"]);

  const fresh = defaultInitAnswers({});
  assert.deepEqual(fresh.cloneDirs, DEFAULT_INIT_CLONE_DIRS);
  assert.equal(fresh.terminalBackend, "auto");
  assert.equal(fresh.credentialMode, "skip");
});

test("init non-TTY guard: refuses cleanly without --yes", async () => {
  assert.match(initInvocationError(false, false) ?? "", /--yes/);
  assert.equal(initInvocationError(true, false), undefined);
  assert.equal(initInvocationError(false, true), undefined);

  await assert.rejects(
    cmdInit(
      { yes: false },
      {
        isTTY: () => false,
        probeEnvironment: async () => {
          throw new Error("must not probe after refusing");
        },
      },
    ),
    /fader init needs an interactive terminal.*--yes/,
  );
});

test("init --yes: writes defaults atomically with mode 0600 and no secrets", async () => {
  await withStateRootAsync(async (root) => {
    await withoutConsole(async () => {
      await cmdInit(
        { yes: true },
        {
          isTTY: () => false,
          probeEnvironment: async () => OK_PROBE,
          caTrustStatus: async () => ({ installed: true }),
          runDoctor: async () => {},
        },
      );
    });

    const path = configPath();
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const cfg = loadConfig();
    assert.equal(cfg.defaultModel, "z-ai/glm-5.3-flash");
    assert.equal(cfg.defaultThinking, "max");
    assert.equal(cfg.terminal?.backend, "auto");
    assert.deepEqual(cfg.worktree?.cloneDirs, DEFAULT_INIT_CLONE_DIRS);
    assert.equal(cfg.sandbox?.toolGrants?.ghToken, undefined);
    assert.ok(path.startsWith(root));
    assert.doesNotMatch(readFileSync(path, "utf8"), /sk-or-|ghp_|lin_api_/);
  });
});

test("init --yes: merges into an existing config and keeps profiles/execution", async () => {
  await withStateRootAsync(async () => {
    const existing: Config = {
      defaultModel: "existing/model",
      defaultThinking: "high",
      notify: false,
      profiles: {
        "bug-fix": { prompt: "Fix it.", closing: "pr" },
      },
      sandbox: {
        allowedHosts: ["api.example.com"],
        toolGrants: {
          gh: true,
          linear: true,
          ghToken: "op://Dev/GitHub/pat",
          linearToken: "op://Dev/Linear/key",
        },
      },
      prompts: { riskAddendum: "Billing changes require review." },
      execution: { monitoring: { enabled: false } },
      worktree: { cloneDirs: [".next"] },
    };
    saveConfig(existing);

    await withoutConsole(async () => {
      await cmdInit(
        { yes: true },
        {
          isTTY: () => false,
          probeEnvironment: async () => OK_PROBE,
          caTrustStatus: async () => ({ installed: false }),
          runDoctor: async () => {},
        },
      );
    });

    const cfg = loadConfig();
    assert.equal(cfg.defaultModel, "existing/model");
    assert.deepEqual(cfg.profiles, existing.profiles);
    assert.deepEqual(cfg.sandbox?.allowedHosts, ["api.example.com"]);
    assert.deepEqual(cfg.prompts, existing.prompts);
    assert.deepEqual(cfg.execution, existing.execution);
    assert.deepEqual(cfg.worktree?.cloneDirs, [".next"]);
    assert.equal(cfg.sandbox?.toolGrants?.ghToken, "op://Dev/GitHub/pat");
  });
});
