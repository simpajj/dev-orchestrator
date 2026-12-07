import { createServer, connect as tcpConnect, isIP, type Socket } from "node:net";
import { lookup } from "node:dns";
import { domainToASCII } from "node:url";
import { appendFileSync } from "node:fs";
import * as tls from "node:tls";
import { request as httpsRequest } from "node:https";
import { redactJsonlLine } from "../redact.ts";

/**
 * An approval decision plus the surface that produced it. The surface is
 * part of the result for audit truth: the net-log records how a decision
 * was made — "denied by user (macos-dialog)" vs a silent headless skip
 * ("denied (no approval surface available)", surface "none").
 */
export interface ApprovalOutcome {
  decision: "once" | "always" | "global" | "deny" | "timeout";
  surface: "macos-dialog" | "none";
}

/**
 * Request context for the approval prompt. CONNECT tunnels expose only
 * host:port (the URL path is inside the encrypted tunnel — the gateway is
 * a destination-level proxy and does not decrypt); plain HTTP forwards
 * expose the full method + URL.
 */
export interface ApprovalRequestInfo {
  /** HTTP method (plain HTTP forwarding only). */
  method?: string;
  /** Full URL with path + query (plain HTTP forwarding only). */
  url?: string;
}

/**
 * Egress gateway: a destination-level local HTTP/HTTPS proxy.
 *
 * - HTTP CONNECT (HTTPS tunneling) + plain HTTP forwarding.
 * - Allowlist from config; unknown hosts trigger an approval handler
 *   (live: macOS dialog; tests: injected). Decisions cached at task scope.
 * - Destination validation: canonicalization (lowercase, trailing dot,
 *   IDN), subdomain matching, port restriction (443/80), IP-literal and
 *   private/reserved-range rejection, DNS-rebinding guard (resolved
 *   addresses checked at connection time).
 *
 * This is a destination-level control, not an HTTPS inspection proxy: the
 * audit log records destination, decision and connection outcome — never
 * decrypted content.
 */

const DEFAULT_ALLOWED_PORTS = [443, 80];

export interface GatewayOptions {
  /** Config allowlist entries (host or *.host semantics; see matchesAllowlist). */
  allowlist: string[];
  /** Live allowlist source (e.g. re-read config per decision) — wins when set. */
  getAllowlist?: () => string[];
  /**
   * Exact hosts explicitly allowed by the task's workflow profile. Unlike
   * the global allowlist these are already normalized (no wildcards) and
   * may target a private/IP destination for local API testing. They still
   * pass the per-entry port check assembled by the caller.
   */
  explicitAllowlist?: string[];
  /**
   * Extra ports granted only for the matching explicit host. Global
   * allowlist hosts keep the normal allowedPorts set — a profile's custom
   * port never widens egress for unrelated destinations.
   */
  explicitHostPorts?: Record<string, number[]>;
  /** Task-scoped grants already approved (persisted task state). */
  grants: string[];
  /** Called when the user approves "always for this task". */
  persistGrant(host: string): void;
  /**
   * Approval handler for unknown hosts (live: macOS dialog; tests: injected).
   * The surface is part of the result for audit truth: the net-log records
   * how a decision was made — "denied by user (macos-dialog)" vs a silent
   * headless skip ("denied (no approval surface available)").
   */
  approve(host: string, port: number, info?: ApprovalRequestInfo): Promise<ApprovalOutcome>;
  /** DNS resolution override (tests). Default: node dns.lookup {all:true}. */
  resolve?(host: string): Promise<{ address: string; family: number }[]>;
  /** Test seam: allow private/loopback targets (default false). */
  allowPrivateTargets?: boolean;
  /** Destination ports permitted (default [443, 80]). */
  allowedPorts?: number[];
  /** Audit log destination (append JSONL). */
  logPath?: string;
  log(line: string): void;

  // --- credential-injecting MITM (gh grant) ---

  /**
   * HTTPS hosts the gateway TLS-terminates and injects auth into (default:
   * none — pure destination-level proxy). Workers present a dummy token;
   * the gateway replaces it with the real credential server-side, so the
   * token never enters worker memory.
   */
  credentialHosts?: string[];
  /** Bearer token injected as Authorization on credentialHosts requests. */
  credentialToken?: string;
  /** Task-CA leaf cert + key (PEM) presented to clients for credentialHosts. */
  mitmTls?: { key: string; cert: string };
  /** Test seam: MITM upstream connects here instead of the real destination. */
  mitmUpstreamOverride?: { host: string; port: number };
  /** Test seam: skip upstream TLS validation (test upstream uses a task cert). */
  mitmUpstreamRejectUnauthorized?: boolean;
}

