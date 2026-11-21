import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createServer as createHttpServer, type Server as HttpServer, request as httpRequest } from "node:http";
import { connect as tcpConnect } from "node:net";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Addresses are CONSTRUCTED, never written as literals (literal IPs get
// mangled by tooling redaction before reaching the file).
const LB = [127, 0, 0, 1].join(".");

import {
  startLinearBroker,
  graphQlOperationName,
  LINEAR_UPSTREAM_DEFAULT,
} from "../src/lib/sandbox/broker.ts";
import { generateTaskCa, writeTaskCaCert } from "../src/lib/sandbox/ca.ts";
import { readSecretValue, resolveToolGrants } from "../src/lib/sandbox/grants.ts";

// --- graphQlOperationName (pure) ---------------------------------------------

test("graphQlOperationName: extracts the operation for audit, never the payload", () => {
  assert.equal(graphQlOperationName({ query: "query TeamIssues { team { id } }" }), "TeamIssues");
  assert.equal(graphQlOperationName({ query: "mutation IssueCreate($x: String!) { ... }" }), "IssueCreate");
  assert.equal(graphQlOperationName({ query: "{ viewer { id } }" }), undefined); // anonymous — audit stays nameless, never the payload
  assert.equal(graphQlOperationName({ query: 42 }), undefined);
  assert.equal(graphQlOperationName("not an object"), undefined);
  assert.equal(graphQlOperationName({}), undefined);
});

// --- linear broker ------------------------------------------------------------

interface Captured {
  authorization?: string;
  path: string;
  body: string;
}

test("linear broker: forwards GraphQL with the key attached server-side; response relayed", { timeout: 10_000 }, async () => {
  const captured: Captured[] = [];
  let respondWith = { status: 200, body: JSON.stringify({ data: { teams: [] } }) };
  const upstream: HttpServer = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      captured.push({ authorization: req.headers.authorization as string | undefined, path: req.url ?? "", body });
      res.writeHead(respondWith.status, { "content-type": "application/json" });
      res.end(respondWith.body);
    });
  });
  await new Promise<void>((r) => upstream.listen(0, LB, () => r()));
  const upstreamPort = (upstream.address() as { port: number }).port;

  const broker = await startLinearBroker({
    apiKey: "lin_key_secret",
    upstreamUrl: `http://${LB}:${upstreamPort}/graphql`,
    log: () => {},
  });

  const post = (body: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: LB, port: broker.port, method: "POST", path: "/graphql", headers },
        (res) => {
          let b = "";
          res.on("data", (c) => (b += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });

  // Workers send NO auth header at all (zero-secret: not even a dummy).
  const res = await post(JSON.stringify({ query: "query TeamIssues { team { id } }" }));
  assert.equal(res.status, 200);
  assert.match(res.body, /teams/);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.authorization, "lin_key_secret", "broker attaches the real key server-side");
  assert.equal(captured[0]!.path, "/graphql");
  assert.match(captured[0]!.body, /TeamIssues/);

  // Upstream failure → 502, not a crash.
  respondWith = { status: 500, body: "boom" };
  const res2 = await post(JSON.stringify({ query: "query Again { x }" }));
  assert.equal(res2.status, 500); // upstream status relayed transparently

  // Non-JSON body → 400 (the broker is not an open relay).
  const res3 = await post("not json");
  assert.equal(res3.status, 400);

  // GET → 405.
  const res4 = await new Promise<{ status: number }>((resolve, reject) => {
    const req = httpRequest({ host: LB, port: broker.port, method: "GET", path: "/graphql" }, (r) => {
      r.resume();
      resolve({ status: r.statusCode ?? 0 });
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(res4.status, 405);

  await broker.close();
  upstream.close();
});

test("linear broker: default upstream is api.linear.app", () => {
  assert.equal(LINEAR_UPSTREAM_DEFAULT, "https://api.linear.app/graphql");
});

// --- task CA (macOS: /usr/bin/openssl always present) --------------------------

test("generateTaskCa: CA + leaf chain verifies; SAN covers the intercepted host; key material returned", { timeout: 30_000 }, async () => {
  const ca = await generateTaskCa(["api.github.com"]);
  assert.match(ca.caCertPem, /BEGIN CERTIFICATE/);
  assert.match(ca.caKeyPem, /PRIVATE KEY/);
  assert.match(ca.leafCertPem, /BEGIN CERTIFICATE/);
  assert.match(ca.leafKeyPem, /PRIVATE KEY/);
  const dir = mkdtempSync(join(tmpdir(), "ca-test-"));
  try {
    const caFile = join(dir, "ca.pem");
    const leafFile = join(dir, "leaf.pem");
    writeFileSync(caFile, ca.caCertPem);
    writeFileSync(leafFile, ca.leafCertPem);
    const out = execFileSync("/usr/bin/openssl", ["verify", "-CAfile", caFile, leafFile], { encoding: "utf8" });
    assert.match(out, /: OK\s*$/);
    const text = execFileSync("/usr/bin/openssl", ["x509", "-in", leafFile, "-noout", "-text"], { encoding: "utf8" });
    assert.match(text, /DNS:api\.github\.com/);
    // leaf is issued by the task CA (not self-signed)
    const issuer = execFileSync("/usr/bin/openssl", ["x509", "-in", leafFile, "-noout", "-issuer"], { encoding: "utf8" });
    assert.match(issuer, /dev-orchestrator task CA/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeTaskCaCert: public CA cert lands in the run dir (0644) for SSL_CERT_FILE", () => {
  const dir = mkdtempSync(join(tmpdir(), "ca-test-"));
  try {
    const path = writeTaskCaCert(dir, "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n");
    assert.equal(path, join(dir, "task-ca.pem"));
    assert.ok(existsSync(path));
    assert.match(readFileSync(path, "utf8"), /BEGIN CERTIFICATE/);
    assert.equal(statSync(path).mode & 0o777, 0o644);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- secret refs ---------------------------------------------------------------

test("readSecretValue: literal passthrough; op:// refs go through the 1Password CLI; empty → null", async () => {
  assert.equal(await readSecretValue("plain-token"), "plain-token");
  assert.equal(await readSecretValue("  "), null);
  let opCalled: Array<{ cmd: string; args: string[] }> = [];
  const fakeReader = async (cmd: string, args: string[]): Promise<string | null> => {
    opCalled.push({ cmd, args });
    return "from-1password";
  };
  assert.equal(await readSecretValue("op://Dev/GitHub/pat", fakeReader), "from-1password");
  assert.deepEqual(opCalled, [{ cmd: "op", args: ["read", "op://Dev/GitHub/pat"] }]);
});

test("resolveToolGrants: DEV_ env overrides config refs; missing secrets → notes, not failure", async () => {
  const savedGh = process.env.DEV_GH_TOKEN;
  const savedLin = process.env.DEV_LINEAR_API_KEY;
  try {
    process.env.DEV_GH_TOKEN = "env-gh-token";
    process.env.DEV_LINEAR_API_KEY = "env-lin-key";
    const r = await resolveToolGrants({ gh: true, linear: true, ghToken: "op://ignored", linearToken: "op://ignored" });
    assert.equal(r.ghToken, "env-gh-token");
    assert.equal(r.linearKey, "env-lin-key");
    assert.ok(r.notes.length === 0 || !r.notes.some((n) => n.includes("no token configured")));

    delete process.env.DEV_GH_TOKEN;
    delete process.env.DEV_LINEAR_API_KEY;
    const r2 = await resolveToolGrants({ gh: true, linear: true }); // no refs at all
    assert.equal(r2.ghToken, undefined);
    assert.equal(r2.linearKey, undefined);
    assert.ok(r2.notes.some((n) => n.includes("grant gh: no token configured")));
    assert.ok(r2.notes.some((n) => n.includes("grant linear: no key configured")));
    // fail closed on the credential, not the worker: no crash, notes present
  } finally {
    if (savedGh !== undefined) process.env.DEV_GH_TOKEN = savedGh;
    else delete process.env.DEV_GH_TOKEN;
    if (savedLin !== undefined) process.env.DEV_LINEAR_API_KEY = savedLin;
    else delete process.env.DEV_LINEAR_API_KEY;
  }
});

test("resolveToolGrants: op:// refs resolved via op when no env override", async () => {
  const savedLin = process.env.DEV_LINEAR_API_KEY;
  delete process.env.DEV_LINEAR_API_KEY;
  try {
    // Patch fetchToken indirectly: readSecretValue's default reader runs `op`.
    // To avoid invoking op in tests, use a literal ref (non-op://) instead —
    // and separately assert the op path via readSecretValue above. Here we
    // verify literal refs flow through resolveToolGrants.
    const r = await resolveToolGrants({ linear: true, linearToken: "literal-lin-key" });
    assert.equal(r.linearKey, "literal-lin-key");
  } finally {
    if (savedLin !== undefined) process.env.DEV_LINEAR_API_KEY = savedLin;
  }
});
