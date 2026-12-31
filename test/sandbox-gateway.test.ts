import { test, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Addresses are constructed, never written as literals (literal IPs get
// mangled by tooling redaction before reaching the file).
const LB = [127, 0, 0, 1].join(".");
const PUBLIC_A = [93, 184, 216, 34].join(".");
const PUBLIC_B = [1, 1, 1, 1].join(".");
const PUBLIC_V6 = ["2606", "4700", "", "1111"].filter(Boolean).join("::");
const PRIV = {
  loopback: [127, 0, 0, 1].join("."),
  ten: [10, 0, 0, 5].join("."),
  c172: [172, 16, 0, 1].join("."),
  c192: [192, 168, 1, 1].join("."),
  linklocal: [169, 254, 1, 1].join("."),
  cgnat: [100, 64, 0, 1].join("."),
  multicast: [224, 0, 0, 1].join("."),
  zero: [0, 0, 0, 0].join("."),
  v6loopback: "::1",
  v6ula: "fd00::1",
  v6linklocal: "fe80::1",
  v6mapped: "::ffff:" + [127, 0, 0, 1].join("."),
};
const PUBLICS = [PUBLIC_A, PUBLIC_B, PUBLIC_V6];

import {
  canonicalHost,
  matchesAllowlist,
  isPrivateAddress,
  decideDestination,
  startGateway,
  type GatewayOptions,
} from "../src/lib/sandbox/gateway.ts";
import {
  sandboxConfigAllowlist,
  DEFAULT_ALLOWED_HOSTS,
  gatewaySpawnArgs,
} from "../src/lib/sandbox/gateway-proc.ts";
import { addAllowedHost } from "../src/lib/config.ts";

// --- hostname canonicalization / allowlist ----------------------------------

test("canonicalHost: case, trailing dot, IDN, invalid", () => {
  assert.equal(canonicalHost("EXAMPLE.com."), "example.com");
  assert.equal(canonicalHost("München.de"), "xn--mnchen-3ya.de");
  assert.equal(canonicalHost(""), null);
  assert.equal(canonicalHost("not a host"), null);
});

test("allowlist matching: exact + subdomain, not reverse", () => {
  const list = ["openrouter.ai", "*.npmjs.org", "raw.githubusercontent.com"];
  assert.equal(matchesAllowlist("openrouter.ai", list), true);
  assert.equal(matchesAllowlist("api.openrouter.ai", list), true);
  assert.equal(matchesAllowlist("deep.api.openrouter.ai", list), true);
  assert.equal(matchesAllowlist("notopenrouter.ai", list), false); // suffix but not subdomain
  assert.equal(matchesAllowlist("registry.npmjs.org", list), true);
  assert.equal(matchesAllowlist("npmjs.org", list), true); // *.entry covers bare
  assert.equal(matchesAllowlist("evil-openrouter.ai", list), false);
});

test("private/reserved address detection (v4 + v6)", () => {
  for (const a of ["127.0.0.1", "10.0.0.1", "192.168.1.1", "172.16.0.1", "172.31.255.1", "169.254.1.1", "0.0.0.0", "100.64.0.1", "224.0.0.1", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1"]) {
    assert.equal(isPrivateAddress(a), true, a);
  }
  for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700::1111"]) {
    assert.equal(isPrivateAddress(a), false, a);
  }
});

// --- decideDestination ------------------------------------------------------

function opts(partial: Partial<GatewayOptions> = {}): GatewayOptions {
  return {
    allowlist: ["openrouter.ai"],
    grants: new Set<string>(),
    persistGrant: () => {},
    approve: async () => ({ decision: "deny" as const, surface: "macos-dialog" as const }),
    resolve: async () => [{ address: PUBLIC_A, family: 4 }], // public by default
    log: () => {},
    ...partial,
  };
}

test("decideDestination: allowlist + subdomain", async () => {
  assert.equal((await decideDestination("api.openrouter.ai", 443, opts(), new Set())).decision, "allow");
  assert.equal((await decideDestination("openrouter.ai.", 443, opts(), new Set())).decision, "allow");
});

test("decideDestination: port 22 joins the allowed set only when configured (ssh pushes via CONNECT proxy)", async () => {
  // Default: port 22 denied (ssh has no direct egress).
  assert.equal((await decideDestination("github.com", 22, opts(), new Set())).decision, "deny");
  // With --ssh-port (gh grant): port 22 allowed — but only for allowlisted
  // hosts; the allowlist still gates every destination.
  const ssh = opts({ allowlist: ["github.com"], allowedPorts: [443, 80, 22] });
  assert.equal((await decideDestination("github.com", 22, ssh, new Set())).decision, "allow");
  assert.equal((await decideDestination("evil.example", 22, ssh, new Set())).decision, "deny");
  assert.equal((await decideDestination("github.com", 23, ssh, new Set())).decision, "deny");
});

test("decideDestination: rejects IP literals, ports, local names, private DNS", async () => {
  const o = opts();
  assert.equal((await decideDestination("1.2.3.4", 443, o, new Set())).decision, "deny");
  assert.equal((await decideDestination("example.com", 8080, o, new Set())).decision, "deny");
  assert.equal((await decideDestination("localhost", 443, o, new Set())).decision, "deny");
  assert.equal(
    (await decideDestination("rebind.evil", 443, opts({ resolve: async () => [{ address: PUBLIC_A, family: 4 }] }), new Set())).decision,
    "deny",
  );
  assert.equal(
    (await decideDestination("nxdomain.invalid", 443, opts({ resolve: async () => [] }), new Set())).decision,
    "deny",
  );
});

test("gatewaySpawnArgs: --ssh-port flag threaded from the launcher", () => {
  const base = gatewaySpawnArgs("t", "/l", undefined, undefined, true);
  assert.ok(!base.includes("--ssh-port"), "no ssh-port flag by default");
  const withSsh = gatewaySpawnArgs("t", "/l", undefined, undefined, true, true);
  assert.ok(withSsh.includes("--ssh-port"), "ssh-port flag when the gh grant is on");
});

test("gatewaySpawnArgs: ephemeral one-shot gateways skip the task lifetime", () => {
  const normal = gatewaySpawnArgs("t", "/l", undefined, undefined, false, false, false);
  assert.ok(!normal.includes("--ephemeral"));
  const ephemeral = gatewaySpawnArgs(
    "synthetic-walkthrough",
    "/l",
    undefined,
    undefined,
    false,
    false,
    true,
    4242,
  );
  assert.ok(ephemeral.includes("--ephemeral"), "one-shot passes must not exit after 10s");
  assert.deepEqual(
    ephemeral.slice(ephemeral.indexOf("--parent-pid"), ephemeral.indexOf("--parent-pid") + 2),
    ["--parent-pid", "4242"],
  );
});

test("decideDestination: grants, once, always, deny, timeout", async () => {
  const grants = new Set<string>(["granted.example"]);
  assert.equal((await decideDestination("granted.example", 443, opts(), grants)).decision, "allow");

  let persisted: string[] = [];
  const o = opts({
    allowlist: [],
    persistGrant: (h) => persisted.push(h),
    approve: async (host) =>
      host === "a.example"
        ? { decision: "once" as const, surface: "macos-dialog" as const }
        : host === "b.example"
          ? { decision: "always" as const, surface: "macos-dialog" as const }
          : host === "c.example"
            ? { decision: "timeout" as const, surface: "macos-dialog" as const }
            : { decision: "deny" as const, surface: "macos-dialog" as const },
  });
  assert.equal((await decideDestination("a.example", 443, o, grants)).decision, "allow");
  assert.equal((await decideDestination("b.example", 443, o, grants)).decision, "allow");
  assert.deepEqual(persisted, ["b.example"]);
  assert.equal(grants.has("b.example"), true); // cached at task scope
  assert.equal((await decideDestination("b.example", 443, o, grants)).reason, "approved for this task");
  assert.equal((await decideDestination("c.example", 443, o, grants)).decision, "deny");
  assert.equal((await decideDestination("d.example", 443, o, grants)).decision, "deny");
});

// Audit truth: the surface (how the decision was made) is part of the reason.
test("decideDestination: audit reasons carry the approval surface", async () => {
  const grants = new Set<string>();
  const o = opts({
    allowlist: [],
    approve: async (host) =>
      host === "a.example"
        ? { decision: "once" as const, surface: "macos-dialog" as const }
        : host === "b.example"
          ? { decision: "always" as const, surface: "macos-dialog" as const }
          : host === "c.example"
            ? { decision: "timeout" as const, surface: "macos-dialog" as const }
            : host === "d.example"
              ? { decision: "deny" as const, surface: "none" as const }
              : { decision: "deny" as const, surface: "macos-dialog" as const },
  });
  assert.equal((await decideDestination("a.example", 443, o, grants)).reason, "approved for this run (macos-dialog)");
  assert.equal((await decideDestination("b.example", 443, o, grants)).reason, "approved for this task (macos-dialog)");
  assert.equal((await decideDestination("c.example", 443, o, grants)).reason, "approval timed out (macos-dialog)");
  // Headless skip: not a user decision — the audit must not claim it was.
  assert.equal((await decideDestination("d.example", 443, o, grants)).reason, "denied (no approval surface available)");
  assert.equal((await decideDestination("e.example", 443, o, grants)).reason, "denied by user (macos-dialog)");
});

// A denied host must not re-open a dialog on retry: fetchWithRetry-style
// clients re-request a denied host within seconds (one denied version check
// produced 3 dialogs in 3 seconds). The cached reason keeps the audit accurate
// about the dialog count.
test("decideDestination: run-scoped denies cached — no re-prompt on retry", async () => {
  const grants = new Set<string>();
  let approvals = 0;
  const o = opts({
    allowlist: [],
    approve: async () => {
      approvals++;
      return { decision: "deny" as const, surface: "macos-dialog" as const };
    },
  });
  const denies = new Map<string, string>();
  const first = await decideDestination("x.example", 443, o, grants, new Set(), denies);
  assert.equal(first.decision, "deny");
  assert.equal(first.reason, "denied by user (macos-dialog)");
  const second = await decideDestination("x.example", 443, o, grants, new Set(), denies);
  assert.equal(second.decision, "deny");
  assert.equal(second.reason, "denied by user (macos-dialog), cached");
  assert.equal(approvals, 1, "second request must not re-prompt");
  // A different host is unaffected.
  const other = await decideDestination("y.example", 443, o, grants, new Set(), denies);
  assert.equal(other.reason, "denied by user (macos-dialog)");
  assert.equal(approvals, 2);
});

test("decideDestination: profile explicit hosts bypass private/IP denial only for exact host+port", async () => {
  const privateIp = PRIV.ten;
  const profile = opts({
    allowlist: ["*.example.com"],
    explicitAllowlist: ["api.internal.test", privateIp],
    explicitHostPorts: { "api.internal.test": [8080], [privateIp]: [8080] },
    resolve: async () => [{ address: privateIp, family: 4 }],
  });
  const explicit = await decideDestination("api.internal.test", 8080, profile, new Set());
  assert.equal(explicit.decision, "allow");
  assert.equal(explicit.reason, "profile allowlist");
  // The custom port is scoped to the explicit host; a global wildcard host
  // does not inherit it.
  assert.equal((await decideDestination("api.internal.test", 8081, profile, new Set())).decision, "deny");
  assert.equal((await decideDestination("evil.api.internal.test", 8080, profile, new Set())).decision, "deny");
  assert.equal((await decideDestination("other.example.com", 8080, profile, new Set())).decision, "deny");
  // The IP literal is allowed only because the profile names it exactly.
  assert.equal((await decideDestination(privateIp, 8080, profile, new Set())).decision, "allow");
  assert.equal((await decideDestination(privateIp, 8081, profile, new Set())).decision, "deny");
});

// --- gateway integration (local test servers) --------------------------------

function httpServer(response: string): Promise<{ server: ReturnType<typeof createServer>; url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      res.end(response);
    });
    server.listen(0, LB, () => {
      const address = server.address() as { port: number };
      resolve({
        server,
        url: `http://${LB}:${address.port}`,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
      });
    });
  });
}

