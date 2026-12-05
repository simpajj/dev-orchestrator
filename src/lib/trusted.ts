/**
 * Supervisor-owned run artifacts.
 *
 * Worker run dirs are writable by the sandboxed worker, so anything the
 * unsandboxed supervisor writes there can be redirected with symlinks or
 * forged outright. This module keeps authoritative artifacts in a sibling
 * `.trusted` tree that is outside every worker-writable path:
 *
 *   .../workers/<task>/<run>/          worker-writable run dir
 *   .../workers/<task>/.trusted/<id>/  supervisor-owned, never worker-writable
 *
 * Legacy runs without trusted artifacts fall back to their run dir for reads;
 * new runs always write the authoritative copy here.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

/** Deterministic trusted dir for one run dir (recovery runs get their own). */
export function trustedRunDir(runDir: string): string {
  const abs = resolve(runDir);
  const parts = abs.split(sep);
  const workersAt = parts.lastIndexOf("workers");
  const base =
    workersAt >= 0 && parts.length > workersAt + 2
      ? join(parts.slice(0, workersAt + 2).join(sep), ".trusted")
      : join(dirname(abs), ".trusted");
  const hash = createHash("sha256").update(abs).digest("hex").slice(0, 12);
  return join(base, `${basename(abs)}-${hash}`);
}

export function ensureTrustedRunDir(runDir: string): string {
  const dir = trustedRunDir(runDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function trustedPath(runDir: string, ...parts: string[]): string {
  return join(trustedRunDir(runDir), ...parts);
}

export function trustedRunShPath(runDir: string): string {
  return trustedPath(runDir, "run.sh");
}

export function trustedEnvShPath(runDir: string): string {
  return trustedPath(runDir, "env.sh");
}

export function trustedEventsPath(runDir: string): string {
  return trustedPath(runDir, "events.jsonl");
}

export function trustedExitCodePath(runDir: string): string {
  return trustedPath(runDir, "exit-code");
}

export function trustedExecutionPath(runDir: string): string {
  return trustedPath(runDir, "execution.json");
}

export function trustedCheckpointPath(runDir: string): string {
  return trustedPath(runDir, "checkpoint.json");
}

export function trustedUsagePath(runDir: string): string {
  return trustedPath(runDir, "subagent-usage.jsonl");
}

export function trustedSubagentRoot(runDir: string): string {
  return trustedPath(runDir, "subagents");
}

/**
 * Replace a sandbox-exec prefix whose profile lives in the worker-writable
 * system tmp dir with a copy in the trusted run tree. The running process is
 * unaffected, but recovery/relaunch would otherwise reuse a mutable profile.
 */
export function trustedSandboxPrefix(prefix: string[], runDir: string): string[] {
  if (prefix[0] !== "sandbox-exec" || prefix[1] !== "-f" || !prefix[2]) return prefix;
  const content = safeReadFile(prefix[2]);
  if (content === null) {
    throw new Error(`cannot read sandbox profile for trusted copy: ${prefix[2]}`);
  }
  const trustedDir = ensureTrustedRunDir(runDir);
  const profile = join(trustedDir, "profile.sb");
  writeFileAtomic(profile, content, { tempDir: trustedDir });
  return ["sandbox-exec", "-f", profile];
}

export function legacyEventsPath(runDir: string): string {
  return join(runDir, "events.jsonl");
}

/**
 * New runs are marked by their trusted launcher (written before launch).
 * Legacy runs fall back to the run dir, preserving old captures.
 */
export function isTrustedRun(runDir: string): boolean {
  return exists(trustedRunShPath(runDir)) || exists(trustedEventsPath(runDir));
}

function exists(path: string): boolean {
  try {
    const fd = openSync(path, constants.O_RDONLY | noFollowFlag());
    closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

export function eventsPathForRun(runDir: string): string {
  return isTrustedRun(runDir) ? trustedEventsPath(runDir) : legacyEventsPath(runDir);
}

export function exitCodePathForRun(runDir: string): string {
  return isTrustedRun(runDir) ? trustedExitCodePath(runDir) : join(runDir, "exit-code");
}

export function runShPathForRun(runDir: string): string {
  return isTrustedRun(runDir) ? trustedRunShPath(runDir) : join(runDir, "run.sh");
}

export function envShPathForRun(runDir: string): string {
  return isTrustedRun(runDir) ? trustedEnvShPath(runDir) : join(runDir, "env.sh");
}

function noFollowFlag(): number {
  return typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
}

/** Read a regular file without following a final-component symlink. */
export function safeReadFile(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollowFlag());
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Atomic replace with a random O_EXCL temp file. A symlink at the target is
 * replaced, not followed. `tempDir` should be supervisor-owned when the
 * target itself lives in a worker-writable directory.
 */
export function writeFileAtomic(
  targetPath: string,
  body: string,
  options: { mode?: number; tempDir?: string } = {},
): string {
  const tempDir = options.tempDir ?? dirname(targetPath);
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const tmp = join(
    tempDir,
    `.${basename(targetPath)}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollowFlag(),
      options.mode ?? 0o600,
    );
    writeFileSync(fd, body);
    fsyncSync(fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  try {
    renameSync(tmp, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // best effort
    }
    throw err;
  }
  return targetPath;
}
