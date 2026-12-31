import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Tool grants: workers get capabilities, never credentials. The sandbox
 * keeps denying the keychain (securityd XPC) and all direct egress; these
 * grants route authenticated work through orchestrator-side services:
 *
 * - gh (API): the task gateway TLS-terminates api.github.com with a
 *   short-lived leaf signed by the machine-local CA and rewrites the
 *   Authorization header server-side. Workers send a dummy GH_TOKEN; the
 *   real PAT never enters worker memory. Git
 *   pushes/fetches switch to SSH via the 1Password agent socket (env-scoped
 *   url.insteadOf) — per-use approval stays with the user in 1Password.
 *   Sources for the gateway-side token, in order: FADER_GH_TOKEN env, the
 *   configured `ghToken` secret ref (op://… read via the 1Password CLI, or a
 *   literal — prefer op refs), nothing. No token → no MITM, no dummy token:
 *   gh stays unauthenticated (a dummy without interception would break even
 *   public-repo access) and a note says how to configure it. We do not fall
 *   back to `gh auth token`; that would inject the user's full CLI token
 *   back into the reach of worker-compromise.
 * - linear: the CLI's own LINEAR_GRAPHQL_ENDPOINT override points at a
 *   localhost broker (see sandbox/broker.ts) that forwards GraphQL with the
 *   real key attached server-side. Workers send only a dummy LINEAR_API_KEY
 *   (`replaced-by-broker`): the CLI refuses to issue a request without some
 *   key, and the broker overwrites the header server-side — no real key in
 *   the worker. XDG_CONFIG_HOME is redirected to a per-run dir: the CLI
 *   reads the host's credentials file at startup when it exists, and a
 *   denied-but-existing file is fatal. Sources:
 *   FADER_LINEAR_API_KEY env, `linearToken` ref.
 * - 1Password signing: op-ssh-sign reaches the 1Password app only via the
 *   Unix agent socket in its Group Container, which (deny network*) blocks.
 *   The grant allows connecting to exactly that socket; the private key
 *   never leaves 1Password and every sign goes through the approval
 *   configured in 1Password (biometric / prompt). A signing key cannot
 *   authenticate anywhere — its only use is producing commit signatures.
 *
 * Secret transport: the resolved gh token / linear key are passed to the
 * gateway process via a one-time stdin handshake at spawn (see
 * gateway-proc.ts) — never written to disk, never in the worker's env, never
 * on any command line. (Env vars are readable by same-user processes via
 * `launchctl procinfo`; stdin of a detached child is not.)
 */

/** Configurable grant toggles (sandbox.toolGrants in ~/.fader/config.json). */
export interface ToolGrants {
  /** gh CLI + git-over-https → gateway MITM (api.github.com) + ssh pushes. */
  gh?: boolean;
  /** linear CLI via localhost GraphQL broker (no key in workers). */
  linear?: boolean;
  /** Allow 1Password op-ssh-sign through the agent socket (per-sign approval). */
  onePasswordSigning?: boolean;
  /**
   * Secret refs for the gateway/broker-side credentials. `op://…` values are
   * read with the 1Password CLI (`op read`); anything else is used literally
   * (discouraged — it lands in ~/.fader/config.json in plaintext). FADER_GH_TOKEN
   * / FADER_LINEAR_API_KEY env vars override these.
   */
  ghToken?: string;
  linearToken?: string;
}

/** All grants ON by default — the sandbox denies the keychain either way. */
export function toolGrantsFromConfig(cfg: { sandbox?: { toolGrants?: ToolGrants } }): ToolGrants {
  const g = cfg.sandbox?.toolGrants ?? {};
  return {
    gh: g.gh ?? true,
    linear: g.linear ?? true,
    onePasswordSigning: g.onePasswordSigning ?? true,
    ghToken: g.ghToken,
    linearToken: g.linearToken,
  };
}

