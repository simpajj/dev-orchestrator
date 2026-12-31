import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateTaskCert } from "../src/lib/sandbox/ca.ts";
import { faderCaTrustStatus, loginKeychainPath, verifyPlatformTrust } from "../src/lib/sandbox/trust.ts";

const IS_MAC = process.platform === "darwin";

/** Run `fn` with FADER_STATE_ROOT pointed at a scratch dir (no real ~/.fader). */
async function withScratchState<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "fader-trust-"));
  const prev = process.env.FADER_STATE_ROOT;
  process.env.FADER_STATE_ROOT = root;
  try {
    return await fn(root);
  } finally {
    if (prev === undefined) delete process.env.FADER_STATE_ROOT;
    else process.env.FADER_STATE_ROOT = prev;
    rmSync(root, { recursive: true, force: true });
  }
}

test("trust status: no CA yet → not installed (and no key material created)", { skip: !IS_MAC && "macOS only" }, async () => {
  await withScratchState(async (root) => {
    const status = await faderCaTrustStatus();
    assert.equal(status.installed, false);
    assert.match(status.detail, /not been created/);
    assert.equal(existsSync(join(root, "tls")), false);
  });
});

test("platform trust: a fresh leaf from an uninstalled CA is rejected by Security.framework", { skip: !IS_MAC && "macOS only", timeout: 60_000 }, async () => {
  await withScratchState(async () => {
    const cert = await generateTaskCert(["api.github.com", "uploads.github.com"]);
    const check = await verifyPlatformTrust(cert.leafCertPem);
    assert.equal(check.trusted, false, "a never-installed CA must not verify");
    assert.match(check.detail, /not trusted/i);
  });
});

test("trust status: created-but-uninstalled CA reports not installed", { skip: !IS_MAC && "macOS only", timeout: 60_000 }, async () => {
  await withScratchState(async () => {
    await generateTaskCert(["api.github.com"]);
    const status = await faderCaTrustStatus();
    assert.equal(status.installed, false);
    assert.match(status.caPath, /tls[/\\]fader-ca\.pem$/);
  });
});

test("login keychain: user-domain trust target is the login keychain", () => {
  assert.match(loginKeychainPath(), /Library[/\\]Keychains[/\\]login\.keychain-db$/);
});
