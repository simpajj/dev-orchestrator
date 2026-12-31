import { execFile } from "node:child_process";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { addAllowedHost } from "../lib/config.ts";
import {
  sandboxConfigAllowlist,
  persistGrant,
  type GatewaySecrets,
} from "../lib/sandbox/gateway-proc.ts";
import {
  startGateway,
  type ApprovalOutcome,
  type ApprovalRequestInfo,
  GH_CREDENTIAL_HOST,
  GH_UPLOADS_HOST,
  type GatewayHandle,
} from "../lib/sandbox/gateway.ts";
import { startLinearBroker } from "../lib/sandbox/broker.ts";
import { taskAllowedHostPolicy, taskAllowedHostPortMap } from "../lib/sandbox/allowed-hosts.ts";
import { findTaskAnywhere } from "../lib/state.ts";

const run = promisify(execFile);

/**
 * Internal: task-scoped egress gateway (detached, spawned by the launcher).
 * Argv: _gateway --task <id> --log <net-log.jsonl> [--port-file <path>]
 *          [--linear-port-file <path>] [--secrets-stdin]
 *
 * Secrets (gh token / Linear key / MITM leaf keypair) arrive via a one-time
 * stdin JSON handshake and live in memory only — never on disk, never in env.
 *
 * Approval: macOS dialog (Allow for this run / Always for this task /
 * Always for all tasks / Deny); 60s timeout → deny. Only a gateway spawned
 * by the orchestrator shows the dialog (FADER_SANDBOX_APPROVE); anything else
 * fails closed. "Always for all tasks" persists the host to
 * ~/.fader/config.json so every future gateway allows it.
 */
