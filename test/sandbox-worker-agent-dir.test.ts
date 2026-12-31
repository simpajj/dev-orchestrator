import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedWorkerAgentDir } from "../src/lib/sandbox/launch.ts";

function withFixture(fn: (host: string, runDir: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "fader-seed-"));
  try {
    const host = join(root, "host");
    mkdirSync(host, { recursive: true });
    fn(host, join(root, "run"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("worker agent dir: copies the host credential and model catalog", () => {
  withFixture((host, runDir) => {
    writeFileSync(join(host, "auth.json"), '{"openrouter":{"type":"api_key","key":"k"}}');
    writeFileSync(
      join(host, "models-store.json"),
      '{"openrouter":{"models":[{"id":"deepseek/deepseek-v4.1-flash-1214"}]}}',
    );

    seedWorkerAgentDir(runDir, host);

    const agent = join(runDir, "pi-agent");
    assert.equal(readFileSync(join(agent, "auth.json"), "utf8"), readFileSync(join(host, "auth.json"), "utf8"));
    assert.equal(
      readFileSync(join(agent, "models-store.json"), "utf8"),
      readFileSync(join(host, "models-store.json"), "utf8"),
    );
    // Both hold credentials/account state: worker-private.
    assert.equal(statSync(join(agent, "auth.json")).mode & 0o777, 0o600);
    assert.equal(statSync(join(agent, "models-store.json")).mode & 0o777, 0o600);
  });
});

test("worker agent dir: keeps its credential but refreshes the catalog", () => {
  withFixture((host, runDir) => {
    const agent = join(runDir, "pi-agent");
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "auth.json"), "run-key");
    writeFileSync(join(host, "auth.json"), "host-key");
    writeFileSync(join(host, "models-store.json"), "old");

    seedWorkerAgentDir(runDir, host);
    assert.equal(readFileSync(join(agent, "auth.json"), "utf8"), "run-key");
    assert.equal(readFileSync(join(agent, "models-store.json"), "utf8"), "old");

    writeFileSync(join(host, "models-store.json"), "new");
    seedWorkerAgentDir(runDir, host);
    assert.equal(readFileSync(join(agent, "models-store.json"), "utf8"), "new");
  });
});

test("worker agent dir: no host catalog falls back to the bundled catalog", () => {
  withFixture((host, runDir) => {
    writeFileSync(join(host, "auth.json"), "host-key");

    seedWorkerAgentDir(runDir, host);

    const agent = join(runDir, "pi-agent");
    assert.equal(readFileSync(join(agent, "auth.json"), "utf8"), "host-key");
    assert.throws(() => readFileSync(join(agent, "models-store.json"), "utf8"));
  });
});

test("worker agent dir: seeds routing/compat overrides but strips endpoints and keys", () => {
  withFixture((host, runDir) => {
    writeFileSync(
      join(host, "models.json"),
      JSON.stringify({
        $schema: "https://pi.dev/schemas/models.schema.json",
        providers: {
          openrouter: {
            compat: { openRouterRouting: { ignore: ["particle-ai"] } },
            modelOverrides: {
              "deepseek/deepseek-v4.1-flash-1214": {
                compat: { openRouterRouting: { ignore: ["particle-ai"] } },
                headers: { "X-Api-Key": "!op read op://secret" },
              },
            },
            apiKey: "!op read op://secret",
            baseUrl: "https://us.openrouter.ai/api/v1",
            headers: { "X-Secret": "$TOKEN" },
          },
          private: {
            baseUrl: "http://127.0.0.1:8080/v1",
            apiKey: "sk-local",
            models: [{ id: "local-model", baseUrl: "http://127.0.0.1:8081/v1" }],
          },
        },
      }),
    );

    seedWorkerAgentDir(runDir, host);

    const seeded = JSON.parse(readFileSync(join(runDir, "pi-agent", "models.json"), "utf8"));
    assert.deepEqual(seeded.providers, {
      openrouter: {
        compat: { openRouterRouting: { ignore: ["particle-ai"] } },
        modelOverrides: {
          "deepseek/deepseek-v4.1-flash-1214": {
            compat: { openRouterRouting: { ignore: ["particle-ai"] } },
          },
        },
      },
    });
    assert.equal(statSync(join(runDir, "pi-agent", "models.json")).mode & 0o777, 0o600);
  });
});

test("worker agent dir: refreshes seeded overrides and skips an invalid host file", () => {
  withFixture((host, runDir) => {
    writeFileSync(
      join(host, "models.json"),
      JSON.stringify({ providers: { openrouter: { compat: { openRouterRouting: { ignore: ["a"] } } } } }),
    );
    seedWorkerAgentDir(runDir, host);
    assert.match(readFileSync(join(runDir, "pi-agent", "models.json"), "utf8"), /"a"/);

    writeFileSync(
      join(host, "models.json"),
      JSON.stringify({ providers: { openrouter: { compat: { openRouterRouting: { ignore: ["b"] } } } } }),
    );
    seedWorkerAgentDir(runDir, host);
    assert.match(readFileSync(join(runDir, "pi-agent", "models.json"), "utf8"), /"b"/);

    writeFileSync(join(host, "models.json"), "{not json");
    rmSync(join(runDir, "pi-agent", "models.json"));
    seedWorkerAgentDir(runDir, host);
    assert.throws(() => readFileSync(join(runDir, "pi-agent", "models.json"), "utf8"));
  });
});

test("worker agent dir: no shareable host config writes no models.json", () => {
  withFixture((host, runDir) => {
    writeFileSync(
      join(host, "models.json"),
      JSON.stringify({ providers: { private: { baseUrl: "http://127.0.0.1:8080/v1", apiKey: "sk" } } }),
    );

    seedWorkerAgentDir(runDir, host);

    assert.throws(() => readFileSync(join(runDir, "pi-agent", "models.json"), "utf8"));
  });
});
