import { mkdirSync, writeFileSync, existsSync, readFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SandboxPrepared } from "./types.ts";
import { SeatbeltBackend, envDenyPatterns } from "./seatbelt.ts";
import { spawnGatewayDetached } from "./gateway-proc.ts";
import { withGitMetadata } from "./policy.ts";
import { GH_CREDENTIAL_HOST, GH_UPLOADS_HOST } from "./gateway.ts";
import { certTrustEnv, generateTaskCert, writeCaBundle } from "./ca.ts";
import { verifyPlatformTrust } from "./trust.ts";
import { resolveToolGrants, type ResolvedGrants, type ToolGrants } from "./grants.ts";
import { writeSshConfig } from "./ssh.ts";

export interface SandboxLaunchContext {
  taskId: string;
  /** Writable implementation worktrees. */
  worktrees: string[];
  /** Read-only paths (review snapshots). */
  readOnlyPaths?: string[];
  /**
   * Read-only reference dirs (task.contextDirs). Reads are already allowed
   * by the broad read grant; listing them here only extends the .env
   * read-deny so a context dir can't become a secret side-channel.
   */
  contextDirs?: string[];
  /** Worker run dir (writable: events.jsonl, findings.md, gateway-port). */
  runDir: string;
  /**
   * Named tool grants (gh / linear / 1Password signing). Omit for workers
   * that need none of them (e.g. reviewers). See grants.ts for the security
   * model: ZERO-SECRET workers — the gateway MITM injects gh auth and the
   * linear broker attaches the key server-side; workers hold no credentials.
   * The keychain stays fully denied either way.
   */
  toolGrants?: ToolGrants;
}

export interface PreparedSandbox {
  gatewayPort: number;
  prefix: string[];
  prepared?: SandboxPrepared;
  /** Worker-private pi agent dir (PI_CODING_AGENT_DIR). */
  agentDir: string;
  /**
   * Launcher env (NON-secret): dummy tokens, endpoints, cert paths, and the
   * telemetry/version-check disable. Exposed at the top level so REVIEW
   * workers (no grants) get it too.
   */
  env: Record<string, string>;
  /** Resolved grants: NON-secret launcher env + git config + notes. */
  grants?: {
    /** Non-secret launcher env (dummy GH_TOKEN, broker endpoint, cert path). */
    env: Record<string, string>;
    signCommits: boolean;
    /** Env-scoped git config entries (e.g. url.insteadOf → ssh pushes). */
    gitConfig: Array<{ k: string; v: string }>;
    notes: string[];
  };
}

/**
 * Prepare a sandboxed worker launch: start the task gateway (detached,
 * task-scoped) and materialize the enforcement policy via the backend.
 * FAILS CLOSED: any backend unavailability throws — callers must not fall
 * back to running unsandboxed when the user did not disable the sandbox.
 */