export async function cmdGateway(opts: {
  taskId: string;
  logPath: string;
  portFile?: string;
  linearPortFile?: string;
  secretsStdin?: boolean;
  /** gh grant: allow CONNECT tunnels to allowlisted hosts on port 22 (ssh pushes). */
  sshPort?: boolean;
  /** One-shot pass: no task record to watch for cleanup. */
  ephemeral?: boolean;
  /** Ephemeral gateway exits when this parent process is gone. */
  parentPid?: number;
}): Promise<void> {
  const secrets = opts.secretsStdin ? readSecretsFromStdin() : undefined;
  const task = findTaskAnywhere(opts.taskId);
  const grants = task?.sandboxGrants ?? [];
  const mitmActive = Boolean(secrets?.ghToken && secrets.mitmTls);
  // Per-profile allowlist entries are task-scoped and exact (no wildcards).
  // They union with the global list and may add non-default ports, e.g.
  // "[IP_ADDRESS]:{{port}}" for a local API target. They stay OUT of the
  // global-style allowlist so their exact-match semantics (and private/IP
  // exception) cannot spill onto subdomains.
  const initialTaskPolicy = taskAllowedHostPolicy(task?.sandboxAllowedHosts);
  const taskExplicitHosts = initialTaskPolicy.hosts;
  const taskExplicitHostPorts = taskAllowedHostPortMap(task?.sandboxAllowedHosts);
  // The MITM host is a gateway-controlled destination: implicitly allow it
  // (still destination-audited; auth comes from the gateway's memory).
  const allowlist = mitmActive
    ? [...new Set([GH_CREDENTIAL_HOST, GH_UPLOADS_HOST, ...sandboxConfigAllowlist()])]
    : sandboxConfigAllowlist();

  const handle: GatewayHandle = await startGateway({
    allowlist,
    // ssh pushes (gh grant): port 22 joins the default 443/80. Profile
    // host:port entries extend only their own host (explicitHostPorts).
    allowedPorts: opts.sshPort ? [443, 80, 22] : undefined,
    // Re-read config on every decision: editing ~/.fader/config.json applies
    // to running gateways without a restart. Task profile entries are fixed
    // at gateway start (a respawn picks up profile edits).
    getAllowlist: () =>
      mitmActive
        ? [...new Set([GH_CREDENTIAL_HOST, GH_UPLOADS_HOST, ...sandboxConfigAllowlist()])]
        : sandboxConfigAllowlist(),
    explicitAllowlist: taskExplicitHosts,
    explicitHostPorts: taskExplicitHostPorts,
    grants,
    persistGrant: (host) => persistGrant(opts.taskId, host),
    approve: async (host, port, info) => {
      // The macOS dialog is the single approval surface for both interactive
      // and headless workers: it runs in the gateway process (orchestrator-
      // side, outside the worker's sandbox), so the decision channel is
      // inherently unforgeable — no sealing machinery needed.
      const outcome = await approvalDialog(opts.taskId, host, port, info);
      if (outcome.decision === "global") {
        try {
          addAllowedHost(host);
        } catch {
          // Global config write failed; still honor the user's choice for
          // this task. The task-scoped grant below will apply.
        }
      }
      return outcome;
    },
    logPath: opts.logPath,
    log: (line) => console.error(line),
    credentialHosts: mitmActive ? [GH_CREDENTIAL_HOST, GH_UPLOADS_HOST] : undefined,
    credentialToken: secrets?.ghToken,
    mitmTls: secrets?.mitmTls,
  });

  let linearBrokerPort: number | undefined;
  if (secrets?.linearKey) {
    const broker = await startLinearBroker({ apiKey: secrets.linearKey, log: (line) => console.error(line) });
    linearBrokerPort = broker.port;
    console.error(`[linear-broker] task ${opts.taskId} listening on [::1]:${broker.port}`);
  }

  if (opts.linearPortFile && linearBrokerPort !== undefined) {
    writeFileSync(opts.linearPortFile, String(linearBrokerPort));
  }
  if (opts.portFile) {
    writeFileSync(opts.portFile, String(handle.port));
  }
  console.error(`[gateway] task ${opts.taskId} listening on [::1]:${handle.port}`);

  // Task-scoped lifetime: exit when the task disappears (clean) or on TERM.
  const shutdown = async (): Promise<void> => {
    await handle.close();
    process.exit(0);
  };

  // --- one-time stdin handshake -------------------------------------------

  /**
   * Read the secrets JSON from stdin (written once by the orchestrator at
   * spawn; bounded). Absent/invalid stdin → undefined: the gateway still
   * runs as a pure tunnel (fail closed on credentials, open on plumbing).
   */
  function readSecretsFromStdin(): GatewaySecrets | undefined {
    try {
      const raw = readFileSync(0, "utf8"); // fd 0, single bounded read at EOF
      if (raw.trim().length === 0 || raw.length > 256 * 1024) return undefined;
      return JSON.parse(raw) as GatewaySecrets;
    } catch {
      return undefined;
    }
  }
  process.on("SIGTERM", () => void shutdown());
  if (opts.ephemeral) {
    // One-shot passes have a synthetic task id with no state record. The
    // caller kills this gateway when Pi exits normally; the parent check
    // covers a crash or a cancelled fader ui generation.
    if (opts.parentPid !== undefined && opts.parentPid > 1) {
      const parentPid = opts.parentPid;
      const watchParent = setInterval(() => {
        try {
          process.kill(parentPid, 0);
        } catch {
          void shutdown();
        }
      }, 2_000);
      watchParent.unref();
    }
  } else {
    // Task-scoped lifetime: exit when the task disappears (clean).
    const watch = setInterval(() => {
      if (!findTaskAnywhere(opts.taskId)) void shutdown();
    }, 10_000);
    watch.unref();
  }
}

// --- approval dialog ---------------------------------------------------------

/** Escape a string for safe embedding in an AppleScript double-quoted literal. */
function asEscape(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
}

/**
 * The approval prompt text: who asks, what it wants to reach, and what each
 * choice means. For plain HTTP forwards the full request line (path + query)
 * is visible; for HTTPS tunnels only host:port — the gateway is a
 * destination-level proxy and does not decrypt TLS.
 */
