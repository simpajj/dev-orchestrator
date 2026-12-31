import { faderCaCertPath } from "../lib/sandbox/ca.ts";
import { faderCaTrustStatus, installFaderCaTrust, removeFaderCaTrust } from "../lib/sandbox/trust.ts";
import { fail, info } from "../lib/ui.ts";

export interface SandboxTrustOptions {
  install?: boolean;
  remove?: boolean;
  json?: boolean;
}

/**
 * fader sandbox trust — manage the machine-local MITM CA used by the gh grant.
 *
 * Workers never see the GitHub token: the gateway terminates TLS for
 * api.github.com/uploads.github.com and injects the Authorization header.
 * The gateway's per-task leaf is signed by one persistent CA, because Go
 * binaries older than 1.27 (gh-stack v0.3.0 ships go1.26) ignore
 * SSL_CERT_FILE on macOS and only trust keychain anchors. Installing that
 * anchor is a one-time, user-approved step (`--install`); no per-task prompts.
 */
export async function cmdSandboxTrust(opts: SandboxTrustOptions): Promise<void> {
  if (opts.install && opts.remove) fail("choose one: --install or --remove");

  if (opts.install) {
    info("Installing the local MITM CA as a user SSL trust root…");
    info("macOS will show an authorization dialog — approve it (no sudo needed).");
    try {
      const status = await installFaderCaTrust();
      info(`✔ local MITM CA is trusted (${status.caPath})`);
      info("  gh-stack and other Go <1.27 tools now accept gateway-intercepted GitHub traffic.");
      info("  Restart any running workers/gateways to pick up the current leaf certificate.");
      return;
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }

  if (opts.remove) {
    try {
      const result = await removeFaderCaTrust();
      info(result.removed ? `✔ ${result.detail}` : `ℹ ${result.detail}`);
      info("  The CA key stays at " + faderCaCertPath().replace(/fader-ca\.pem$/, "") + " — delete it for a full reset.");
      info("  Restart running workers: their gateways still serve leaves from the old CA.");
      return;
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }

  const status = await faderCaTrustStatus();
  if (opts.json) {
    info(JSON.stringify(status));
    return;
  }
  if (status.installed) {
    info(`✔ local MITM CA is trusted (${status.caPath})`);
    info("  gh-stack and other Go <1.27 tools accept gateway-intercepted GitHub traffic.");
    info("  Remove with: fader sandbox trust --remove");
  } else {
    info(`⚠ local MITM CA is NOT trusted (${status.detail})`);
    info("  gh works (Go >= 1.27 reads SSL_CERT_FILE), but gh-stack — which ships Go 1.26 —");
    info("  will fail with \"certificate is not trusted\" inside the sandbox.");
    info("  Fix once per machine: fader sandbox trust --install");
    info("  (macOS shows an authorization dialog; no sudo needed.)");
  }
}
