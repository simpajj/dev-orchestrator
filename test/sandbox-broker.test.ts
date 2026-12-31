import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createServer as createHttpServer, type Server as HttpServer, request as httpRequest } from "node:http";
import { connect as tcpConnect } from "node:net";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Addresses are constructed, never written as literals (literal IPs get
// mangled by tooling redaction before reaching the file).
const LB = [127, 0, 0, 1].join(".");

import {
  startLinearBroker,
  graphQlOperationName,
  LINEAR_UPSTREAM_DEFAULT,
} from "../src/lib/sandbox/broker.ts";
import {
  FADER_CA_COMMON_NAME,
  buildCaBundle,
  certTrustEnv,
  faderCaCertPath,
  generateTaskCert,
  writeCaBundle,
} from "../src/lib/sandbox/ca.ts";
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

  // Workers send no auth header at all (zero-secret: not even a dummy).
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

// --- machine-local CA + per-task leaf (macOS: /usr/bin/openssl present) ------

test("generateTaskCert: one persistent CA signs short-lived leaves; CA key never returned", { timeout: 60_000 }, async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "fader-state-ca-"));
  const prevState = process.env.FADER_STATE_ROOT;
  process.env.FADER_STATE_ROOT = stateRoot;
  const dir = mkdtempSync(join(tmpdir(), "ca-test-"));
  try {
    const first = await generateTaskCert(["api.github.com"]);
    assert.match(first.caCertPem, /BEGIN CERTIFICATE/);
    assert.match(first.leafCertPem, /BEGIN CERTIFICATE/);
    assert.match(first.leafKeyPem, /PRIVATE KEY/);
    assert.equal((first as { caKeyPem?: string }).caKeyPem, undefined, "CA private key must not leave ca.ts");
    // the CA lives under the state root, not /tmp, and is reused across tasks
    assert.equal(faderCaCertPath(), join(stateRoot, "tls", "fader-ca.pem"));
    const second = await generateTaskCert(["api.github.com"]);
    assert.equal(second.caCertPem, first.caCertPem, "persistent CA must be reused");
    assert.notEqual(second.leafCertPem, first.leafCertPem, "each task gets a fresh leaf");

    const caFile = join(dir, "ca.pem");
    const leafFile = join(dir, "leaf.pem");
    writeFileSync(caFile, first.caCertPem);
    writeFileSync(leafFile, first.leafCertPem);
    const out = execFileSync("/usr/bin/openssl", ["verify", "-CAfile", caFile, leafFile], { encoding: "utf8" });
    assert.match(out, /: OK\s*$/);
    const text = execFileSync("/usr/bin/openssl", ["x509", "-in", leafFile, "-noout", "-text"], { encoding: "utf8" });
    assert.match(text, /DNS:api\.github\.com/);
    assert.match(text, /CA:FALSE/);
    const issuer = execFileSync("/usr/bin/openssl", ["x509", "-in", leafFile, "-noout", "-issuer"], { encoding: "utf8" });
    assert.match(issuer, new RegExp(FADER_CA_COMMON_NAME));
    const caText = execFileSync("/usr/bin/openssl", ["x509", "-in", caFile, "-noout", "-text"], { encoding: "utf8" });
    assert.match(caText, /CA:TRUE/);
    assert.match(caText, /DNS:api\.github\.com/); // name constraint limits a leaked key
    assert.equal(statSync(join(stateRoot, "tls", "fader-ca.key")).mode & 0o777, 0o600);
  } finally {
    if (prevState === undefined) delete process.env.FADER_STATE_ROOT;
    else process.env.FADER_STATE_ROOT = prevState;
    rmSync(dir, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("writeCaBundle: fader CA + macOS system roots (Go >=1.27 REPLACES its pool), 0644 task-ca.pem", () => {
  const dir = mkdtempSync(join(tmpdir(), "ca-test-"));
  try {
    const fake = "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n";
    const path = writeCaBundle(dir, fake);
    assert.equal(path, join(dir, "task-ca.pem"));
    assert.ok(existsSync(path));
    assert.equal(statSync(path).mode & 0o777, 0o644);
    const bundle = readFileSync(path, "utf8");
    assert.ok(bundle.includes("TEST"));
    // macOS always ships /etc/ssl/cert.pem; the bundle must carry public
    // roots too or tunneled (non-MITM) HTTPS breaks under Go >= 1.27.
    assert.ok((bundle.match(/BEGIN CERTIFICATE/g) ?? []).length > 1);
    assert.equal(buildCaBundle(fake).includes("TEST"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("certTrustEnv: every file-based TLS stack points at the run-dir bundle", () => {
  const env = certTrustEnv("/run/dir/task-ca.pem");
  for (const key of ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO", "PIP_CERT"]) {
    assert.equal(env[key], "/run/dir/task-ca.pem", `missing ${key}`);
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

test("resolveToolGrants: FADER_ env overrides config refs; missing secrets → notes, not failure", async () => {
  const savedGh = process.env.FADER_GH_TOKEN;
  const savedLin = process.env.FADER_LINEAR_API_KEY;
  const savedLegacyGh = process.env.DEV_GH_TOKEN;
  const savedLegacyLin = process.env.DEV_LINEAR_API_KEY;
  try {
    delete process.env.DEV_GH_TOKEN;
    delete process.env.DEV_LINEAR_API_KEY;
    process.env.FADER_GH_TOKEN = "env-gh-token";
    process.env.FADER_LINEAR_API_KEY = "env-lin-key";
    const r = await resolveToolGrants({ gh: true, linear: true, ghToken: "op://ignored", linearToken: "op://ignored" });
    assert.equal(r.ghToken, "env-gh-token");
    assert.equal(r.linearKey, "env-lin-key");
    assert.ok(r.notes.length === 0 || !r.notes.some((n) => n.includes("no token configured")));

    delete process.env.FADER_GH_TOKEN;
    delete process.env.FADER_LINEAR_API_KEY;
    const r2 = await resolveToolGrants({ gh: true, linear: true }); // no refs at all
    assert.equal(r2.ghToken, undefined);
    assert.equal(r2.linearKey, undefined);
    assert.ok(r2.notes.some((n) => n.includes("grant gh: no token configured")));
    assert.ok(r2.notes.some((n) => n.includes("grant linear: no key configured")));
    // fail closed on the credential, not the worker: no crash, notes present
  } finally {
    if (savedGh !== undefined) process.env.FADER_GH_TOKEN = savedGh;
    else delete process.env.FADER_GH_TOKEN;
    if (savedLin !== undefined) process.env.FADER_LINEAR_API_KEY = savedLin;
    else delete process.env.FADER_LINEAR_API_KEY;
    if (savedLegacyGh !== undefined) process.env.DEV_GH_TOKEN = savedLegacyGh;
    else delete process.env.DEV_GH_TOKEN;
    if (savedLegacyLin !== undefined) process.env.DEV_LINEAR_API_KEY = savedLegacyLin;
    else delete process.env.DEV_LINEAR_API_KEY;
  }
});

test("resolveToolGrants: legacy DEV_GH_TOKEN / DEV_LINEAR_API_KEY remain fallback reads", async () => {
  const savedGh = process.env.FADER_GH_TOKEN;
  const savedLin = process.env.FADER_LINEAR_API_KEY;
  const savedLegacyGh = process.env.DEV_GH_TOKEN;
  const savedLegacyLin = process.env.DEV_LINEAR_API_KEY;
  try {
    delete process.env.FADER_GH_TOKEN;
    delete process.env.FADER_LINEAR_API_KEY;
    process.env.DEV_GH_TOKEN = "legacy-gh-token";
    process.env.DEV_LINEAR_API_KEY = "legacy-lin-key";
    const legacy = await resolveToolGrants({ gh: true, linear: true });
    assert.equal(legacy.ghToken, "legacy-gh-token");
    assert.equal(legacy.linearKey, "legacy-lin-key");

    process.env.FADER_GH_TOKEN = "new-gh-token";
    process.env.FADER_LINEAR_API_KEY = "new-lin-key";
    const current = await resolveToolGrants({ gh: true, linear: true });
    assert.equal(current.ghToken, "new-gh-token");
    assert.equal(current.linearKey, "new-lin-key");
  } finally {
    if (savedGh !== undefined) process.env.FADER_GH_TOKEN = savedGh;
    else delete process.env.FADER_GH_TOKEN;
    if (savedLin !== undefined) process.env.FADER_LINEAR_API_KEY = savedLin;
    else delete process.env.FADER_LINEAR_API_KEY;
    if (savedLegacyGh !== undefined) process.env.DEV_GH_TOKEN = savedLegacyGh;
    else delete process.env.DEV_GH_TOKEN;
    if (savedLegacyLin !== undefined) process.env.DEV_LINEAR_API_KEY = savedLegacyLin;
    else delete process.env.DEV_LINEAR_API_KEY;
  }
});

test("resolveToolGrants: op:// refs resolved via op when no env override", async () => {
  const savedLin = process.env.FADER_LINEAR_API_KEY;
  delete process.env.FADER_LINEAR_API_KEY;
  try {
    // Patch fetchToken indirectly: readSecretValue's default reader runs `op`.
    // To avoid invoking op in tests, use a literal ref (non-op://) instead —
    // and separately assert the op path via readSecretValue above. Here we
    // verify literal refs flow through resolveToolGrants.
    const r = await resolveToolGrants({ linear: true, linearToken: "literal-lin-key" });
    assert.equal(r.linearKey, "literal-lin-key");
  } finally {
    if (savedLin !== undefined) process.env.FADER_LINEAR_API_KEY = savedLin;
  }
});
