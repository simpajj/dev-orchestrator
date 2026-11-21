import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Per-task TLS interception authority for the credential-injecting gateway
 * (gh MITM). The orchestrator (unsandboxed) generates a short-lived CA and a
 * leaf certificate for the intercepted hosts:
 *
 * - The CA certificate is PUBLIC and written into the worker run dir
 *   (task-ca.pem) — workers trust it via SSL_CERT_FILE (Go honors this env
 *   var; gh is a Go binary). System roots remain trusted (SSL_CERT_FILE is
 *   additive), so traffic to non-intercepted hosts is unaffected.
 * - The leaf KEY and CERT are SECRET and never touch the worker run dir:
 *   they are handed to the gateway process via a one-time stdin handshake
 *   (see gateway-proc.ts) and held in memory only. A worker holding the leaf
 *   key could forge its own api.github.com — no gain for a sandboxed worker,
 *   but no reason to hand it over either.
 *
 * Everything is regenerated per task run and expires in 2 days, so a leaked
 * task CA outlives its usefulness by at most that window.
 */

export interface TaskCa {
  /** PEM of the CA certificate (public; written to the run dir). */
  caCertPem: string;
  /** PEM of the CA private key (secret; gateway via stdin handshake). */
  caKeyPem: string;
  /** PEM of the leaf certificate for the intercepted hosts. */
  leafCertPem: string;
  /** PEM of the leaf private key (secret; gateway via stdin handshake). */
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
 * Generate the task CA + leaf cert for `hosts` in a private temp dir, return
 * the PEMs, and delete the temp dir. Throws on any openssl failure (callers
 * fail soft with a note — the grant degrades to unauthenticated gh).
 */
export async function generateTaskCa(hosts: string[]): Promise<TaskCa> {
  const openssl = findOpenssl();
  const dir = mkdtempSync(join(tmpdir(), "dev-task-ca-"));
  try {
    const caKey = join(dir, "ca.key");
    const caCert = join(dir, "ca.pem");
    await run(
      openssl,
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", caKey, "-out", caCert, "-days", "2", "-subj", "/CN=dev-orchestrator task CA"],
      { timeout: 30_000 },
    );

    const leafKey = join(dir, "leaf.key");
    const csr = join(dir, "leaf.csr");
    const cn = hosts[0] ?? "localhost";
    await run(
      openssl,
      ["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", leafKey, "-out", csr, "-subj", `/CN=${dnEsc(cn)}`],
      { timeout: 30_000 },
    );

    const ext = join(dir, "ext.cnf");
    writeFileSync(
      ext,
      hosts.map((h) => `subjectAltName=${hosts.map((h2) => `DNS:${dnEsc(h2)}`).join(",")}\nextendedKeyUsage=serverAuth`).join("\n"),
      { mode: 0o600 },
    );
    const leafCert = join(dir, "leaf.pem");
    await run(
      openssl,
      ["x509", "-req", "-in", csr, "-CA", caCert, "-CAkey", caKey, "-set_serial", "01", "-days", "2", "-out", leafCert, "-extfile", ext],
      { timeout: 30_000 },
    );

    return {
      caCertPem: readFileSync(caCert, "utf8"),
      caKeyPem: readFileSync(caKey, "utf8"),
      leafCertPem: readFileSync(leafCert, "utf8"),
      leafKeyPem: readFileSync(leafKey, "utf8"),
      hosts,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Write the PUBLIC CA cert into the worker run dir for SSL_CERT_FILE. */
export function writeTaskCaCert(runDir: string, caCertPem: string): string {
  const path = join(runDir, "task-ca.pem");
  writeFileSync(path, caCertPem, { mode: 0o644 });
  return path;
}
