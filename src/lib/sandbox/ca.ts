import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { GH_CREDENTIAL_HOST, GH_UPLOADS_HOST } from "./gateway.ts";

const run = promisify(execFile);

/**
 * Local TLS interception authority for the credential-injecting gateway.
 *
 * The CA is persistent rather than per-task because macOS Go binaries fall
 * into two camps:
 * - Go >= 1.27 honors SSL_CERT_FILE/DIR on darwin (the platform verifier is
 *   bypassed when the env var is set). `gh` is built with a recent Go and
 *   works with a run-local CA bundle.
 * - Go < 1.27 ignores SSL_CERT_FILE on macOS and always asks the platform
 *   verifier (Security.framework → trustd → keychains). gh-stack v0.3.0
 *   ships go1.26, so it cannot be taught to trust a throwaway per-task CA —
 *   the CA has to be an anchor in a keychain, and installing a trust anchor
 *   requires a one-time GUI authorization. Per-task CAs would therefore
 *   prompt on every launch, which is unusable.
 *
 * One machine-local CA (~/.fader/tls) is therefore installed once with
 * `fader sandbox trust --install` (user login keychain, SSL policy only).
 * Per-task leaf certificates stay short-lived (2 days), are signed by that
 * CA, and are what the gateway serves. The CA private key never enters a
 * worker: the Seatbelt profile denies reads of ~/.fader/tls, and only the
 * public CA cert (in the run-dir bundle) is worker-readable.
 *
 * Defense in depth: the CA is name-constrained to the two hosts the gateway
 * intercepts, so even a leaked CA key cannot impersonate arbitrary sites to
 * this user. The constraint is non-critical so verifiers that ignore name
 * constraints on trust anchors still accept the chain.
 *
 * The bundle written to the run dir also contains the macOS system roots:
 * Go >= 1.27 replaces (not extends) the root pool when SSL_CERT_FILE is set,
 * so a CA-only file would break traffic to tunneled (non-MITM) hosts.
 */

/** Common Name of the machine-local CA. Unique enough to manage by CN. */
export const FADER_CA_COMMON_NAME = "fader local proxy CA";

/** Leaf lifetime (days). Leaves are cheap to regenerate per task. */
const LEAF_DAYS = 2;

export interface FaderCa {
  certPath: string;
  keyPath: string;
  certPem: string;
}

export interface TaskCert {
  /** PEM of the machine-local CA (public; written into the worker run dir). */
  caCertPem: string;
  /** PEM of the per-task leaf certificate for the intercepted hosts. */
  leafCertPem: string;
  /** PEM of the leaf private key (secret; gateway via stdin handshake only). */
  leafKeyPem: string;
  /** Hosts covered by the leaf's subjectAltName. */
  hosts: string[];
}

function findOpenssl(): string {
  for (const candidate of ["/usr/bin/openssl", "/opt/homebrew/bin/openssl", "/usr/local/bin/openssl"]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("openssl not found (needed for the gh TLS-interception grant)");
}

/** Escape a host for the -subj Distinguished Name. */
function dnEsc(s: string): string {
  return s.replace(/[/\\]/g, "_");
}

/**
 * Directory holding the persistent CA. FADER_STATE_ROOT (the same override the
 * rest of fader uses for ~/.fader) keeps tests away from the real key material;
 * FADER_CA_DIR narrows the override to the CA alone (used by the gateway tests,
 * which need the real config path but must not touch user key material).
 */
export function faderCaDir(): string {
  if (process.env.FADER_CA_DIR) return process.env.FADER_CA_DIR;
  return join(process.env.FADER_STATE_ROOT ?? join(homedir(), ".fader"), "tls");
}

export function faderCaCertPath(): string {
  return join(faderCaDir(), "fader-ca.pem");
}

export function faderCaKeyPath(): string {
  return join(faderCaDir(), "fader-ca.key");
}

/**
 * Serialize CA creation. Parallel spawns are normal (the whole point of
 * fader), and two processes racing `openssl req -newkey` would leave a
 * mismatched cert/key pair. mkdir is atomic; a stale lock (crashed process)
 * is stolen after a generous timeout.
 */
async function withCaLock<T>(fn: () => Promise<T>): Promise<T> {
  const dir = faderCaDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort (e.g. exotic filesystem)
  }
  const lockPath = join(dir, ".lock");
  const started = Date.now();
  for (;;) {
    try {
      closeSync(openSync(lockPath, "wx", 0o600));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 120_000) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // lock disappeared between open and stat — retry immediately
        continue;
      }
      if (Date.now() - started > 60_000) throw new Error(`timed out waiting for the fader CA lock (${lockPath})`);
      await sleep(50);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // already gone
    }
  }
}

/**
 * Create (once) or load the machine-local CA. Reuse is the common path: the
 * CA stays valid for years and its trust install must not be invalidated by
 * a restart.
 */
