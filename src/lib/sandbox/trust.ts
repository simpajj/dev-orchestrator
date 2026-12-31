import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  FADER_CA_COMMON_NAME,
  faderCaCertPath,
  ensureFaderCa,
  generateTaskCert,
} from "./ca.ts";
import { GH_CREDENTIAL_HOST, GH_UPLOADS_HOST } from "./gateway.ts";

const run = promisify(execFile);

/**
 * One-time trust installation for the persistent local MITM CA.
 *
 * macOS Go binaries older than 1.27 ignore SSL_CERT_FILE and verify through
 * Security.framework, whose only configurable anchors live in keychains.
 * `security add-trusted-cert` is the supported way to add one; macOS shows
 * an authorization dialog (user domain, no sudo) the first time.
 *
 * Installing trust modifies the user trust store. `--remove` reverses it.
 */

export interface TrustStatus {
  installed: boolean;
  detail: string;
  caPath: string;
}

/** The user's login keychain (where add-trusted-cert puts a user-domain root). */
export function loginKeychainPath(): string {
  return join(homedir(), "Library", "Keychains", "login.keychain-db");
}

interface ExecFailure {
  stdout?: string;
  stderr?: string;
  code?: string | number;
}

function failureText(err: unknown): string {
  const e = err as ExecFailure;
  return `${e?.stdout ?? ""}\n${e?.stderr ?? ""}`.trim();
}

function isAuthCancelled(text: string): boolean {
  return /authorization was canceled|cancelled|User canceled/i.test(text);
}

/**
 * Ground-truth trust check: ask the same platform verifier Go < 1.27 uses
 * (Security.framework, via `security verify-cert`) to validate a fresh leaf
 * signed by the fader CA. This covers both install mechanisms (user keychain
 * trust settings) and catches expired/broken CAs.
 */
export async function verifyPlatformTrust(leafCertPem: string): Promise<{ trusted: boolean; detail: string }> {
  const dir = mkdtempSync(join(tmpdir(), "fader-trust-check-"));
  const leaf = join(dir, "leaf.pem");
  writeFileSync(leaf, leafCertPem, { mode: 0o600 });
  try {
    await run(
      "security",
      // -L: local certificates only — never reach out to the network during
      // a spawn-time check.
      ["verify-cert", "-c", leaf, "-p", "ssl", "-n", GH_CREDENTIAL_HOST, "-L"],
      { timeout: 30_000 },
    );
    return { trusted: true, detail: "trusted for SSL by the macOS platform verifier" };
  } catch (err) {
    const text = failureText(err);
    if (/CSSMERR_TP_NOT_TRUSTED|not trusted/i.test(text)) {
      return { trusted: false, detail: "not trusted by the macOS platform verifier" };
    }
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { trusted: false, detail: "security CLI not available (macOS required)" };
    }
    return { trusted: false, detail: text.split("\n").find(Boolean) ?? "platform verification failed" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Is the fader CA currently trusted for SSL by this user? Generates a fresh
 * leaf and asks the platform verifier — no reliance on parsing trust dumps.
 * A missing CA means "not installed yet" (it is created on first use).
 */
export async function faderCaTrustStatus(): Promise<TrustStatus> {
  const caPath = faderCaCertPath();
  if (!existsSync(caPath)) {
    return {
      installed: false,
      detail: "local MITM CA has not been created yet (created on first gh-granted launch)",
      caPath,
    };
  }
  try {
    const leaf = await generateTaskCert([GH_CREDENTIAL_HOST, GH_UPLOADS_HOST]);
    const check = await verifyPlatformTrust(leaf.leafCertPem);
    return { installed: check.trusted, detail: check.detail, caPath };
  } catch (err) {
    return {
      installed: false,
      detail: err instanceof Error ? err.message : String(err),
      caPath,
    };
  }
}

function installFailure(err: unknown): Error {
  const text = failureText(err);
  if (isAuthCancelled(text)) {
    return new Error(
      "macOS canceled the trust authorization. Run `fader sandbox trust --install` from a Terminal window " +
        "and approve the dialog (Touch ID or your password). No sudo is needed.",
    );
  }
  return new Error(
    `could not add the local MITM CA to the login keychain: ${text.split("\n").find(Boolean) ?? "security add-trusted-cert failed"}`,
  );
}

/**
 * Install (once) the fader CA as a user-domain SSL trust root. This is the only
 * step in the gh grant that needs human approval; it is done once per
 * machine, not per task.
 */
export async function installFaderCaTrust(): Promise<TrustStatus> {
  const ca = await ensureFaderCa();
  const before = await faderCaTrustStatus();
  if (before.installed) return before;
  try {
    await run(
      "security",
      ["add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-k", loginKeychainPath(), ca.certPath],
      { timeout: 180_000 },
    );
  } catch (err) {
    throw installFailure(err);
  }
  const after = await faderCaTrustStatus();
  if (!after.installed) {
    throw new Error(
      `trust settings were written but the platform verifier still rejects the CA (${after.detail}). ` +
        "Check that the login keychain is unlocked, then retry.",
    );
  }
  return after;
}

/**
 * Revoke the trust settings and remove the cert from the login keychain.
 * The CA key material under ~/.fader/tls is left in place (delete it manually
 * for a full reset; the next spawn then generates a fresh CA).
 */
export async function removeFaderCaTrust(): Promise<{ removed: boolean; detail: string }> {
  const certPath = faderCaCertPath();
  if (!existsSync(certPath)) {
    return { removed: false, detail: "no local MITM CA exists — nothing to remove" };
  }
  let removed = false;
  try {
    await run("security", ["remove-trusted-cert", certPath], { timeout: 180_000 });
    removed = true;
  } catch (err) {
    const text = failureText(err);
    if (isAuthCancelled(text)) {
      throw new Error(
        "macOS canceled the authorization. Run `fader sandbox trust --remove` from a Terminal window " +
          "and approve the dialog to revoke the CA trust.",
      );
    }
    // "not trusted" / "no trust settings" is fine — keep going and delete
    // the certificate itself.
  }
  try {
    await run("security", ["delete-certificate", "-c", FADER_CA_COMMON_NAME, "-t", loginKeychainPath()], {
      timeout: 60_000,
    });
    removed = true;
  } catch {
    // cert absent, or trust settings already removed — nothing else to do
  }
  const after = await faderCaTrustStatus();
  return {
    removed,
    detail: after.installed
      ? `trust settings may still be present (${after.detail})`
      : "local MITM CA is no longer trusted",
  };
}