export async function prepareSandbox(ctx: SandboxLaunchContext): Promise<PreparedSandbox> {
  const backend = new SeatbeltBackend();
  const avail = await backend.available();
  if (!avail.ok) {
    throw new Error(
      `sandbox backend "${backend.name}" unavailable: ${avail.reason} ` +
        `(use --sandbox=off to run without sandboxing)`,
    );
  }
  seedWorkerAgentDir(ctx.runDir);
  // Resolve grants BEFORE spawning the gateway: whether the gateway process
  // must host the linear broker / gh MITM (and with which secrets) is known
  // only after resolution. Secrets travel to the gateway via a one-time
  // stdin handshake — never disk, never env, never the worker.
  const grants: ResolvedGrants | undefined = ctx.toolGrants
    ? await resolveToolGrants(ctx.toolGrants, (line) => {
        // Spawn-time secret resolution is otherwise invisible (execFile errors
        // are swallowed); persist each attempt so failures are diagnosable
        // from the run dir. Values are never logged — only exit codes, timing
        // and stderr excerpts.
        try {
          appendFileSync(join(ctx.runDir, "grant-resolution.log"), `${new Date().toISOString()} ${line}\n`);
        } catch {
          // best-effort
        }
      })
    : undefined;

  // gh MITM: per-task leaf signed by the machine-local CA. The CA cert
  // (public) + macOS system roots land in the run dir as a bundle; leaf
  // key+cert are handed to the gateway via stdin and never touch
  // worker-readable storage. No token → no MITM (a dummy GH_TOKEN without
  // interception would break gh entirely).
  let mitmTls: { key: string; cert: string } | undefined;
  let caCertPath: string | undefined;
  if (grants?.ghToken) {
    try {
      const cert = await generateTaskCert([GH_CREDENTIAL_HOST, GH_UPLOADS_HOST]);
      mitmTls = { key: cert.leafKeyPem, cert: cert.leafCertPem };
      caCertPath = writeCaBundle(ctx.runDir, cert.caCertPem);
      // gh (Go >= 1.27) trusts the bundle via SSL_CERT_FILE, but gh-stack
      // v0.3.0 ships Go 1.26, which ignores that env var on macOS and uses
      // the platform verifier (keychain trust). Surface the one-time fix
      // instead of letting the agent discover the failure mid-task.
      const trust = await verifyPlatformTrust(cert.leafCertPem);
      if (!trust.trusted) {
        grants.notes.push(
          `grant gh: the local MITM CA is not trusted by macOS (${trust.detail}) — gh works, but gh-stack ` +
            `and other Go <1.27 tools will fail with a certificate error. Run: dev sandbox trust --install`,
        );
      }
    } catch (err) {
      grants.notes.push(
        `grant gh: TLS interception setup failed (${err instanceof Error ? err.message : String(err)}) — ` +
          "gh will be unauthenticated in workers",
      );
      grants.ghToken = undefined; // fail closed on the credential
    }
  }

  const gw = await spawnGatewayDetached(
    ctx.taskId,
    ctx.runDir,
    grants && (grants.ghToken || grants.linearKey)
      ? { ghToken: grants.ghToken, linearKey: grants.linearKey, mitmTls }
      : undefined,
    // ssh pushes (gh grant): the gateway's CONNECT proxy must accept port 22.
    ctx.toolGrants?.gh,
  );
  const gatewayPort = gw.gatewayPort;

  // Launcher env + git config: NON-secret capability pointers only.
  const launcherEnv: Record<string, string> = {};
  // Disable pi's phone-home at the SOURCE instead of silently denying it:
  // PI_SKIP_VERSION_CHECK skips the version check, PI_TELEMETRY=0 skips
  // install telemetry, and PI_OFFLINE skips the model-catalog refresh
  // (pi.dev/api/models/providers/<id> — gated ONLY by PI_OFFLINE; verified
  // live: it fired 3 approval dialogs at task start because its retries each
  // re-prompted the gateway). Model API calls (openrouter.ai) are NOT gated
  // by PI_OFFLINE. pi.dev phone-home is never a user decision.
  launcherEnv.PI_SKIP_VERSION_CHECK = "1";
  launcherEnv.PI_TELEMETRY = "0";
  launcherEnv.PI_OFFLINE = "1";
  const gitConfig: Array<{ k: string; v: string }> = [];
  if (grants) {
    // BOOT redirects must be gated on the GRANT, not on the broker/MITM
    // being up: when a key fails to resolve (e.g. 1Password locked at spawn,
    // verified live), the CLI must still boot and fail CLEANLY — otherwise
    // it reads the DENIED host config dir and dies with a misleading
    // "permission denied" before any auth check.
    //
    // Linear: ~/.config/linear is file-read denied (credentials.toml holds
    // the user's key) and the CLI reads it at startup whenever it exists —
    // a denied-but-existing file is fatal, even with LINEAR_API_KEY set
    // (verified live). Redirect XDG_CONFIG_HOME at a per-run dir so the
    // lookup finds nothing; the CLI then proceeds on the env key (broker
    // below) or fails cleanly with "No API key configured". gh is unaffected
    // (GH_CONFIG_DIR takes precedence over XDG). Host-side this shadows
    // nothing meaningful (~/.config/{git,linear.toml} absent).
    if (ctx.toolGrants?.linear) {
      const xdgConfigDir = join(ctx.runDir, "xdg-config");
      mkdirSync(xdgConfigDir, { recursive: true });
      launcherEnv.XDG_CONFIG_HOME = xdgConfigDir;
    }
    if (gw.linearBrokerPort !== undefined) {
      // The linear CLI's own endpoint override — workers call the broker,
      // which attaches the real key server-side. A DUMMY LINEAR_API_KEY is
      // still required: the CLI refuses to issue a request without one
      // (verified live — a missing credentials file yields "No API key
      // configured"). The broker overwrites the Authorization header
      // server-side, so the dummy never reaches Linear.
      launcherEnv.LINEAR_GRAPHQL_ENDPOINT = `http://localhost:${gw.linearBrokerPort}/graphql`;
      launcherEnv.LINEAR_API_KEY = "replaced-by-broker";
    }
    // gh: ~/.config/gh is file-read denied (hosts.yml holds the user's
    // token) and gh reads its config at STARTUP — under the deny it dies
    // with "failed to load config ... operation not permitted" before any
    // network call (verified live). A fresh per-run dir keeps the deny
    // intact while letting gh boot; it finds the dummy GH_TOKEN in env.
    if (ctx.toolGrants?.gh) {
      const ghConfigDir = join(ctx.runDir, "gh-config");
      mkdirSync(ghConfigDir, { recursive: true });
      launcherEnv.GH_CONFIG_DIR = ghConfigDir;
    }
    if (mitmTls && caCertPath) {
      // Dummy token so gh attempts the call; the gateway's MITM swaps in the
      // real Bearer token. The bundle contains the dev CA + macOS system
      // roots: Go >= 1.27 REPLACES its roots with SSL_CERT_FILE, so a
      // CA-only file would break tunneled (non-MITM) HTTPS. Go < 1.27
      // ignores SSL_CERT_FILE and uses the login-keychain trust instead.
      launcherEnv.GH_TOKEN = "replaced-by-gateway";
      Object.assign(launcherEnv, certTrustEnv(caCertPath));
    }
    if (ctx.toolGrants?.gh && grants.unixSockets.length > 0) {
      // git-over-ssh: gated on the GRANT + a discovered agent socket, NOT on
      // the MITM — pushes must work even when the token fails to resolve
      // (the grants note already promises "ssh pushes still work").
      // No direct egress hole, no ~/.ssh reads: ssh is routed through the
      // gateway's CONNECT proxy, host keys are pinned per-run, and auth goes
      // through the 1Password agent socket (IdentityAgent in the config — no
      // SSH_AUTH_SOCK env leaking the agent to other worker processes).
      // Prefer agent.sock over s.sock (the SSH agent is agent.sock).
      const agentSocket = grants.unixSockets.find((s) => s.endsWith("agent.sock")) ?? grants.unixSockets[0];
      if (agentSocket) {
        const ssh = await writeSshConfig(ctx.runDir, gatewayPort, agentSocket);
        if (ssh) {
          gitConfig.push({ k: "core.sshCommand", v: `ssh -F ${ssh.config}` });
          // url.<base>.insteadOf: redirect https remotes to ssh. The base is
          // built from parts — literal emails in source get mangled by tooling
          // redaction.
          const sshBase = "git" + String.fromCharCode(64) + "github.com:";
          gitConfig.push({ k: `url.${sshBase}.insteadOf`, v: "https://github.com/" });
          grants.notes.push(
            "grant gh: git pushes/fetches over ssh via the gateway proxy + 1Password agent (per-use approval on your screen)",
          );
        } else {
          grants.notes.push(
            "grant gh: could not pin github.com host keys (no ~/.ssh/known_hosts entry, keyscan failed) — git-over-ssh disabled; connect to github.com once from the host and restart",
          );
        }
      }
    }
  }

  const prepared = await backend.prepare(
    withGitMetadata({
      writablePaths: [...ctx.worktrees, ctx.runDir],
      readOnlyPaths: ctx.readOnlyPaths ?? [],
      sessionStorePath: join(ctx.runDir, "pi-agent", "sessions"),
      gatewayPort,
      linearBrokerPort: gw.linearBrokerPort,
      unixSockets: grants?.unixSockets,
      readPaths: grants?.readPaths,
      // .env copies in worktrees/snapshots/context dirs are for DEVELOPERS
      // (start services); agents are denied reads via the seatbelt profile.
      deniedFileReadPatterns: envDenyPatterns([
        ...ctx.worktrees,
        ...(ctx.readOnlyPaths ?? []),
        ...(ctx.contextDirs ?? []),
      ]),
    }),
  );
  return {
    gatewayPort,
    prefix: prepared.argvPrefix,
    prepared,
    agentDir: join(ctx.runDir, "pi-agent"),
    // Launcher env (dummy tokens, endpoints, telemetry off) — exposed at the
    // top level so REVIEW workers get it too: they have no grants, but the
    // telemetry/version-check disable must apply to every pi invocation.
    env: launcherEnv,
    grants: grants
      ? {
          env: launcherEnv,
          signCommits: grants.signCommits,
          gitConfig,
          notes: grants.notes,
        }
      : undefined,
  };
}

