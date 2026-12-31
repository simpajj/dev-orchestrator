import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.ts";
import { findTaskAnywhere, upsertTask, type Task } from "../state.ts";

/**
 * Gateway lifecycle helpers. One gateway per task (workflow-scoped, not
 * per-run); approvals cached at task scope and persisted into task state so
 * an orchestrator restart keeps grants. Grants never shared across tasks.
 */

/**
 * Secrets handed to the gateway process at spawn: the gh token the MITM
 * injects, the Linear key the broker attaches, and the per-task leaf keypair
 * it presents. Transport is a one-time stdin handshake — never on disk,
 * never in env (same-user processes can read other processes' env via
 * `launchctl procinfo`; a detached child's stdin pipe they cannot), never on
 * a command line. The gateway holds them in memory only.
 */
export interface GatewaySecrets {
  ghToken?: string;
  linearKey?: string;
  mitmTls?: { key: string; cert: string };
}

export interface GatewayPorts {
  gatewayPort: number;
  /** Present when a linearKey was provided (broker hosted in the gateway). */
  linearBrokerPort?: number;
  /** Detached gateway pid (host-side cleanup; absent if the child has no pid). */
  pid?: number;
}

export function gatewaySpawnArgs(
  taskId: string,
  logPath: string,
  portFile?: string,
  linearPortFile?: string,
  secretsStdin?: boolean,
  sshPort?: boolean,
  ephemeral?: boolean,
  parentPid?: number,
): string[] {
  const cliPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cli.ts");
  const args = [process.execPath, cliPath, "_gateway", "--task", taskId, "--log", logPath];
  if (portFile) args.push("--port-file", portFile);
  if (linearPortFile) args.push("--linear-port-file", linearPortFile);
  if (secretsStdin) args.push("--secrets-stdin");
  if (sshPort) args.push("--ssh-port");
  // One-shot read-only passes (walkthrough, retro analyzer) have no task
  // record. Without this the task-lifetime watcher exits the gateway after
  // 10s and long model runs fail mid-stream.
  if (ephemeral) {
    args.push("--ephemeral");
    // The caller kills the gateway when Pi exits normally. This covers the
    // crash/quit case: an ephemeral gateway exits when its parent is gone.
    if (parentPid !== undefined && parentPid > 1) args.push("--parent-pid", String(parentPid));
  }
  return args;
}

/** Spawn a detached gateway; resolves once it writes its port file(s). */
export async function spawnGatewayDetached(
  taskId: string,
  runDir: string,
  secrets?: GatewaySecrets,
  sshPort?: boolean,
  ephemeral?: boolean,
): Promise<GatewayPorts> {
  const portFile = join(runDir, "gateway-port");
  const linearPortFile = join(runDir, "linear-broker-port");
  const logPath = join(runDir, "net-log.jsonl");
  const withSecrets = secrets !== undefined;
  const [nodeBin, ...args] = gatewaySpawnArgs(
    taskId,
    logPath,
    portFile,
    withSecrets ? linearPortFile : undefined,
    withSecrets,
    sshPort,
    ephemeral,
    process.pid,
  );
  if (!nodeBin) throw new Error("gateway spawn args missing executable");
  const child: ChildProcess = spawn(nodeBin, args, {
    detached: true,
    stdio: withSecrets ? ["pipe", "ignore", "ignore"] : "ignore",
    // The approval dialog is only shown when the orchestrator spawned the
    // gateway (a user is watching). Manual gateway runs fail closed.
    env: { ...process.env, FADER_SANDBOX_APPROVE: "true" },
  });
  child.unref();
  // One-time stdin handshake: the child reads a single JSON blob at startup
  // and closes. Nothing secret is written to disk or env; if the child fails
  // to start, the write may EPIPE — harmless (fail closed below on the
  // missing port file).
  if (withSecrets && child.stdin) {
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(secrets));
  }

  // Wait for the port file (fail closed after a bounded window).
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const { readFileSync, existsSync } = await import("node:fs");
      if (existsSync(portFile)) {
        const port = Number.parseInt(readFileSync(portFile, "utf8").trim(), 10);
        if (Number.isFinite(port) && port > 0) {
          // Record the pid so the supervisor can stop the gateway later.
          const task = findTaskAnywhere(taskId);
          if (task && task.gatewayPid !== child.pid) {
            task.gatewayPid = child.pid ?? undefined;
            const root = task.repos?.[0]?.repoRoot;
            if (root) upsertTask(root, task);
          }
          const linearBrokerPort = existsSync(linearPortFile)
            ? Number.parseInt(readFileSync(linearPortFile, "utf8").trim(), 10)
            : undefined;
          return {
            gatewayPort: port,
            ...(child.pid !== undefined ? { pid: child.pid } : {}),
            linearBrokerPort: linearBrokerPort !== undefined && Number.isFinite(linearBrokerPort) && linearBrokerPort > 0
              ? linearBrokerPort
              : undefined,
          };
        }
      }
    } catch {
      // retry
    }
    if (Date.now() > deadline) {
      try {
        child.kill();
      } catch {
        // already gone
      }
      throw new Error("gateway did not start within 10s");
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Stop the task's gateway (workflow terminal). Never kills anything else. */
export function killGatewayForTask(task: Task): void {
  if (!task.gatewayPid) return;
  try {
    process.kill(task.gatewayPid, "SIGTERM");
  } catch {
    // already gone
  }
}

export function taskGrantsOf(task: Task): string[] {
  return task.sandboxGrants ?? [];
}

export function persistGrant(taskId: string, host: string): void {
  const task = findTaskAnywhere(taskId);
  if (!task) return;
  const grants = new Set(task.sandboxGrants ?? []);
  grants.add(host);
  task.sandboxGrants = [...grants].sort();
  const root = task.repos?.[0]?.repoRoot;
  if (root) upsertTask(root, task);
}

export function sandboxConfigAllowlist(): string[] {
  const config = loadConfig();
  const user = config.sandbox?.allowedHosts ?? [];
  // Defaults are essential (OpenRouter, npm, GitHub raw). Merging prevents
  // an "Always (all tasks)" click from silently removing them.
  return [...new Set([...DEFAULT_ALLOWED_HOSTS, ...user])];
}

export const DEFAULT_ALLOWED_HOSTS = [
  "openrouter.ai",
  "eu.openrouter.ai",
  "registry.npmjs.org",
  "raw.githubusercontent.com",
];
