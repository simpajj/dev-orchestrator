import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  formatAllowedHostEntry,
  mergeAllowedHosts,
  normalizeAllowedHostEntry,
  resolveProfileAllowedHosts,
  taskAllowedHostPolicy,
  taskAllowedHostPortMap,
} from "../src/lib/sandbox/allowed-hosts.ts";

test("allowed hosts: normalizes host, host:port, trailing dot and full URL", () => {
  assert.deepEqual(normalizeAllowedHostEntry("API.Example.COM."), { host: "api.example.com" });
  assert.deepEqual(normalizeAllowedHostEntry("api.example.com:8080"), {
    host: "api.example.com",
    port: 8080,
  });
  assert.deepEqual(normalizeAllowedHostEntry("https://API.Example.COM:8443/a/b?q=1"), {
    host: "api.example.com",
    port: 8443,
  });
  assert.equal(
    formatAllowedHostEntry(normalizeAllowedHostEntry("https://api.example.com:8443/x")),
    "api.example.com:8443",
  );
});

test("allowed hosts: rejects wildcards, malformed hosts, credentials and bad ports", () => {
  for (const bad of [
    "*.example.com",
    "api.*.example.com",
    "not a host",
    "example.com/path",
    "https://user:pass@example.com",
    "http://",
    "example.com:",
    "example.com:0",
    "example.com:65536",
    "example.com:abc",
    "999.999.999.999",
    "ftp://example.com",
  ]) {
    assert.throws(() => normalizeAllowedHostEntry(bad), undefined, bad);
  }
});

test("allowed hosts: profile interpolation normalizes and dedupes entries", () => {
  const hosts = resolveProfileAllowedHosts(
    "pentest",
    [
      "API.example.com:{{port}}",
      "https://other.example.com:8443/path",
      "api.example.com:{{port}}",
    ],
    { port: "8080" },
  );
  assert.deepEqual(hosts, ["api.example.com:8080", "other.example.com:8443"]);
});

test("allowed hosts: profile interpolation rejects unknown placeholders and interpolated wildcards", () => {
  assert.throws(
    () => resolveProfileAllowedHosts("pentest", ["api.example.com:{{port}}"], {}),
    /sandbox\.allowedHosts\[0\].*unknown prompt placeholder.*\{\{port\}\}/s,
  );
  assert.throws(
    () => resolveProfileAllowedHosts("pentest", ["{{target}}:8080"], { target: "*.example.com" }),
    /sandbox\.allowedHosts\[0\].*wildcards are not allowed/s,
  );
});

test("allowed hosts: merge is a union and task policy splits hosts from extra ports", () => {
  assert.deepEqual(
    mergeAllowedHosts(["global.example.com", "*.global.test"], ["api.example.com:8080", "global.example.com"]),
    ["global.example.com", "*.global.test", "api.example.com:8080"],
  );
  assert.deepEqual(taskAllowedHostPolicy(["api.example.com:8080", "other.example.com"]), {
    hosts: ["api.example.com", "other.example.com"],
    ports: [8080],
  });
  assert.deepEqual(
    taskAllowedHostPortMap(["api.example.com:8080", "other.example.com", "api.example.com:9090"]),
    { "api.example.com": [8080, 9090] },
  );
});