export interface GatewayHandle {
  port: number;
  close(): Promise<void>;
}

// --- host decision logic (pure, unit-tested) --------------------------------

/** Canonicalize a hostname: IDN → ASCII, lowercase, strip one trailing dot. */
export function canonicalHost(host: string): string | null {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h === "") return null;
  if (isIP(h) !== 0) return h;
  const ascii = domainToASCII(h);
  if (!ascii) return null; // invalid/IDN failure
  return ascii;
}

function isIpLiteral(host: string): boolean {
  // IPv4
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  // IPv6 (bracketed or bare; includes ::1, fe80::, etc.)
  if (host.includes(":")) return true;
  return false;
}

/** True for loopback/private/link-local/reserved addresses (v4 + v6). */
export function isPrivateAddress(address: string): boolean {
  if (address.includes(":")) {
    const a = address.toLowerCase();
    if (a === "::1" || a === "::") return true;
    if (a.startsWith("fe80:") || a.startsWith("fc") || a.startsWith("fd")) return true; // link-local, ULA
    if (a.startsWith("::ffff:")) return isPrivateAddress(a.slice(7));
    return false;
  }
  const parts = address.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return true; // malformed → treat private
  const [a, b] = parts as [number, number, number, number];
  void b;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 172 && b! >= 16 && b! <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true; // link-local
  if (a === 100 && b! >= 64 && b! <= 127) return true; // CGNAT
  if (a! >= 224) return true; // multicast + reserved
  return false;
}

/** Allowlist match: exact host, subdomain of an entry, or entry with leading "*.". */
export function matchesAllowlist(host: string, allowlist: string[]): boolean {
  for (const raw of allowlist) {
    const entry = canonicalHost(raw);
    if (!entry) continue;
    if (host === entry) return true;
    if (host.endsWith("." + entry)) return true;
    if (entry.startsWith("*.")) {
      const bare = entry.slice(2);
      if (host === bare || host.endsWith("." + bare)) return true;
    }
  }
  return false;
}

export type Decision = "allow" | "deny";

/**
 * Decide for a destination. Pure given the resolved inputs; the async
 * wrapper handles resolution + approval side effects.
 */
