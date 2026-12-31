import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig, addAllowedHost, configPath } from "../src/lib/config.ts";

test("config: save and load round-trips", () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-config-"));
  process.env.FADER_STATE_ROOT = dir;
  try {
    saveConfig({ defaultModel: "x", defaultThinking: "y", sandbox: { allowedHosts: ["a.test"] } });
    const cfg = loadConfig();
    assert.equal(cfg.defaultModel, "x");
    assert.deepEqual(cfg.sandbox?.allowedHosts, ["a.test"]);
    assert.ok(readFileSync(configPath(), "utf8").includes("a.test"));
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: addAllowedHost appends uniquely and canonicalizes", () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-config-"));
  process.env.FADER_STATE_ROOT = dir;
  try {
    addAllowedHost("api.example.com");
    addAllowedHost("API.EXAMPLE.COM."); // duplicate via case + trailing dot
    addAllowedHost("other.example.com");
    const cfg = loadConfig();
    assert.deepEqual(cfg.sandbox?.allowedHosts, ["api.example.com", "other.example.com"]);
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(dir, { recursive: true, force: true });
  }
});
