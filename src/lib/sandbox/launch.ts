import { mkdirSync, writeFileSync, existsSync, readFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SandboxPrepared } from "./types.ts";
import {
  SeatbeltBackend,
  WORKTREE_READ_DENY_PATTERN,
  envDenyPatterns,
} from "./seatbelt.ts";
import { spawnGatewayDetached } from "./gateway-proc.ts";
import { withGitMetadata } from "./policy.ts";
import { GH_CREDENTIAL_HOST, GH_UPLOADS_HOST } from "./gateway.ts";
import { certTrustEnv, generateTaskCert, writeCaBundle } from "./ca.ts";
import { verifyPlatformTrust } from "./trust.ts";
import { resolveToolGrants, type ResolvedGrants, type ToolGrants } from "./grants.ts";
import { writeSshConfig } from "./ssh.ts";
import { seedModelsConfig } from "./models-json.ts";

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
  /** Worker run dir (writable: monitor/handoff/ask_human IPC, gateway-port). */
  runDir: string;
  /**
   * One-shot sandboxed pass with no task record (walkthrough, retro
   * analyzer). The gateway must not use the task-lifetime watcher: there is
   * no state entry for the synthetic task id, so it would exit after 10s.
   */
  ephemeral?: boolean;
  /**
   * Named tool grants (gh / linear / 1Password signing). Omit for workers
   * that need none of them (e.g. reviewers). See grants.ts for the security
   * model: zero-secret workers — the gateway MITM injects gh auth and the
   * linear broker attaches the key server-side; workers hold no credentials.
   * The keychain stays fully denied either way.
   */
  toolGrants?: ToolGrants;
}