export async function decideDestination(
  rawHost: string,
  port: number,
  opts: GatewayOptions,
  taskGrants: Set<string>,
  runGrants?: Set<string>,
  runDenies?: Map<string, string>,
  info?: ApprovalRequestInfo,
): Promise<{ decision: Decision; reason: string; resolved?: { address: string; family: number }[] }> {
  const unbracketed = rawHost.replace(/^\[|\]$/g, "");
  const host = canonicalHost(unbracketed);
  const explicitHosts = opts.explicitAllowlist ?? [];
  // Profile entries are exact destinations. Do NOT use matchesAllowlist here:
  // its subdomain semantics are intentional for the global allowlist but
  // would let an exact private/IP profile entry cover sibling subdomains.
  const explicit = host
    ? explicitHosts.some((entry) => canonicalHost(entry) === host)
    : false;
  const basePorts = opts.allowedPorts ?? DEFAULT_ALLOWED_PORTS;
  const explicitPorts = (host && opts.explicitHostPorts?.[host]) || [];
  const allowedPorts = [...new Set([...basePorts, ...explicitPorts])];
  if (!allowedPorts.includes(port)) {
    return { decision: "deny", reason: `port ${port} not permitted (${allowedPorts.join("/")})` };
  }

  if (isIpLiteral(rawHost)) {
    if (!explicit) {
      return { decision: "deny", reason: "IP-literal destinations are not allowed" };
    }
    const ip = isIP(unbracketed);
    if (ip === 0) return { decision: "deny", reason: "invalid IP-literal destination" };
    const resolved = [{ address: unbracketed, family: ip }];
    return { decision: "allow", reason: "profile allowlist", resolved };
  }

  if (!host) return { decision: "deny", reason: "invalid hostname" };

  if (
    !explicit &&
    (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local"))
  ) {
    return { decision: "deny", reason: "local names are not valid destinations" };
  }

  // Resolve before deciding — rebinding guard: all addresses must be public.
  const resolved = opts.resolve
    ? await opts.resolve(host)
    : await new Promise<{ address: string; family: number }[]>((res, rej) => {
        lookup(host, { all: true, verbatim: true }, (err, addresses) =>
          err ? rej(err) : res(addresses as { address: string; family: number }[]),
        );
      }).catch(() => null);
  if (!resolved || resolved.length === 0) {
    return { decision: "deny", reason: "DNS resolution failed", resolved: [] };
  }
  if (!opts.allowPrivateTargets && !explicit) {
    const bad = resolved.find((r) => isPrivateAddress(r.address));
    if (bad) {
      return { decision: "deny", reason: `resolves to private/reserved address (${bad.address})`, resolved };
    }
  }

  // Live source (config re-read) wins over the static list — config edits
  // apply to running gateways without a restart.
  const liveAllowlist = opts.getAllowlist?.() ?? opts.allowlist;
  if (matchesAllowlist(host, liveAllowlist)) {
    return { decision: "allow", reason: "config allowlist", resolved };
  }
  if (explicit) {
    return { decision: "allow", reason: "profile allowlist", resolved };
  }
  if (taskGrants.has(host)) {
    return { decision: "allow", reason: "approved for this task", resolved };
  }
  // Run-scoped approvals ("Allow for this run"): in-memory only, never
  // persisted — gone when the gateway process ends. Prevents one docs fetch
  // from re-prompting a dozen CONNECTs to the same host.
  if (runGrants?.has(host)) {
    return { decision: "allow", reason: "approved for this run (cached)", resolved };
  }
  // Same host denied earlier this run: apply the recorded decision without
  // re-prompting (", cached" keeps the audit accurate about the dialog count).
  const cachedDeny = runDenies?.get(host);
  if (cachedDeny !== undefined) {
    return { decision: "deny", reason: `${cachedDeny}, cached`, resolved };
  }

  const approval = await opts.approve(host, port, info);
  const via = approval.surface === "none" ? "" : ` (${approval.surface})`;
  if (approval.decision === "once") {
    runGrants?.add(host);
    return { decision: "allow", reason: `approved for this run${via}`, resolved };
  }
  if (approval.decision === "always" || approval.decision === "global") {
    taskGrants.add(host);
    opts.persistGrant(host);
    return {
      decision: "allow",
      reason: approval.decision === "global" ? `approved for all tasks${via} + config` : `approved for this task${via}`,
      resolved,
    };
  }
  const reason =
    approval.decision === "timeout"
      ? `approval timed out${via}`
      : approval.surface === "none"
        ? "denied (no approval surface available)"
        : `denied by user${via}`;
  runDenies?.set(host, reason);
  return { decision: "deny", reason, resolved };
}



// --- proxy server ------------------------------------------------------------

interface GatewayState {
  /** Persisted task grants ("Always for this task" — task state). */
  grants: Set<string>;
  /** Run-scoped grants ("Allow for this run") — in-memory, never persisted. */
  runGrants: Set<string>;
  /** Run-scoped denies: host → the reason of the decision being applied.
   * Retrying HTTP clients re-request a denied host within seconds — each
   * retry must not re-open a dialog (one denied version check produced 3
   * dialogs in 3 seconds). */
  runDenies: Map<string, string>;
}

function logAudit(opts: GatewayOptions, entry: Record<string, unknown>): void {
  if (!opts.logPath) return;
  try {
    appendFileSync(
      opts.logPath,
      redactJsonlLine(JSON.stringify({ ts: new Date().toISOString(), ...entry })) + "\n",
    );
  } catch {
    // audit failures never break the proxy
  }
}

/**
 * Open a tunnel to the destination; caller pipes the client socket.
 * Per-address connect timeout (4s) + IPv4-first ordering: a silently dropped
 * IPv6 SYN otherwise hangs the tunnel forever.
 */
function tunnelTo(
  host: string,
  port: number,
  resolved: { address: string; family: number }[],
): Promise<Socket> {
  const ordered = [...resolved].sort((a, b) => a.family - b.family); // v4 first
  return new Promise((resolve, reject) => {
    const tryNext = (idx: number): void => {
      const addr = ordered[idx];
      if (!addr) {
        reject(new Error("all resolved addresses failed"));
        return;
      }
      const sock = tcpConnect({ host: addr.address, port });
      const timer = setTimeout(() => {
        sock.destroy();
        tryNext(idx + 1);
      }, 4_000);
      timer.unref?.();
      sock.once("connect", () => {
        clearTimeout(timer);
        resolve(sock);
      });
      sock.once("error", () => {
        clearTimeout(timer);
        tryNext(idx + 1);
      });
    };
    tryNext(0);
    void host;
  });
}

/**
 * Start the gateway. Task-scoped decisions live in the returned handle's
 * grants set (persisted via opts.persistGrant on "always").
 */
export function startGateway(opts: GatewayOptions, listenPort = 0): Promise<GatewayHandle> {
  const state: GatewayState = { grants: new Set(opts.grants), runGrants: new Set(), runDenies: new Map() };

  const server = createServer((clientSocket) => {
    clientSocket.on("error", () => {});
    clientSocket.once("data", async (chunk: Buffer) => {
      // The socket enters flowing mode when our data listener attaches;
      // data arriving during the async decision/tunnel setup would be
      // emitted with no listener and lost (TLS ClientHello). Pause now;
      // pipe() resumes.
      clientSocket.pause();
      const requestLine = chunk.toString("latin1").split("\r\n")[0] ?? "";
      const [method, target] = requestLine.split(" ");

      if (method === "CONNECT") {
        // target = "host:port" — TLS bytes flow after our 200; pure tunnel.
        const idx = target!.lastIndexOf(":");
        const rawHost = idx > 0 ? target!.slice(0, idx) : target!;
        const port = Number.parseInt(idx > 0 ? target!.slice(idx + 1) : "", 10);
        const d = await decideDestination(rawHost, port, opts, state.grants, state.runGrants, state.runDenies);
        logAudit(opts, { kind: "connect", destination: `${rawHost}:${port}`, decision: d.decision, reason: d.reason });
        if (d.decision !== "allow" || !d.resolved) {
          clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          clientSocket.end();
          return;
        }
        clientSocket.write("HTTP/1.0 200 Connection Established\r\n\r\n");
        // ^ HTTP/1.0 form is load-bearing: macOS's bundled nc only accepts
        // "HTTP/1.0 200" CONNECT replies — it errors out on "HTTP/1.1 200"
        // with `Proxy error: "HTTP/1.1 200 Connection Established"` and exits
        // (against a dummy proxy), killing every ssh push via
        // ProxyCommand nc with "Could not read from remote repository". curl,
        // Go (gh), Python and Node CONNECT clients parse the status code
        // regardless of the version, so 1.0 is universally accepted.
        // Credential-injection hosts (gh): TLS-terminate, swap the auth
        // header, forward one request, close (Connection: close per hop —
        // same simplification as the plain-HTTP path below). Everything else
        // remains an opaque tunnel. Wrap before resume: the TLSSocket must
        // own the data listener before flow restarts (same lost-ClientHello
        // hazard documented on the `pause()` above).
        const canonical = canonicalHost(rawHost);
        if (
          canonical && opts.credentialToken && opts.mitmTls &&
          (opts.credentialHosts ?? []).includes(canonical)
        ) {
          startMitm(clientSocket, canonical, port, opts);
          return;
        }
        try {
          const upstream = await tunnelTo(rawHost, port, d.resolved);
          upstream.on("error", () => clientSocket.end());
          clientSocket.pipe(upstream); // TLS and everything after: opaque bytes
          upstream.pipe(clientSocket);
        } catch {
          clientSocket.end();
        }
        return;
      }

      // Plain HTTP forward proxy (port 80): target = absolute URL.
      // Rewrite to origin-form and pipe; per-hop Connection: close keeps
      // the implementation simple.
      try {
        const url = new URL(target!, `http://placeholder.invalid`);
        const rawHost = url.hostname.replace(/^\[|\]$/g, "");
        const port = url.port ? Number.parseInt(url.port, 10) : 80;
        const d = await decideDestination(rawHost, port, opts, state.grants, state.runGrants, state.runDenies, {
          method: method!,
          url: `${url.pathname}${url.search}`,
        });
        logAudit(opts, { kind: "http", destination: `${rawHost}:${port}`, method, url: `${url.pathname}${url.search}`, decision: d.decision, reason: d.reason });
        if (d.decision !== "allow" || !d.resolved) {
          clientSocket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          clientSocket.end();
          return;
        }
        // Rewrite request line to origin-form + force close.
        const rest = chunk.toString("latin1").split("\r\n").slice(1);
        const noKeepAlive = rest.map((l) =>
          /^connection:/i.test(l) ? "Connection: close" : l,
        );
        const rewritten = Buffer.from(
          `${method} ${url.pathname}${url.search} HTTP/1.1\r\n${noKeepAlive.join("\r\n")}\r\n\r\n`,
          "latin1",
        );
        const upstream = await tunnelTo(rawHost, port, d.resolved);
        upstream.on("error", () => clientSocket.end());
        upstream.on("close", () => clientSocket.end());
        clientSocket.on("close", () => upstream.end());
        upstream.write(rewritten);
        clientSocket.pipe(upstream); // request body, if any
        upstream.pipe(clientSocket); // response
      } catch {
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        clientSocket.end();
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        port,
        close: () =>
          new Promise<void>((res) => {
            server.close(() => res());
          }),
      });
    });
  });
}

