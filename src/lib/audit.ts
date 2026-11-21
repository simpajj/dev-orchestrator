/**
 * Tamper-evident merge audit log.
 *
 * Every local merge appends a signed entry to ~/.dev/audit/merges.jsonl.
 * Entries form a hash chain (each entry references the SHA-256 of the prior
 * line) and carry an HMAC-SHA256 signature. This makes local tampering
 * detectable: changing or removing an entry breaks the chain or signature.
 *
 * Note: the signing key lives on the same machine (~/.dev/audit/key), so a
 * determined attacker with full user access can forge entries. The goal is
 * to catch accidental or opportunistic tampering and to provide a durable,
 * append-only record of merge decisions.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createHmac, randomBytes, createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface MergeAuditEntry {
  ts: string;
  taskId: string;
  repoRoot: string;
  branch: string;
  target: string;
  /** Git commit hashes that were merged (current branch tips). */
  commits: string[];
  /** How the merge was approved: "user" (interactive) or "yes-flag". */
  approvedBy: "user" | "yes-flag";
  /** Review outcome when a review workflow was present. */
  reviewOutcome?: "completed" | "failed" | "interrupted" | "unknown";
  /** Previous entry hash (empty for the first entry). */
  previousHash: string;
  /** HMAC-SHA256 of the entry (excludes this field). */
  signature: string;
}

export interface AuditVerifyResult {
  valid: boolean;
  /** Total entries inspected. */
  count: number;
  /** Index (0-based) of the first bad entry, if any. */
  firstBadIndex?: number;
  /** Human-readable message. */
  message: string;
}

function auditDir(): string {
  return join(process.env.DEV_STATE_ROOT ?? join(homedir(), ".dev"), "audit");
}

function auditLogPath(): string {
  return join(auditDir(), "merges.jsonl");
}

function auditKeyPath(): string {
  return join(auditDir(), "key");
}

function loadOrCreateKey(): Buffer {
  const path = auditKeyPath();
  if (existsSync(path)) {
    return readFileSync(path);
  }
  mkdirSync(auditDir(), { recursive: true });
  const key = randomBytes(32);
  writeFileSync(path, key, { mode: 0o600 });
  return key;
}

function previousHash(): string {
  const path = auditLogPath();
  if (!existsSync(path)) return "";
  const text = readFileSync(path, "utf8").trimEnd();
  if (!text) return "";
  const lastNewline = text.lastIndexOf("\n");
  const lastLine = lastNewline >= 0 ? text.slice(lastNewline + 1) : text;
  return createHash("sha256").update(lastLine).digest("hex");
}

function signEntry(key: Buffer, entry: Omit<MergeAuditEntry, "signature">): string {
  const payload = JSON.stringify(entry);
  return createHmac("sha256", key).update(payload).digest("hex");
}

/**
 * Append a merge audit entry. Writes are atomic (tmp + fsync + rename) and
 * the log directory is created on first use.
 */
export function appendMergeAudit(
  entry: Omit<MergeAuditEntry, "previousHash" | "signature">,
): MergeAuditEntry {
  const key = loadOrCreateKey();
  const withPrevious: Omit<MergeAuditEntry, "signature"> = {
    ...entry,
    previousHash: previousHash(),
  };
  const signature = signEntry(key, withPrevious);
  const full: MergeAuditEntry = { ...withPrevious, signature };
  const line = JSON.stringify(full) + "\n";

  const path = auditLogPath();
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.merges.jsonl.tmp-${process.pid}`);
  if (existsSync(path)) {
    // Append to existing log atomically.
    const existing = readFileSync(path);
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, existing);
      writeSync(fd, line);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } else {
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, line);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  renameSync(tmp, path);
  return full;
}

/** Read all merge audit entries without verification. */
export function readMergeAudit(): MergeAuditEntry[] {
  const path = auditLogPath();
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  return lines.map((l) => JSON.parse(l) as MergeAuditEntry);
}

/**
 * Verify the merge audit log: check that signatures are valid and that each
 * entry's previousHash matches the SHA-256 of the previous line.
 */
export function verifyMergeAudit(): AuditVerifyResult {
  const path = auditLogPath();
  if (!existsSync(path)) {
    return { valid: true, count: 0, message: "no merge audit log exists" };
  }
  const key = loadOrCreateKey();
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n").filter(Boolean);
  let previous = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let entry: MergeAuditEntry;
    try {
      entry = JSON.parse(line) as MergeAuditEntry;
    } catch {
      return { valid: false, count: i, firstBadIndex: i, message: `entry ${i} is not valid JSON` };
    }
    if (entry.previousHash !== previous) {
      return {
        valid: false,
        count: i + 1,
        firstBadIndex: i,
        message: `entry ${i} hash chain broken (expected ${previous || "(empty)"}, got ${entry.previousHash})`,
      };
    }
    const { signature, ...withoutSig } = entry;
    const expected = signEntry(key, withoutSig);
    if (signature !== expected) {
      return {
        valid: false,
        count: i + 1,
        firstBadIndex: i,
        message: `entry ${i} signature invalid`,
      };
    }
    previous = createHash("sha256").update(line).digest("hex");
  }
  return { valid: true, count: lines.length, message: `all ${lines.length} entries valid` };
}
