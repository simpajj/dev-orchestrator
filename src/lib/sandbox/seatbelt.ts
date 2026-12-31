import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import type { SandboxBackend, SandboxPolicy, SandboxPrepared } from "./types.ts";

const run = promisify(execFile);

/** Any file whose basename starts with `.env` is unreadable to workers. */
export const GLOBAL_ENV_DENY_PATTERN = "/\\.env[^/]*$";

/** Other tasks' worktrees live under this container; reopen only ours. */
export const WORKTREE_READ_DENY_PATTERN = "\\.worktrees/";

/**
 * macOS Seatbelt (sandbox-exec) backend.
 *
 * Behaviour this backend depends on (test/sandbox-seatbelt.test.ts):
 * - (deny network*) + targeted (allow network-outbound (to tcp "localhost:P"))
 *   blocks external egress (http_code 000 vs 200 unsandboxed). A bare
 *   (deny default) does not reliably cover network on this macOS build —
 *   the explicit deny is required.
 * - file-write outside allowed subpaths fails ("Operation not permitted").
 * - Profile parse/apply errors exit nonzero, so the backend fails closed.
 * - (deny mach-lookup (global-name "com.apple.securityd")) blocks keychain
 *   access (security CLI + git osxkeychain credential helper) inside the
 *   sandbox; HTTPS/TLS to allowlisted hosts still works (200).
 *   Without it, `security find-internet-password -s github.com` succeeds
 *   under this profile — mach RPC bypasses file-read denies entirely.
 * - (deny network*) also covers Unix domain socket connects (agent.sock etc.),
 *   which is what blocks 1Password's op-ssh-sign. Re-grant per-socket with
 *   (allow network-outbound (remote unix-socket (regex #"…$"))): a quoted
 *   literal path does not parse ("invalid argument", spaces or not) — the
 *   regex form is required. Paths containing spaces are fine inside #"…".
 * - Profile rules are last-match-wins for the operations they match: allows
 *   placed after deny lines poke precise holes (e.g. file-read of a specific
 *   denied subpath file).
 *
 * sandbox-exec is Apple-deprecated but functional; this backend is
 * replaceable behind SandboxBackend without touching orchestration.
 */

/**
 * Secrets the worker must not read (credential boundaries).
 *
 * pi's installation lives under ~/.pi/agent/install — a blanket deny of
 * ~/.pi/agent breaks pi's own exec. The worker uses its own agent dir
 * (PI_CODING_AGENT_DIR), so only the sensitive entries of the user's agent
 * dir need denies: credentials, sessions (other projects), and mutable state.
 */
export function deniedReadPaths(): string[] {
  const h = homedir();
  const agent = join(h, ".pi", "agent");
  return [
    join(agent, "auth.json"),
    join(agent, "sessions"),
    join(agent, "settings.json"),
    join(agent, "models-store.json"),
    // Model configuration: may hold literal apiKeys, header values, and
    // `!command` secret references (resolved like apiKey). Workers get a
    // sanitized copy (sandbox/models-json.ts) in their own agent dir, so the
    // host file stays worker-unreadable.
    join(agent, "models.json"),
    join(h, ".ssh"),
    join(h, ".aws"),
    join(h, ".netrc"),
    join(h, ".npmrc"),
    join(h, ".git-credentials"),
    join(h, ".docker"),
    join(h, ".kube"),
    join(h, ".config", "gh"), // GitHub token (hosts.yml)
    join(h, ".config", "linear"), // linear CLI stores its key in credentials.toml (plaintext) — workers reach Linear via the broker instead
    join(h, "Library", "Keychains"), // login/System keychain databases
    join(h, ".fader", "tls"), // local MITM CA private key (mints certs macOS trusts)
    join(h, ".dev", "tls"), // legacy pre-rename CA private key
    "/Library/Keychains",
  ];
}

/**
 * Seatbelt matches the resolved path: /var → /private/var, /tmp → /private/tmp
 * (an allow for /var/folders/… never matched). Canonicalize every path that
 * goes into the profile. realpathSync fails on not-yet-existing
 * paths (worker run dirs are created just-in-time), so canonicalize the
 * longest existing ancestor and re-attach the remainder. Exported for
 * policy.ts, which bakes canonical paths into regex-source write grants
 * (those must be canonical at construction time — a regex string cannot be
 * canonicalized afterwards).
 */
export function realPath(p: string): string {
  const parts = p.split("/").filter(Boolean);
  for (let i = parts.length; i > 0; i--) {
    const prefix = "/" + parts.slice(0, i).join("/");
    try {
      const resolved = realpathSync(prefix);
      const rest = parts.slice(i);
      return rest.length > 0 ? join(resolved, ...rest) : resolved;
    } catch {
      continue; // ancestor doesn't exist yet — try shorter
    }
  }
  return p;
}