// --- credential-injecting MITM -----------------------------------------------

/**
 * Hosts the gh MITM intercepts (implicitly allowlisted for gh-grant tasks):
 * the REST/GraphQL API and release-asset uploads. gh talks to exactly these
 * two api hosts; github.com itself (git https) is bypassed via ssh insteadOf.
 */
export const GH_CREDENTIAL_HOST = "api.github.com";
export const GH_UPLOADS_HOST = "uploads.github.com";

/**
 * TLS-terminate the CONNECT tunnel for one credential host, rewrite the
 * request's Authorization header to the real Bearer token, forward, relay
 * the response, close. One request per connection (Connection: close both
 * legs) — the plain-HTTP path above uses the same simplification; gh's Go
 * transport reconnects per request natively.
 *
 * Secrets stay gateway-side: workers send a dummy token; `credentialToken`
 * was handed to the gateway process via a one-time stdin handshake and lives
 * only in its memory.
 */
function startMitm(
  clientSocket: Socket,
  host: string,
  port: number,
  opts: GatewayOptions,
): void {
  // Manual server-mode TLSSocket over the CONNECT socket. Works from node,
  // curl (LibreSSL), and gh (Go) clients (probe + enforcement tests). A
  // tls.Server via emit("connection") was also tried and rejected handshakes
  // with alert 40 from Go and node clients — do not switch back.
  const secure = new tls.TLSSocket(clientSocket, {
    isServer: true,
    secureContext: tls.createSecureContext(opts.mitmTls),
  });
  const handshakeTimer = setTimeout(() => {
    clientSocket.destroy();
  }, 10_000);
  handshakeTimer.unref?.();
  secure.once("secure", () => {
    clearTimeout(handshakeTimer);
    void mitmExchange(secure, host, port, opts).catch(() => {
      clientSocket.destroy();
    });
  });
  secure.on("error", (e) => {
    clearTimeout(handshakeTimer);
    clientSocket.destroy();
  });
  clientSocket.resume();
}