function sessionStore(): string {
  // Sandbox workers get a private agent dir under the run dir (PI_CODING_AGENT_DIR).
  return join("", "pi-agent", "sessions");
}

/**
 * Seed the worker's private pi agent dir: OpenRouter credential copied from
 * the user's auth store (or env). The sandbox denies read of the REAL agent
 * dir; everything pi needs (trust, settings, sessions, credentials) lives
 * inside the run dir instead.
 */
function seedWorkerAgentDir(runDir: string): void {
  const agentDir = join(runDir, "pi-agent");
  mkdirSync(agentDir, { recursive: true });
  const target = join(agentDir, "auth.json");
  if (existsSync(target)) return;
  const userAuth = join(homedir(), ".pi", "agent", "auth.json");
  try {
    if (existsSync(userAuth)) {
      writeFileSync(target, readFileSync(userAuth, "utf8"), { mode: 0o600 });
      return;
    }
  } catch {
    // fall through to env
  }
  if (process.env.OPENROUTER_API_KEY) {
    writeFileSync(
      target,
      JSON.stringify({ openrouter: { type: "api_key", key: process.env.OPENROUTER_API_KEY } }, null, 2),
      { mode: 0o600 },
    );
  }
  // No credential found: pi will fail with a clear auth error (fail closed
  // on capability, not silently).
}
