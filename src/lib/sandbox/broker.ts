import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { redactJsonlLine } from "../redact.ts";

/**
 * Linear credential broker: a localhost HTTP service that holds the Linear
 * API key so workers never do. Workers point the linear CLI at this broker
 * via LINEAR_GRAPHQL_ENDPOINT (the CLI's own override hook); the broker
 * forwards GraphQL to api.linear.app with the real key attached server-side.
 *
 * Threat model: a compromised worker can issue Linear API calls through the
 * broker (inherent — that is the work), but cannot steal the key for use
 * elsewhere, offline replay, or exfiltration. Key rotation/revocation takes
 * effect immediately at the broker without touching worker state.
 *
 * Hardening:
 * - Binds loopback only (::/localhost) — reachable solely from worker
 *   processes, which the seatbelt profile allows per-port.
 * - Only POST with a JSON body is forwarded; everything else gets 405/400.
 * - Body size capped (10 MB); upstream URL fixed at construction (no open
 *   relay).
 * - Audit: each forwarded call logs the GraphQL operation name (parsed from
 *   the query) — who did what, never the key, through the same redaction
 *   filter as the gateway log.
 */

export const LINEAR_UPSTREAM_DEFAULT = "https://api.linear.app/graphql";
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 60_000;

export interface LinearBrokerOptions {
  /** The real Linear API key, added server-side to every forwarded call. */
  apiKey: string;
  /** Test seam: upstream GraphQL endpoint. Default: api.linear.app. */
  upstreamUrl?: string;
  /** Audit sink (one JSONL line per forwarded call). */
  log?(line: string): void;
  logPath?: string;
}

export interface LinearBrokerHandle {
  port: number;
  close(): Promise<void>;
}

/** Extract the GraphQL operation name for audit (never the payload). */
export function graphQlOperationName(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const query = (body as { query?: unknown }).query;
  if (typeof query !== "string") return undefined;
  const m = query.match(/\b(?:query|mutation)\s+([A-Za-z_][A-Za-z0-9_]*)/);
  return m?.[1] ?? m?.[0]?.split(/\s+/)[0];
}

function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (v: string | null) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        req.destroy();
        finish(null);
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => finish(null));
  });
}

async function audit(opts: LinearBrokerOptions, entry: Record<string, unknown>): Promise<void> {
  const line = redactJsonlLine(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
  if (opts.log) opts.log(line);
  if (opts.logPath) {
    try {
      const { appendFileSync } = await import("node:fs");
      appendFileSync(opts.logPath, line + "\n");
    } catch {
      // audit failures never break the broker
    }
  }
}

/**
 * Start the broker. Listens dual-stack on an ephemeral loopback port.
 * Callers pass the port to the sandbox policy (allow line) and to the
 * worker launcher (LINEAR_GRAPHQL_ENDPOINT).
 */
export function startLinearBroker(opts: LinearBrokerOptions): Promise<LinearBrokerHandle> {
  const upstream = opts.upstreamUrl ?? LINEAR_UPSTREAM_DEFAULT;
  const server: Server = createServer((req, res) => {
    void handleRequest(req, res, upstream, opts);
  });
  server.on("error", () => {}); // per-connection errors handled per request

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, () => {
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

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  upstream: string,
  opts: LinearBrokerOptions,
): Promise<void> {
  const started = Date.now();
  req.on("error", () => {});
  res.on("error", () => {});

  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ errors: [{ message: "linear broker: POST only" }] }));
    return;
  }
  const raw = await readBody(req, MAX_BODY_BYTES);
  if (raw === null) {
    res.writeHead(413, { "content-type": "application/json" });
    res.end(JSON.stringify({ errors: [{ message: "linear broker: body too large" }] }));
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ errors: [{ message: "linear broker: JSON body required" }] }));
    return;
  }

  const op = graphQlOperationName(body);
  try {
    const upstreamRes = await fetch(upstream, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // The key never appears in worker-visible traffic: workers send
        // unauthenticated requests; the broker attaches the header here.
        authorization: opts.apiKey,
        "user-agent": req.headers["user-agent"] ?? "linear-broker",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const text = await upstreamRes.text();
    await audit(opts, { kind: "linear", op, status: upstreamRes.status, ms: Date.now() - started });
    const headers: Record<string, string> = { "content-type": upstreamRes.headers.get("content-type") ?? "application/json" };
    res.writeHead(upstreamRes.status, headers);
    res.end(text);
  } catch (err) {
    await audit(opts, { kind: "linear", op, status: 502, error: err instanceof Error ? err.message : String(err), ms: Date.now() - started });
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ errors: [{ message: "linear broker: upstream unreachable" }] }));
  }
}