/**
 * Ancestor metadata allows for re-opened paths inside denied subtrees.
 *
 * Seatbelt's subpath allow re-opens the run dir itself but not its parent
 * directories. Pi's auth-store locking and realpath() walk lstat() every
 * component, so a run dir under ~/.fader fails even though the run dir is
 * re-opened. Allow file-read-metadata (literal) on the exact ancestor
 * directories only: stat/lstat works, while directory listing, opening
 * files, and every sibling entry under the denied root stay denied.
 */
export function ancestorReadAllowPaths(
  readPaths: readonly string[],
  deniedPaths: readonly string[],
): string[] {
  const denied = [...new Set(deniedPaths.map(realPath))].sort((a, b) => b.length - a.length);
  const out = new Set<string>();
  for (const readPath of readPaths) {
    const real = realPath(readPath);
    const root = denied.find((candidate) => real.startsWith(candidate + "/"));
    if (root === undefined) continue;
    let current = dirname(real);
    while (current === root || current.startsWith(root + "/")) {
      out.add(current);
      if (current === root) break;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return [...out].sort();
}

/** Generate the profile text (pure — unit-tested). */
export function seatbeltProfile(policy: SandboxPolicy): string {
  const q = (p: string) => JSON.stringify(p);
  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    // process lifecycle
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    "(allow system-socket)",
    "(allow mach-lookup)",
    "(allow iokit-get-properties)",
    // filesystem: broad read, secrets denied (deny beats allow in seatbelt)
    "(allow file-read*)",
    ...deniedReadPaths().map((p) => `(deny file-read* (subpath ${q(realPath(p))}))`),
    // cross-task isolation: deny broad state/worktree containers first, then
    // re-open only this run's own paths below.
    ...(policy.deniedReadPaths ?? []).map((p) => `(deny file-read* (subpath ${q(realPath(p))}))`),
    ...(policy.deniedReadPatterns ?? []).map((p) => `(deny file-read* (regex #"${p}"))`),
    // Re-open the current worktree/run dir/context dirs. This must come
    // before the .env denies so a worktree allow cannot re-expose .env files.
    ...(policy.readPathSubpaths ?? []).map((p) => `(allow file-read* (subpath ${q(realPath(p))}))`),
    // Re-opened paths under a denied parent also need their ancestor
    // directories (literal) for lstat/realpath; contents stay denied.
    ...ancestorReadAllowPaths(
      policy.readPathSubpaths ?? [],
      policy.deniedReadPaths ?? [],
    ).map((p) => `(allow file-read-metadata (literal ${q(realPath(p))}))`),
    // policy-driven .env denies (after broad/worktree allows — last-match-wins):
    // root-level .env* files inside worktrees/snapshots. Copied for developers
    // to start services; agents are denied reads. The global pattern covers
    // .env* files in every directory, including other worktrees.
    ...(policy.deniedFileReadPatterns ?? []).map((p) => `(deny file-read* (regex #"${p}"))`),
    `(deny file-read* (regex #"${GLOBAL_ENV_DENY_PATTERN}"))`,
    // keychain: securityd is reached via mach RPC, which file-read denies do
    // not cover (`security find-internet-password -s github.com` succeeds
    // with the file denies alone — credential helpers like git's osxkeychain
    // could read and store the user's GitHub token). Deny the securityd XPC
    // service itself. TLS to allowlisted hosts is unaffected (trust evaluation
    // does not consult securityd; HTTPS still returns 200 under this deny).
    // SecurityServer is the legacy pre-10.7 name.
    '(deny mach-lookup (global-name "com.apple.securityd"))',
    '(deny mach-lookup (global-name "com.apple.SecurityServer"))',
    // targeted read grants (after denies — last-match-wins, see header):
    // e.g. git's signing pubkey inside the denied ~/.ssh
    ...(policy.readPaths ?? []).map((p) => `(allow file-read* (literal ${q(realPath(p))}))`),
    // filesystem: writes restricted to policy paths + minimum OS glue
    ...policy.writablePaths.map((p) => `(allow file-write* (subpath ${q(realPath(p))}))`),
    // regex-scoped writes: tool state files that live in the shared .git as
    // flat names (gh-stack's catalog + locks). A subpath grant would expose
    // all of .git (config holds credentials); the regex stays inside the
    // tool's own namespace. Entries are canonicalized+escaped at construction
    // (policy.ts) — emit verbatim.
    ...(policy.writablePathRegexps ?? []).map((re) => `(allow file-write* (regex #"${re}"))`),
    `(allow file-write* (subpath ${q(realPath(policy.sessionStorePath))}))`,
    // pi's project-trust bookkeeping (records trust decisions per cwd) —
    // narrow literals: ~/.pi/agent must stay non-writable (auth.json lives there)
    `(allow file-write* (literal ${q(realPath(join(homedir(), ".pi", "agent", "trust.json")))}))`,
    `(allow file-write* (literal ${q(realPath(join(homedir(), ".pi", "agent", "trust.json.lock")))}))`,
    `(allow file-write* (subpath ${q(realPath(join(tmpdir())))}))`,
    // user cache dirs: tools that ignore XDG redirect still work; caches are
    // low-sensitivity (credential files live in ~/.config/gh — denied below)
    `(allow file-write* (subpath ${q(realPath(join(homedir(), ".cache")))}))`,
    `(allow file-write* (subpath ${q(realPath(join(homedir(), "Library", "Caches")))}))`,
    `(allow file-write* (subpath "/private/tmp"))`,
    `(allow file-write* (subpath "/tmp"))`,
    `(allow file-write* (literal "/dev/null"))`,
    `(allow file-write* (literal "/dev/tty"))`,
    `(allow file-ioctl)`,
    // Read-only worktrees (plan-first / report-only runs): deny writes
    // explicitly after every broad write allow. Without this an overlapping
    // allow (e.g. a worktree under tmpdir or a cache dir) would let a
    // read-only worker mutate it. Last-match-wins.
    ...(policy.readOnlyPaths ?? []).map((p) => `(deny file-write* (subpath ${q(realPath(p))}))`),
    // network: explicit deny (required on this macOS build), then the
    // gateway + the linear credential broker (when the grant resolved a key)
    "(deny network*)",
    `(allow network-outbound (to tcp "localhost:${policy.gatewayPort}"))`,
    ...(policy.linearBrokerPort !== undefined
      ? [`(allow network-outbound (to tcp "localhost:${policy.linearBrokerPort}"))`]
      : []),
    // unix domain sockets: regex form required (quoted literal → invalid
    // argument), space-containing paths are fine inside #"…"; anchored to the
    // exact path so agent.sock does not match agent.sock.bak etc.
    ...(policy.unixSockets ?? []).map((p) => unixSocketAllowLine(realPath(p))),
  ];
  return lines.join("\n") + "\n";
}

/** Escape a path for embedding inside a seatbelt regex literal (#"…"). */
export function regexLiteral(p: string): string {
  return p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * File-read deny patterns for root-level .env* files under each root:
 * worktrees get .env copies for developers (start services); the worker's
 * seatbelt denies agents reads via these patterns. Anchored to the root so
 * only top-level env files match — nested package .env files are untouched.
 */
export function envDenyPatterns(roots: string[]): string[] {
  return roots.map((root) => `^${regexLiteral(realPath(root))}/\\.env`);
}

/** Emit the allow line for one outbound unix-socket connect. */
export function unixSocketAllowLine(realPathValue: string): string {
  return `(allow network-outbound (remote unix-socket (regex #"${regexLiteral(realPathValue)}$")))`;
}

/**
 * Probe the worker-crash class: pi's bash tool writes debug logs into
 * os.tmpdir() at launch; a profile that blocks those crashes the worker
 * (EPERM on /var/folders/…/T/pi-bash-*.log). Under a policy with
 * only a scratch writable path, open a tmpdir log file for append and clean
 * up. Returns { ok, detail } — ok=false means the profile would crash real
 * workers.
 */
export async function sandboxTmpProbe(policy: SandboxPolicy): Promise<{ ok: boolean; detail: string }> {
  const dir = mkdtempSync(join(tmpdir(), "fader-sbprobe-"));
  try {
    const profile = join(dir, "probe.sb");
    writeFileSync(profile, seatbeltProfile(policy));
    const probeFile = join(tmpdir(), `pi-bash-doctor-probe-${process.pid}.log`);
    try {
      await run("sandbox-exec", [
        "-f", profile, "/usr/bin/touch", probeFile,
      ], { timeout: 10_000 });
      if (!existsSync(probeFile)) {
        return { ok: false, detail: `probe file not created: ${probeFile}` };
      }
      return { ok: true, detail: "tmpdir write allowed under profile" };
    } catch (err) {
      return {
        ok: false,
        detail: `tmpdir write DENIED under profile: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      try {
        rmSync(probeFile, { force: true });
      } catch {
        // best effort
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export class SeatbeltBackend implements SandboxBackend {
  readonly name = "seatbelt";

  async available(): Promise<{ ok: boolean; reason?: string }> {
    try {
      await run("which", ["sandbox-exec"], { timeout: 10_000 });
      return { ok: true };
    } catch {
      return { ok: false, reason: "sandbox-exec not found on PATH (macOS only)" };
    }
  }

  async prepare(policy: SandboxPolicy): Promise<SandboxPrepared> {
    const dir = mkdtempSync(join(tmpdir(), "fader-sb-"));
    const profile = join(dir, "profile.sb");
    writeFileSync(profile, seatbeltProfile(policy));
    // Fail closed: if the profile cannot be applied, do not launch.
    try {
      await run("sandbox-exec", ["-f", profile, "/usr/bin/true"], { timeout: 10_000 });
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(
        `seatbelt profile failed to apply: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return {
      argvPrefix: ["sandbox-exec", "-f", profile],
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  }
}