interface HttpHead {
  requestLine: string;
  headers: Array<[string, string]>; // lowercased keys
  body: Buffer; // exactly content-length bytes (may be empty)
}

const MITM_HEAD_CAP = 64 * 1024;
const MITM_BODY_CAP = 10 * 1024 * 1024;

/**
 * Read one HTTP request (head + full body) from a socket. gh API calls are
 * JSON with content-length and tiny; streamed request bodies are rejected by
 * the caller (fail the request, not the process). Returns null on parse
 * failure, over-cap, or socket close before a complete request.
 */
function readHttpHead(socket: Socket, headCap: number, bodyCap: number): Promise<HttpHead | null> {
  return new Promise((resolve) => {
    let done = false;
    let headEndIdx = -1;
    let parsed: { requestLine: string; headers: Array<[string, string]>; contentLength: number } | undefined;
    const chunks: Buffer[] = [];
    const finish = (v: HttpHead | null): void => {
      if (!done) {
        done = true;
        socket.off("data", onData);
        socket.off("error", onError);
        socket.off("close", onClose);
        resolve(v);
      }
    };
    const onError = (): void => finish(null);
    const onClose = (): void => finish(null);
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      if (headEndIdx === -1) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) {
          if (buf.length > headCap) finish(null);
          return;
        }
        headEndIdx = idx;
      }
      if (!parsed) {
        const lines = buf.subarray(0, headEndIdx).toString("latin1").split("\r\n");
        const headers: Array<[string, string]> = [];
        for (const line of lines.slice(1)) {
          const c = line.indexOf(":");
          if (c > 0) headers.push([line.slice(0, c).trim().toLowerCase(), line.slice(c + 1).trim()]);
        }
        const contentLength = Number.parseInt(headers.find(([k]) => k === "content-length")?.[1] ?? "0", 10);
        if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > bodyCap) {
          finish(null);
          return;
        }
        parsed = { requestLine: lines[0] ?? "", headers, contentLength };
      }
      const bodyStart = headEndIdx + 4;
      if (buf.length - bodyStart >= parsed.contentLength) {
        finish({
          requestLine: parsed.requestLine,
          headers: parsed.headers,
          body: Buffer.from(buf.subarray(bodyStart, bodyStart + parsed.contentLength)),
        });
      }
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