export interface ResolvedGrants {
  /** Gateway-side gh token (Bearer, injected at the MITM). Undefined = no MITM. */
  ghToken?: string;
  /** Broker-side Linear API key. Undefined = no broker. */
  linearKey?: string;
  /** Absolute socket paths for the seatbelt profile (1Password agent). */
  unixSockets: string[];
  /** Absolute file paths allowed for read after the secret denies. */
  readPaths: string[];
  /** When true, run.sh must not force commit.gpgsign=false. */
  signCommits: boolean;
  /** Human-readable resolution notes (skipped grants, detections). */
  notes: string[];
}

/**
 * Read a configured secret ref. `op://vault/item/field` → `op read`; anything
 * else is a literal. Injectable reader for tests.
 */
export interface SecretAttempt {
  cmd: string;
  ok: boolean;
  /** Exit code / errno, timing, stderr excerpt — never the secret value. */
  detail: string;
}

export async function readSecretValue(
  value: string,
  reader: (cmd: string, args: string[], onAttempt?: (a: SecretAttempt) => void) => Promise<string | null> = fetchToken,
  onAttempt?: (a: SecretAttempt) => void,
): Promise<string | null> {
  const v = value.trim();
  if (v.length === 0) return null;
  if (v.startsWith("op://")) return reader("op", ["read", v], onAttempt);
  return v;
}

async function fetchToken(
  cmd: string,
  args: string[],
  onAttempt?: (a: SecretAttempt) => void,
): Promise<string | null> {
  // Two attempts with a generous window: a locked 1Password can hang the
  // first read past a short timeout, and a transient failure silently
  // degrades to "unauthenticated" (at one spawn the gh ref resolved while
  // the linear ref came back empty — 1Password was locked seconds earlier).
  // The final miss surfaces as the launcher's grant note.
  // Every attempt is reported via onAttempt (exit code, timing, stderr
  // excerpt — never the value) so spawn-time failures are diagnosable from
  // the run dir instead of being swallowed.
  for (let attempt = 0; attempt < 2; attempt++) {
    const started = Date.now();
    try {
      const { stdout } = await run(cmd, args, { timeout: 30_000 });
      const token = stdout.trim();
      onAttempt?.({
        cmd,
        ok: token.length > 0,
        detail: `exit 0, ${token.length} chars, ${Date.now() - started}ms` + (token.length > 0 ? "" : " (empty stdout)"),
      });
      if (token.length > 0) return token;
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string };
      onAttempt?.({
        cmd,
        ok: false,
        detail: `exit ${e.code ?? "?"}, ${Date.now() - started}ms, stderr: ${(e.stderr ?? e.message ?? "").slice(0, 300)}`,
      });
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 1_000));
  }
  return null;
}

/**
 * Locate 1Password SSH agent sockets (Group Container). No git-config
 * requirement — needed for SSH auth (pushes/fetches) whenever the gh grant
 * is on, and for signing when op-ssh-sign is configured.
 */
export function onePasswordAgentSockets(): string[] {
  const sockets: string[] = [];
  try {
    const gc = join(homedir(), "Library", "Group Containers");
    for (const entry of readdirSync(gc)) {
      if (!entry.endsWith(".com.1password")) continue;
      const t = join(gc, entry, "t");
      if (!existsSync(t)) continue;
      for (const name of ["agent.sock", "s.sock"]) {
        const p = join(t, name);
        if (existsSync(p)) sockets.push(p);
      }
    }
  } catch {
    // Group Containers unreadable — no agent grant.
  }
  return sockets;
}

/**
 * Detect a 1Password-backed git signing setup (global git config). Returns
 * the signing pubkey to re-allow for read (sockets come from
 * onePasswordAgentSockets).
 */
export async function onePasswordSigningPubKey(): Promise<string | undefined> {
  try {
    const { stdout: gpgsign } = await run("git", ["config", "--global", "commit.gpgsign"], { timeout: 5_000 });
    if (gpgsign.trim() !== "true") return undefined;
    const { stdout: program } = await run("git", ["config", "--global", "gpg.ssh.program"], { timeout: 5_000 });
    if (!program.includes("op-ssh-sign")) return undefined;
    const { stdout: key } = await run("git", ["config", "--global", "user.signingkey"], { timeout: 5_000 });
    const keyPath = key.trim();
    // Only file references point at a path we can re-allow; inline key blobs
    // (literally pasted pubkeys) need no file read.
    if (keyPath.startsWith("/") && existsSync(keyPath)) return keyPath;
  } catch {
    return undefined;
  }
  return undefined;
}