export interface PreparedSandbox {
  gatewayPort: number;
  /** Detached gateway pid, for host-side cleanup by short-lived callers. */
  gatewayPid?: number;
  prefix: string[];
  prepared?: SandboxPrepared;
  /** Worker-private pi agent dir (PI_CODING_AGENT_DIR). */
  agentDir: string;
  /**
   * Launcher env (non-secret): dummy tokens, endpoints, cert paths, and the
   * telemetry/version-check disable. Exposed at the top level so review
   * workers (no grants) get it too.
   */
  env: Record<string, string>;
  /** Resolved grants: non-secret launcher env + git config + notes. */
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
 * fails closed: any backend unavailability throws — callers must not fall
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
  // Resolve grants before spawning the gateway: whether the gateway process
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
            `and other Go <1.27 tools will fail with a certificate error. Run: fader sandbox trust --install`,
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
    ctx.ephemeral === true,
  );
  const gatewayPort = gw.gatewayPort;

  // Launcher env + git config: non-secret capability pointers only.
  const launcherEnv: Record<string, string> = {};
  // Disable pi's phone-home at the source instead of silently denying it:
  // PI_SKIP_VERSION_CHECK skips the version check, PI_TELEMETRY=0 skips
  // install telemetry, and PI_OFFLINE skips the model-catalog refresh
  // (pi.dev/api/models/providers/<id> — gated only by PI_OFFLINE; it fired 3
  // approval dialogs at task start because its retries each re-prompted the
  // gateway). Model API calls (openrouter.ai) are not gated by PI_OFFLINE.
  // pi.dev phone-home is never a user decision.
  launcherEnv.PI_SKIP_VERSION_CHECK = "1";
  launcherEnv.PI_TELEMETRY = "0";
  launcherEnv.PI_OFFLINE = "1";
  const gitConfig: Array<{ k: string; v: string }> = [];
  if (grants) {
    // Startup redirects must be gated on the grant, not on the broker/MITM
    // being up: when a key fails to resolve (e.g. 1Password locked at spawn),
    // the CLI must still boot and fail cleanly — otherwise it reads the
    // denied host config dir and dies with a misleading "permission denied"
    // before any auth check.
    //
    // Linear: ~/.config/linear is file-read denied (credentials.toml holds
    // the user's key) and the CLI reads it at startup whenever it exists —
    // a denied-but-existing file is fatal, even with LINEAR_API_KEY set.
    // Redirect XDG_CONFIG_HOME at a per-run dir so the lookup finds nothing;
    // the CLI then proceeds on the env key (broker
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
      // which attaches the real key server-side. A dummy LINEAR_API_KEY is
      // still required: the CLI refuses to issue a request without one
      // (a missing credentials file yields "No API key configured"). The
      // broker overwrites the Authorization header
      // server-side, so the dummy never reaches Linear.
      launcherEnv.LINEAR_GRAPHQL_ENDPOINT = `http://localhost:${gw.linearBrokerPort}/graphql`;
      launcherEnv.LINEAR_API_KEY = "replaced-by-broker";
    }
    // gh: ~/.config/gh is file-read denied (hosts.yml holds the user's
    // token) and gh reads its config at startup — under the deny it dies
    // with "failed to load config ... operation not permitted" before any
    // network call. A fresh per-run dir keeps the deny intact while letting
    // gh boot; it finds the dummy GH_TOKEN in env.
    if (ctx.toolGrants?.gh) {
      const ghConfigDir = join(ctx.runDir, "gh-config");
      mkdirSync(ghConfigDir, { recursive: true });
      launcherEnv.GH_CONFIG_DIR = ghConfigDir;
    }
    if (mitmTls && caCertPath) {
      // Dummy token so gh attempts the call; the gateway's MITM swaps in the
      // real Bearer token. The bundle contains the fader CA + macOS system
      // roots: Go >= 1.27 replaces its roots with SSL_CERT_FILE, so a
      // CA-only file would break tunneled (non-MITM) HTTPS. Go < 1.27
      // ignores SSL_CERT_FILE and uses the login-keychain trust instead.
      launcherEnv.GH_TOKEN = "replaced-by-gateway";
      Object.assign(launcherEnv, certTrustEnv(caCertPath));
    }
    if (ctx.toolGrants?.gh && grants.unixSockets.length > 0) {
      // git-over-ssh: gated on the grant + a discovered agent socket, not on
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

  // Read isolation: deny the orchestrator state tree and all sibling task
  // worktrees, then reopen only this task's own run dir, worktrees, review
  // snapshots and context dirs. All worktrees are writable for normal runs;
  // plan/read-only runs put them in readOnlyPaths instead.
  const readable = [
    ...ctx.worktrees,
    ...(ctx.readOnlyPaths ?? []),
    ctx.runDir,
    ...(ctx.contextDirs ?? []),
  ];
  const prepared = await backend.prepare(
    withGitMetadata({
      writablePaths: [...ctx.worktrees, ctx.runDir],
      readOnlyPaths: ctx.readOnlyPaths ?? [],
      sessionStorePath: join(ctx.runDir, "pi-agent", "sessions"),
      gatewayPort,
      linearBrokerPort: gw.linearBrokerPort,
      unixSockets: grants?.unixSockets,
      readPaths: grants?.readPaths,
      deniedReadPaths: [join(homedir(), ".fader"), join(homedir(), ".dev")],
      deniedReadPatterns: [WORKTREE_READ_DENY_PATTERN],
      readPathSubpaths: [...new Set(readable)],
      // .env copies in worktrees/snapshots/context dirs are for developers
      // (start services); agents are denied reads via the seatbelt profile.
      // A global .env deny in seatbeltProfile covers every other directory.
      deniedFileReadPatterns: envDenyPatterns([
        ...ctx.worktrees,
        ...(ctx.readOnlyPaths ?? []),
        ...(ctx.contextDirs ?? []),
      ]),
    }),
  );
  return {
    gatewayPort,
    ...(gw.pid !== undefined ? { gatewayPid: gw.pid } : {}),
    prefix: prepared.argvPrefix,
    prepared,
    agentDir: join(ctx.runDir, "pi-agent"),
    // Launcher env (dummy tokens, endpoints, telemetry off) — exposed at the
    // top level so review workers get it too: they have no grants, but the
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
 * the user's auth store (or env), the host's cached model catalog, and the
 * request-shaping subset of the host's models.json (per-model compat/routing
 * and overrides). The sandbox denies read of the real agent dir; everything
 * pi needs (trust, settings, sessions, credentials, model catalog, model
 * configuration) lives inside the run dir instead.
 */
export function seedWorkerAgentDir(
  runDir: string,
  hostAgentDir: string = join(homedir(), ".pi", "agent"),
): void {
  const agentDir = join(runDir, "pi-agent");
  mkdirSync(agentDir, { recursive: true });
  seedWorkerAuth(agentDir, hostAgentDir);
  seedWorkerModelCatalog(agentDir, hostAgentDir);
  // Host models.json overrides (e.g. openRouterRouting.ignore) are invisible
  // to the worker otherwise: pi reads them from its own agent dir only.
  seedModelsConfig(agentDir, [join(hostAgentDir, "models.json")]);
}

function seedWorkerAuth(agentDir: string, hostAgentDir: string): void {
  const target = join(agentDir, "auth.json");
  if (existsSync(target)) return;
  const userAuth = join(hostAgentDir, "auth.json");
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

/**
 * Copy the host's cached pi.dev model catalog into the worker's agent dir.
 *
 * PI_OFFLINE=1 stops pi from refreshing that catalog (pi.dev is not an
 * allowed sandbox host), and the host models-store.json is read-denied, so
 * without this copy the worker only sees the catalog bundled with the
 * installed pi release. Models newer than that release (e.g.
 * deepseek/deepseek-v4.1-flash-1214) then resolve to pi's "custom model id"
 * fallback, which borrows another model's context window, token limit, cost
 * and thinking/compat metadata. Best effort: pi still works from its bundled
 * catalog if the copy fails.
 */
function seedWorkerModelCatalog(agentDir: string, hostAgentDir: string): void {
  const source = join(hostAgentDir, "models-store.json");
  const target = join(agentDir, "models-store.json");
  try {
    if (!existsSync(source)) return;
    const content = readFileSync(source, "utf8");
    if (existsSync(target) && readFileSync(target, "utf8") === content) return;
    writeFileSync(target, content, { mode: 0o600 });
  } catch {
    // Best effort — the worker falls back to the bundled catalog.
  }
}