/**
 * One MITM exchange: read the client's plaintext request, rewrite auth,
 * forward over TLS to the real destination (system-root validated), relay
 * the response, close both legs.
 */
async function mitmExchange(
  client: tls.TLSSocket,
  host: string,
  port: number,
  opts: GatewayOptions,
): Promise<void> {
  const head = await readHttpHead(client, MITM_HEAD_CAP, MITM_BODY_CAP);
  if (!head) {
    client.destroy();
    return;
  }
  const m = head.requestLine.match(/^(\S+)\s+(\S+)\s+HTTP\/1\.[01]$/);
  if (!m) {
    client.destroy();
    return;
  }
  const method = m[1]!;
  const path = m[2]!;
  // gh API calls carry content-length bodies; a chunked request body cannot
  // be transparently forwarded through the injection path — reject it.
  if ((head.headers.find(([k]) => k === "transfer-encoding")?.[1] ?? "").toLowerCase().includes("chunked")) {
    client.write("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
    client.end();
    return;
  }

  const outHeaders: Record<string, string> = {};
  for (const [k, v] of head.headers) {
    if (k === "authorization" || k === "connection" || k === "proxy-connection") continue;
    outHeaders[k] = v;
  }
  outHeaders["authorization"] = `Bearer ${opts.credentialToken!}`;
  outHeaders["connection"] = "close";
  outHeaders["host"] = host;

  const upstreamHost = opts.mitmUpstreamOverride?.host ?? host;
  const upstreamPort = opts.mitmUpstreamOverride?.port ?? port;
  // https.request handles the upstream TLS itself: system-root validation
  // for the real destination; rejectUnauthorized:false only via the test
  // override. A custom http.Agent createConnection is not viable: node 26
  // ignores it, dialing plain TCP into the TLS upstream → hang up.
  const upstreamReq = httpsRequest(
    {
      host: upstreamHost,
      port: upstreamPort,
      servername: host,
      method,
      path,
      headers: outHeaders,
      agent: false,
      rejectUnauthorized: opts.mitmUpstreamRejectUnauthorized ?? true,
    },
    (upstreamRes) => {
      logAudit(opts, { kind: "mitm-request", host, method, path, status: upstreamRes.statusCode });
      // Relay the response. rawHeaders preserve rate-limit metadata gh reads;
      // if the upstream framed chunked, re-frame (upstreamRes emits the
      // decoded body — piping raw would corrupt a chunked head). The TE header
      // stays: the re-framed body is chunked (stripping it made clients read
      // the chunk framing as body → "gzip: invalid header").
      const chunked = (upstreamRes.headers["transfer-encoding"] ?? "").includes("chunked");
      const pairs: string[] = [];
      for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
        const k = upstreamRes.rawHeaders[i]!;
        const v = upstreamRes.rawHeaders[i + 1] ?? "";
        if (k.toLowerCase() === "connection") continue;
        pairs.push(`${k}: ${v}`);
      }
      client.write(
        `HTTP/${upstreamRes.httpVersion} ${upstreamRes.statusCode} ${upstreamRes.statusMessage ?? ""}\r\n` +
          `${pairs.join("\r\n")}\r\nconnection: close\r\n\r\n`,
      );
      if (chunked) {
        upstreamRes.on("data", (c: Buffer) => {
          client.write(Buffer.concat([Buffer.from(`${c.length.toString(16)}\r\n`), c, Buffer.from("\r\n")]));
        });
        upstreamRes.on("end", () => {
          client.write("0\r\n\r\n");
          client.end();
        });
      } else {
        upstreamRes.pipe(client);
        upstreamRes.on("end", () => client.end());
      }
      upstreamRes.on("error", () => client.destroy());
    },
  );
  upstreamReq.on("error", () => client.destroy());
  if (head.body.length > 0) upstreamReq.write(head.body);
  upstreamReq.end();
}