/** Resolve configured grants into gateway/broker inputs + profile allows. */
export async function resolveToolGrants(
  grants: ToolGrants,
  log?: (line: string) => void,
): Promise<ResolvedGrants> {
  const out: ResolvedGrants = {
    unixSockets: [],
    readPaths: [],
    signCommits: false,
    notes: [],
  };

  // Capture the last op failure detail for the launch note + the run-dir log.
  let lastSecretError = "";
  const onAttempt = (a: SecretAttempt): void => {
    log?.(`[secret-attempt] ok=${a.ok} ${a.detail}`);
    if (!a.ok) lastSecretError = a.detail;
  };

  if (grants.gh) {
    // Keep reading the legacy DEV_GH_TOKEN name as a fallback during the rename.
    const envToken = process.env.FADER_GH_TOKEN ?? process.env.DEV_GH_TOKEN;
    const envSet = envToken !== undefined;
    const token = envSet ? envToken : await readSecretValue(grants.ghToken ?? "", undefined, onAttempt);
    if (token) {
      out.ghToken = token;
    } else if (grants.ghToken && grants.ghToken.trim().length > 0 && !envSet) {
      // A ref is configured but didn't resolve — the misleading "no token
      // configured" would send the user to fix config that is already right
      // (a locked 1Password at spawn silently degrades this way).
      // The op stderr excerpt (captured by onAttempt) makes the cause visible
      // at launch instead of buried in a swallowed execFile error.
      out.notes.push(
        `grant gh: ghToken ref failed to resolve (is 1Password unlocked?) — or set FADER_GH_TOKEN; ` +
          "gh will be unauthenticated in workers (ssh pushes still work via the 1Password agent)" +
          (lastSecretError ? ` [${lastSecretError}]` : ""),
      );
    } else {
      out.notes.push(
        "grant gh: no token configured — set sandbox.toolGrants.ghToken (op:// ref) or FADER_GH_TOKEN; " +
          "gh will be unauthenticated in workers (ssh pushes still work via the 1Password agent)",
      );
    }
    // ssh pushes/fetches go through the 1Password agent regardless.
    const sockets = onePasswordAgentSockets();
    if (sockets.length > 0) out.unixSockets.push(...sockets);
    else out.notes.push("grant gh: no 1Password agent socket found — git-over-ssh will fail in workers");
  }

  if (grants.linear) {
    // Keep reading the legacy DEV_LINEAR_API_KEY name as a fallback during the rename.
    const envKey = process.env.FADER_LINEAR_API_KEY ?? process.env.DEV_LINEAR_API_KEY;
    const envSet = envKey !== undefined;
    const key = envSet ? envKey : await readSecretValue(grants.linearToken ?? "", undefined, onAttempt);
    if (key) {
      out.linearKey = key;
    } else if (grants.linearToken && grants.linearToken.trim().length > 0 && !envSet) {
      out.notes.push(
        `grant linear: linearToken ref failed to resolve (is 1Password unlocked?) — or set FADER_LINEAR_API_KEY; ` +
          "linear will be unauthenticated in workers" +
          (lastSecretError ? ` [${lastSecretError}]` : ""),
      );
    } else {
      out.notes.push(
        "grant linear: no key configured — set sandbox.toolGrants.linearToken (op:// ref) or FADER_LINEAR_API_KEY; " +
          "linear will be unauthenticated in workers",
      );
    }
  }

  if (grants.onePasswordSigning) {
    const sockets = onePasswordAgentSockets();
    for (const s of sockets) if (!out.unixSockets.includes(s)) out.unixSockets.push(s);
    if (sockets.length > 0) {
      const pubKey = await onePasswordSigningPubKey();
      out.signCommits = true;
      if (pubKey) out.readPaths.push(pubKey);
      else out.notes.push("grant 1Password signing: agent socket allowed, but user.signingkey is not an existing .pub file — verify git can read it");
    } else {
      out.notes.push("grant 1Password signing: no 1Password agent socket found — skipped");
    }
  }

  return out;
}