export async function ensureFaderCa(): Promise<FaderCa> {
  const certPath = faderCaCertPath();
  const keyPath = faderCaKeyPath();
  const load = (): FaderCa => {
    try {
      chmodSync(keyPath, 0o600);
    } catch {
      // best-effort
    }
    return { certPath, keyPath, certPem: readFileSync(certPath, "utf8") };
  };
  if (existsSync(certPath) && existsSync(keyPath)) return load();

  return withCaLock(async () => {
    mkdirSync(faderCaDir(), { recursive: true, mode: 0o700 });
    if (existsSync(certPath) && existsSync(keyPath)) return load();

    const openssl = findOpenssl();
    const dir = mkdtempSync(join(tmpdir(), "fader-ca-gen-"));
    try {
      const tmpKey = join(dir, "fader-ca.key");
      const tmpCert = join(dir, "fader-ca.pem");
      await run(
        openssl,
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-sha256",
          "-keyout",
          tmpKey,
          "-out",
          tmpCert,
          "-days",
          "3650",
          "-subj",
          `/CN=${FADER_CA_COMMON_NAME}`,
          "-addext",
          "basicConstraints=critical,CA:TRUE,pathlen:0",
          "-addext",
          "keyUsage=critical,keyCertSign,cRLSign",
          // Non-critical: trust-anchor name constraints are not
          // uniformly enforced by every verifier; critical constraints could
          // make the anchor itself unusable.
          "-addext",
          `nameConstraints=permitted;DNS:${GH_CREDENTIAL_HOST},permitted;DNS:${GH_UPLOADS_HOST}`,
        ],
        { timeout: 30_000 },
      );
      chmodSync(tmpKey, 0o600);
      renameSync(tmpKey, keyPath);
      renameSync(tmpCert, certPath);
      chmodSync(certPath, 0o644);
      return { certPath, keyPath, certPem: readFileSync(certPath, "utf8") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

/**
 * Sign a fresh 2-day leaf for `hosts` with the machine-local CA. The leaf
 * key is returned in memory and goes straight to the gateway handshake; it
 * is never written outside the private temp dir.
 */
export async function generateTaskCert(hosts: string[]): Promise<TaskCert> {
  const ca = await ensureFaderCa();
  const openssl = findOpenssl();
  const dir = mkdtempSync(join(tmpdir(), "fader-task-leaf-"));
  try {
    const leafKey = join(dir, "leaf.key");
    const csr = join(dir, "leaf.csr");
    const leafCert = join(dir, "leaf.pem");
    const ext = join(dir, "ext.cnf");
    const cn = hosts[0] ?? "localhost";
    await run(
      openssl,
      ["req", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256", "-keyout", leafKey, "-out", csr, "-subj", `/CN=${dnEsc(cn)}`],
      { timeout: 30_000 },
    );
    writeFileSync(
      ext,
      [
        `subjectAltName=${hosts.map((h) => `DNS:${dnEsc(h)}`).join(",")}`,
        "extendedKeyUsage=serverAuth",
        "basicConstraints=critical,CA:FALSE",
        "keyUsage=critical,digitalSignature,keyEncipherment",
        "subjectKeyIdentifier=hash",
        "authorityKeyIdentifier=keyid,issuer",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );
    await run(
      openssl,
      [
        "x509",
        "-req",
        "-in",
        csr,
        "-CA",
        ca.certPath,
        "-CAkey",
        ca.keyPath,
        "-set_serial",
        String(randomInt(1, 2 ** 31 - 1)),
        "-days",
        String(LEAF_DAYS),
        "-sha256",
        "-out",
        leafCert,
        "-extfile",
        ext,
      ],
      { timeout: 30_000 },
    );
    return {
      caCertPem: ca.certPem,
      leafCertPem: readFileSync(leafCert, "utf8"),
      leafKeyPem: readFileSync(leafKey, "utf8"),
      hosts,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * CA files that OpenSSL-based tools (Node, curl, git, Python) use on macOS.
 * Several may exist (system + Homebrew); all are merged, de-duplicated.
 */
export const SYSTEM_CA_FILES = [
  "/etc/ssl/cert.pem", // macOS system roots (OpenSSL's default on darwin)
  "/opt/homebrew/etc/ca-certificates/cert.pem", // Homebrew (Apple Silicon)
  "/opt/homebrew/etc/openssl@3/cert.pem",
  "/usr/local/etc/ca-certificates/cert.pem", // Homebrew (Intel)
  "/usr/local/etc/openssl@3/cert.pem",
];

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

/**
 * Build a root bundle = fader CA + macOS system roots. Go >= 1.27 replaces its
 * root pool with SSL_CERT_FILE, so the bundle must carry the public roots or
 * tunneled (non-MITM) HTTPS would fail.
 */
export function buildCaBundle(caCertPem: string, files: string[] = SYSTEM_CA_FILES): string {
  const blocks = new Map<string, string>();
  const add = (text: string): void => {
    for (const m of text.matchAll(PEM_BLOCK)) blocks.set(m[0], m[0]);
  };
  add(caCertPem);
  for (const file of files) {
    try {
      add(readFileSync(file, "utf8"));
    } catch {
      // absent/unsupported location — skip
    }
  }
  return [...blocks.keys()].join("\n") + "\n";
}

/**
 * Write the public bundle into the worker run dir. `task-ca.pem` is kept as
 * the filename because existing tooling/docs refer to it.
 */
export function writeCaBundle(runDir: string, caCertPem: string): string {
  const path = join(runDir, "task-ca.pem");
  writeFileSync(path, buildCaBundle(caCertPem), { mode: 0o644 });
  return path;
}

/**
 * Env vars that point file-based TLS stores at the run-dir bundle. Go >= 1.27
 * reads SSL_CERT_FILE on macOS; Node/Python/curl/git use their own vars.
 * Go < 1.27 ignores SSL_CERT_FILE and uses the login-keychain trust instead.
 */
export function certTrustEnv(bundlePath: string): Record<string, string> {
  return {
    SSL_CERT_FILE: bundlePath,
    NODE_EXTRA_CA_CERTS: bundlePath,
    REQUESTS_CA_BUNDLE: bundlePath,
    CURL_CA_BUNDLE: bundlePath,
    GIT_SSL_CAINFO: bundlePath,
    PIP_CERT: bundlePath,
  };
}