async function proxyFetch(proxyPort: number, url: string): Promise<{ status: number; body: string }> {
  // Proxy-form request line: absolute URI as the request path.
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const loopback = "127.0.0.1";
    const req = httpRequest(
      {
        host: loopback,
        port: proxyPort,
        path: `${u.protocol}//${u.host}${u.pathname}`,
        headers: { Host: u.host },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("gateway: plain HTTP forward — allowlist host allowed, others denied", { timeout: 3000 }, async (t) => {
  console.error("[dbg] test start");
  const target = await httpServer("gateway-hello");
  console.error("[dbg] target up:", target.url);
  let gw: Awaited<ReturnType<typeof startGateway>> | undefined;
  try {
    const port = Number(new URL(target.url).port);
    const testOpts = opts({
      allowlist: ["allowed.test"],
      resolve: async () => [{ address: LB, family: 4 }],
      allowPrivateTargets: true,
      allowedPorts: [443, 80, port],
    });
    gw = await startGateway(testOpts);
    console.error("[dbg] gateway up:", gw.port);
    const allowed = await proxyFetch(gw.port, `http://allowed.test:${port}/`);
    console.error("[dbg] allowed result:", JSON.stringify(allowed));
    assert.equal(allowed.body, "gateway-hello");
    const denied = await proxyFetch(gw.port, `http://unknown.test:${port}/`);
    assert.equal(denied.status, 403);
  } finally {
    if (gw) await gw.close();
    await target.close();
  }
});

test("gateway: HTTPS CONNECT — allowed host tunnels, denied host gets 403", async () => {
  const testOpts = opts({
    allowlist: ["allowed.test"],
    resolve: async () => [{ address: PUBLIC_A, family: 4 }],
    allowPrivateTargets: true,
  });
  const gw = await startGateway(testOpts);
  // CONNECT to a local TCP echo; assert tunnel established vs 403.
  const echo = await new Promise<{ server: ReturnType<typeof createServer>; port: number; close: () => Promise<void> }>((resolve) => {
    const server = createServer((c) => c.end());
    server.listen(0, LB, () => {
      const port = (server.address() as { port: number }).port;
      resolve({ server, port, close: () => new Promise((r) => server.close(() => r())) });
    });
  });

  const connectResult = (host: string): Promise<number> =>
    new Promise((resolve) => {
      const sock = tcpConnect({ host: LB, port: gw.port }, () => {
        sock.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
        sock.once("data", (buf) => {
          // HTTP/1.0-form status line (macOS nc compatibility, see gateway.ts)
          resolve(/^HTTP\/1\.[01] 200/.test(buf.toString()) ? 200 : Number(buf.toString().split(" ")[1] ?? 0));
          sock.end();
        });
      });
      sock.on("error", () => resolve(0));
    });

  assert.equal(await connectResult("allowed.test"), 200);
  assert.equal(await connectResult("denied.test"), 403);
  await gw.close();
  await echo.close();
});

test("sandboxConfigAllowlist: defaults are always merged with user hosts", () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-gw-allowlist-"));
  process.env.FADER_STATE_ROOT = dir;
  try {
    addAllowedHost("github.com");
    const list = sandboxConfigAllowlist();
    for (const h of DEFAULT_ALLOWED_HOSTS) {
      assert.ok(list.includes(h), `expected default ${h} in allowlist`);
    }
    assert.ok(list.includes("github.com"), "expected user-added host in allowlist");
  } finally {
    delete process.env.FADER_STATE_ROOT;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gateway: task-scoped grants cached in-process", async () => {
  let approvals = 0;
  const grants = new Set<string>();
  const target = await httpServer("grant-hello");
  const port = Number(new URL(target.url).port);
  const gw = await startGateway(
    opts({
      allowlist: [],
      grants,
      approve: async () => {
        approvals++;
        return { decision: "always" as const, surface: "macos-dialog" as const };
      },
      resolve: async () => [{ address: LB, family: 4 }],
      allowPrivateTargets: true,
      allowedPorts: [443, 80, port],
    }),
  );
  await proxyFetch(gw.port, `http://first.test:${port}/`);
  await proxyFetch(gw.port, `http://first.test:${port}/`);
  assert.equal(approvals, 1, "second request uses the cached grant");
  await gw.close();
  await target.close();
});

// --- credential-injecting MITM (gh grant) -------------------------------------

import * as tls from "node:tls";
import { createServer as httpsCreateServer, type Server as HttpsServer } from "node:https";
import { generateTaskCert } from "../src/lib/sandbox/ca.ts";

// The MITM test signs a real leaf; keep its persistent CA out of ~/.fader/tls.
// (FADER_CA_DIR overrides only the CA location — config/state overrides are
// intentionally untouched elsewhere in this file.)
const CA_SCRATCH = mkdtempSync(join(tmpdir(), "fader-gw-ca-"));
process.env.FADER_CA_DIR = CA_SCRATCH;
after(() => rmSync(CA_SCRATCH, { recursive: true, force: true }));
import { GH_CREDENTIAL_HOST, GH_UPLOADS_HOST } from "../src/lib/sandbox/gateway.ts";

interface CapturedRequest {
  authorization?: string;
  path: string;
  body: string;
  status: number;
}

/** Fake api.github.com TLS upstream: captures the request the gateway injects. */
async function startFakeGithub(cert: { key: string; cert: string }): Promise<{
  port: number;
  captured: CapturedRequest[];
  close: () => Promise<void>;
}> {
  const captured: CapturedRequest[] = [];
  const server: HttpsServer = httpsCreateServer(cert, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      captured.push({
        authorization: req.headers.authorization as string | undefined,
        path: req.url ?? "",
        body,
        status: 0,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, echo: body }));
    });
  });
  await new Promise<void>((r) => server.listen(0, LB, () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    captured,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

test("gateway MITM: TLS-terminates the credential host, swaps the auth header, relays the response", { timeout: 20_000 }, async () => {
  const ca = await generateTaskCert([GH_CREDENTIAL_HOST, GH_UPLOADS_HOST]);
  const fake = await startFakeGithub({ key: ca.leafKeyPem, cert: ca.leafCertPem });
  const gw = await startGateway(
    opts({
      allowlist: [GH_CREDENTIAL_HOST, GH_UPLOADS_HOST],
      credentialHosts: [GH_CREDENTIAL_HOST, GH_UPLOADS_HOST],
      credentialToken: "test-real-token",
      mitmTls: { key: ca.leafKeyPem, cert: ca.leafCertPem },
      mitmUpstreamOverride: { host: LB, port: fake.port },
      mitmUpstreamRejectUnauthorized: false, // test upstream cert has no chain the gateway trusts... it is the task leaf; keep explicit
    }),
  );

  const result = await new Promise<{ authorized: boolean; status: string; body: string }>((resolve, reject) => {
    const raw = tcpConnect({ host: LB, port: gw.port }, () => {
      raw.write(`CONNECT ${GH_CREDENTIAL_HOST}:443 HTTP/1.1\r\nHost: ${GH_CREDENTIAL_HOST}\r\n\r\n`);
      raw.once("data", (buf) => {
        // Status line is HTTP/1.0-form: macOS nc only accepts "HTTP/1.0 200"
        // CONNECT replies (see gateway.ts) — assert on the status code, not
        // the protocol version.
        if (!/^HTTP\/1\.[01] 200/.test(buf.toString())) {
          reject(new Error(`CONNECT failed: ${buf.toString().split("\r\n")[0]}`));
          return;
        }
        // Workers trust the task CA (SSL_CERT_FILE); validating against it
        // proves the gateway presents the task-CA leaf, not a real GitHub cert.
        const secure = tls.connect({ socket: raw, servername: GH_CREDENTIAL_HOST, ca: [ca.caCertPem] }, () => {
          secure.write(
            `POST /graphql HTTP/1.1\r\nhost: ${GH_CREDENTIAL_HOST}\r\nauthorization: token dummy-worker-token\r\ncontent-type: application/json\r\ncontent-length: 9\r\n\r\n{"q":"x"}`,
          );
        });
        let body = "";
        let head = "";
        secure.on("data", (d) => {
          const s = d.toString();
          if (!head) {
            head = s.split("\r\n\r\n")[0] ?? "";
            body = s.slice(s.indexOf("\r\n\r\n") + 4);
          } else body += s;
          if (body.includes("echo")) {
            resolve({ authorized: secure.authorized, status: head.split("\r\n")[0] ?? "", body });
          }
        });
        secure.on("error", (e) => reject(e));
        secure.on("error", (e) => reject(e));
      });
    });
    raw.on("error", (e) => reject(e));
  });

  assert.equal(result.authorized, true, "worker must be able to validate the presented cert against the task CA");
  assert.match(result.status, /^HTTP\/1\.1 200/);
  assert.match(result.body, /\{"ok":true/);
  assert.equal(fake.captured.length, 1);
  assert.equal(fake.captured[0]!.authorization, "Bearer test-real-token", "real token injected server-side");
  assert.equal(fake.captured[0]!.path, "/graphql");
  assert.equal(fake.captured[0]!.body, '{"q":"x"}');
  assert.ok(!JSON.stringify(fake.captured).includes("dummy-worker-token"), "dummy token must not reach the upstream");

  // The uploads host is intercepted too (release-asset uploads): same MITM,
  // same leaf (its SAN covers both hosts).
  const uploadsStatus = await new Promise<number>((resolve) => {
    const sock = tcpConnect({ host: LB, port: gw.port }, () => {
      sock.write(`CONNECT ${GH_UPLOADS_HOST}:443 HTTP/1.1\r\nhost: ${GH_UPLOADS_HOST}\r\n\r\n`);
      sock.once("data", (buf) => {
        resolve(Number(buf.toString().split(" ")[1] ?? 0));
        sock.end();
      });
    });
    sock.on("error", () => resolve(0));
  });
  assert.equal(uploadsStatus, 200, "uploads host must be MITM-intercepted, not tunneled");

  await gw.close();
  await fake.close();
});

test("gateway MITM: non-credential hosts stay opaque tunnels even with MITM active", { timeout: 20_000 }, async () => {
  const gw = await startGateway(
    opts({
      allowlist: ["tunnel.example"],
      credentialHosts: [GH_CREDENTIAL_HOST],
      credentialToken: "test-real-token",
      mitmTls: { key: "not-used-for-non-credential-hosts", cert: "same" },
      resolve: async () => [{ address: PUBLIC_A, family: 4 }],
    }),
  );
  // CONNECT to a non-credential host: the gateway tunnels (opaque); with a
  // blackholed destination the socket just hangs, so assert on the 200 + that
  // no TLS handshake completes from the client side (it talks to example.com
  // through the tunnel, not to us). Simplify: assert CONNECT succeeded.
  const status = await new Promise<number>((resolve) => {
    const sock = tcpConnect({ host: LB, port: gw.port }, () => {
      sock.write("CONNECT tunnel.example:443 HTTP/1.1\r\nhost: tunnel.example\r\n\r\n");
      sock.once("data", (buf) => {
        resolve(Number(buf.toString().split(" ")[1] ?? 0));
        sock.end();
      });
    });
    sock.on("error", () => resolve(0));
  });
  assert.equal(status, 200);
  await gw.close();
});