export function approvalPromptText(
  taskId: string,
  host: string,
  port: number,
  info?: ApprovalRequestInfo,
): string {
  const lines = [`Worker "${taskId}" wants to reach:`, "", `  ${host}:${port}`];
  if (info?.url) {
    lines.push(`  ${info.method ?? "GET"} ${info.url}`);
  }
  lines.push(
    "Choose an access level:",
    "  Allow for this run — until this task's gateway restarts",
    "  Always for this task — remembered for this task only",
    "  Always for all tasks — added to ~/.fader/config.json",
    "  Deny — the request fails (the worker will report it)",
    "",
    "No answer within 60s denies (fail closed).",
  );
  return lines.join("\n");
}

/**
 * Build the AppleScript for the approval dialog. Plain AppleScript:
 * `choose from list` (display dialog caps at 3 buttons — error -50).
 * NSAlert styling was tried and reverted: from a faceless osascript process
 * it must fight for activation (policy, runloop pump, makeKeyAndOrderFront)
 * and still arrived without focus (Dock bounce), while plain AppleScript
 * dialogs are presented by the AppleScript runtime itself and front
 * reliably. Extracted for testing — the parse logic must match the choice
 * list exactly.
 */
export function approvalScript(taskId: string, host: string, port: number, info?: ApprovalRequestInfo): string {
  const choices = ["Allow for this run", "Always for this task", "Always for all tasks", "Deny"];
  const text = asEscape(approvalPromptText(taskId, host, port, info));
  return [
    `set theChoices to {"${choices.join('", "')}"}`,
    `set theChoice to choose from list theChoices with title "fader sandbox" with prompt "${text}" default items {"Allow for this run"} OK button name "Allow" cancel button name "Deny"`,
    "if theChoice is false then",
    `  return "decision:deny"`,
    "end if",
    `return "decision:" & (item 1 of theChoice)`,
  ].join("\n");
}

const CHOICE_DECISIONS: Record<string, ApprovalOutcome["decision"]> = {
  "Allow for this run": "once",
  "Always for this task": "always",
  "Always for all tasks": "global",
  Deny: "deny",
};

const APPROVAL_TIMEOUT_MS = 60_000;

/**
 * The macOS approval dialog — the single approval surface for both
 * interactive and headless workers. `choose from list` (display dialog
 * caps at 3 buttons) with a Node-side timeout: the osascript process is
 * killed after 60s and the absence of a decision means deny (fail closed
 * — an away-from-keyboard user never opens a tunnel they never saw).
 */
async function approvalDialog(
  taskId: string,
  host: string,
  port: number,
  info?: ApprovalRequestInfo,
): Promise<ApprovalOutcome> {
  if (process.env.FADER_SANDBOX_APPROVE !== "true") {
    // The gateway is spawned by the orchestrator with this set; anything
    // else (manual runs, CI) has no user watching — fail closed, and say
    // so in the audit: a silent skip is not a user decision.
    return { decision: "deny", surface: "none" };
  }
  const script = approvalScript(taskId, host, port, info);
  try {
    const { stdout } = await run("osascript", ["-e", script], { timeout: APPROVAL_TIMEOUT_MS + 5_000 });
    const m = stdout.match(/^decision:(.+)$/m);
    const decision = m?.[1] ?? "";
    if (decision in CHOICE_DECISIONS) {
      return { decision: CHOICE_DECISIONS[decision]!, surface: "macos-dialog" };
    }
    // Unrecognized output: fail closed.
    return { decision: "deny", surface: "macos-dialog" };
  } catch (err) {
    // execFile timeout (killed, no answer) → "timeout"; anything else
    // (user cancel, osascript unavailable) → deny. Both fail closed.
    const killed = (err as NodeJS.ErrnoException & { killed?: boolean }).killed === true;
    return { decision: killed ? "timeout" : "deny", surface: "macos-dialog" };
  }
}
