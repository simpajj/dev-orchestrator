import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * git-over-ssh for sandboxed workers — the missing half of the gh grant's
 * push path (48de728 claimed "ssh pushes via the 1Password agent" but never
 * wired it: port 22 was seatbelt-denied, SSH_AUTH_SOCK never set, ~/.ssh
 * unreadable).
 *
 * Design: NO direct egress hole and NO ~/.ssh reads. ssh is routed through
 * the gateway's CONNECT proxy (ProxyCommand nc), host keys are pinned from
 * the host's own known_hosts, and auth goes through the 1Password agent
 * socket via IdentityAgent — keys never leave 1Password, each use can show
 * an approval dialog on the developer's screen. The per-run config means
 * the worker never sees the host's ~/.ssh/config (which may name internal
 * hosts) and no SSH_AUTH_SOCK env leaks the agent to other processes.
 */

/**
 * github.com's SSH host keys, pinned from the host's own known_hosts (the
 * user has connected before — those entries are the ground truth). Fallback:
 * ssh-keyscan from the orchestrator (trusted, unsandboxed; TOFU at launch
 * time). Returns undefined when neither works — the ssh path then stays
 * disabled (fail closed) with a launch note.
 */
export async function githubHostKeyEntries(
  knownHostsPath = join(homedir(), ".ssh", "known_hosts"),
): Promise<string | undefined> {
  try {
    const { stdout } = await run("ssh-keygen", ["-F", "github.com", "-f", knownHostsPath]);
    const lines = stdout.split("\n").filter((l) => l.length > 0 && !l.startsWith("#"));
    if (lines.length > 0) return lines.join("\n") + "\n";
  } catch {
    // not found / no known_hosts — fall through to keyscan
  }
  try {
    const { stdout } = await run("ssh-keyscan", ["-t", "ed25519,ecdsa", "github.com"], { timeout: 10_000 });
    const lines = stdout.split("\n").filter((l) => l.startsWith("github.com "));
    if (lines.length > 0) return lines.join("\n") + "\n";
  } catch {
    // no network / keyscan failed
  }
  return undefined;
}

/**
 * Write the per-run ssh config + pinned known_hosts. Returns the paths for
 * core.sshCommand, or undefined when host keys could not be pinned (ssh
 * would fail closed on verification, so the config is not written and the
 * insteadOf redirect is skipped — pushes fail loudly rather than silently
 * trusting an unpinned key).
 */
export async function writeSshConfig(
  runDir: string,
  gatewayPort: number,
  agentSocket: string,
  opts: { keys?: string } = {},
): Promise<{ config: string; knownHosts: string } | undefined> {
  const keys = opts.keys ?? (await githubHostKeyEntries());
  if (!keys) return undefined;
  const knownHosts = join(runDir, "known_hosts");
  writeFileSync(knownHosts, keys, { mode: 0o600 });
  const config = join(runDir, "ssh.config");
  writeFileSync(
    config,
    [
      "Host github.com",
      "  User git",
      // Quoted: the Group Container path ("…/Group Containers/…") contains a space.
      `  IdentityAgent "${agentSocket}"`,
      `  ProxyCommand nc -X connect -x localhost:${gatewayPort} %h %p`,
      `  UserKnownHostsFile "${knownHosts}"`,
      "  StrictHostKeyChecking yes",
      "  BatchMode yes",
      "  PreferredAuthentications publickey",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return { config, knownHosts };
}
