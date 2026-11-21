import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  BackendEvent,
  ProcessState,
  RunOptions,
  SessionListEntry,
  SplitOptions,
  TerminalBackend,
  WaitResult,
} from "./types.ts";

const run = promisify(execFile);

/**
 * Rex adapter. Thin typed wrapper around the Rex CLI so version drift lands
 * in exactly one file. Kept as plain functions (unit-testable parsers) plus
 * a `rexBackend` object satisfying TerminalBackend.
 */

export interface RexSession {
  sessionId: string;
  blockIds: string[];
}

async function rex(args: string[]): Promise<string> {
  // Callers must include --json themselves; never append here, because a
  // trailing flag would land after `--` and leak into the spawned command
  // (this exact bug sent --json to pi and crashed it).
  const { stdout } = await run("rex", args, {
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
  });
  return stdout;
}

function parseJson(raw: string): Record<string, unknown> {
  // rex prints exactly one JSON object with --json.
  const start = raw.indexOf("{");
  if (start < 0) throw new Error(`rex produced no JSON: ${raw.trim().slice(0, 200)}`);
  return JSON.parse(raw.slice(start)) as Record<string, unknown>;
}

/** Create a session with one window running a shell. */
export async function rexNewSession(label: string, cwd: string, windowLabel: string): Promise<RexSession> {
  const parsed = parseJson(await rex(["new", label, "-c", cwd, "--window", windowLabel, "--json"]));
  const sessionId = parsed["session_id"];
  const windows = parsed["initial_windows"];
  if (typeof sessionId !== "string" || !Array.isArray(windows)) {
    throw new Error(`unexpected rex new output: ${JSON.stringify(parsed).slice(0, 300)}`);
  }
  const first = windows[0] as { block_ids?: unknown } | undefined;
  const blockIds = Array.isArray(first?.block_ids) ? (first.block_ids as string[]) : [];
  return { sessionId, blockIds };
}

/** Run a command in a new tab; the new tab takes focus. */
export async function rexRun(sessionId: string, opts: RunOptions): Promise<string | undefined> {
  const args = ["run", "-s", sessionId, "-c", opts.cwd, "--label", opts.label];
  if (opts.keepOpen) args.push("--keep-open");
  args.push("--json", "--", ...opts.args);
  const parsed = parseJson(await rex(args));
  const ids = parsed["block_ids"];
  return Array.isArray(ids) && typeof ids[0] === "string" ? ids[0] : undefined;
}

/**
 * Run a command in a pane SPLIT beside an existing one — shell + agent
 * side-by-side instead of tab-jumping.
 */
export async function rexSplit(sessionId: string, opts: SplitOptions): Promise<string | undefined> {
  const args = [
    "split", "-s", sessionId, "-c", opts.cwd,
    "-b", opts.anchorPaneId,
    "--split", opts.direction ?? "right",
    "--ratio", String(opts.ratio ?? 50),
    "--label", opts.label,
  ];
  if (opts.keepOpen) args.push("--keep-open");
  if (opts.focus === false) args.push("--focus=false");
  args.push("--json", "--", ...opts.args);
  const parsed = parseJson(await rex(args));
  const ids = parsed["block_ids"];
  return Array.isArray(ids) && typeof ids[0] === "string" ? ids[0] : undefined;
}

/** Call a block method, e.g. `process`, `modes`. (block call takes no --json flag.) */
async function rexBlockCall(
  sessionId: string,
  blockId: string,
  method: string,
): Promise<Record<string, unknown>> {
  const raw = await run("rex", [
    "block", "call", "-s", sessionId, "-b", blockId, method,
  ], { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
  const start = raw.stdout.indexOf("{");
  return start >= 0
    ? (JSON.parse(raw.stdout.slice(start)) as Record<string, unknown>)
    : {};
}

export async function rexKillSession(sessionId: string): Promise<void> {
  await run("rex", ["kill", sessionId], { timeout: 30_000 });
}

// --- inspect / attach / stop -----------------------------------------------

export async function rexSessionAlive(sessionId: string): Promise<boolean> {
  try {
    await run("rex", ["session", "inspect", sessionId, "--json"], { timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

/** Inspect a terminal block's process via the `process` block method. */
export async function rexProcessState(sessionId: string, blockId: string): Promise<ProcessState> {
  try {
    const parsed = await rexBlockCall(sessionId, blockId, "process");
    const foreground = parsed["foreground"];
    const lastExit = parsed["last_exit"] as { exit_code?: number } | null | undefined;
    return {
      reachable: true,
      running: foreground != null,
      lastExit: lastExit?.exit_code ?? null,
    };
  } catch {
    return { reachable: false, running: false };
  }
}

/** Show a block in the Rex app (works without Remote Control). */
export async function rexFocus(sessionId: string, blockId: string): Promise<void> {
  await run("rex", ["focus", "-s", sessionId, blockId], { timeout: 15_000 });
}

/** Call a server control-API method with a JSON args object. */
export async function rexApiCall(method: string, args: Record<string, unknown>): Promise<unknown> {
  const { stdout } = await run("rex", ["api", "call", method, JSON.stringify(args)], {
    timeout: 30_000,
  });
  const start = stdout.indexOf("{");
  return start >= 0 ? JSON.parse(stdout.slice(start)) : {};
}

/** Close a block and end the program running in it. */
export async function rexBlockClose(sessionId: string, blockId: string): Promise<void> {
  await rexApiCall("block.close", { session_id: sessionId, block_id: blockId });
}

/** Read a terminal's screen and scrollback (plain text). */
export async function rexCapture(sessionId: string, blockId: string, trim = true): Promise<string> {
  const args = ["capture", "-s", sessionId, "-b", blockId];
  if (trim) args.push("--trim");
  const { stdout } = await run("rex", args, { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
  return stdout;
}

export async function rexSendKey(sessionId: string, blockId: string, key: string): Promise<void> {
  await run("rex", ["send-key", "-s", sessionId, "-b", blockId, key], { timeout: 15_000 });
}

/** Find the Rex app client (for display actions), or null. */
export async function rexAppClientId(): Promise<string | null> {
  try {
    const { stdout } = await run("rex", ["client", "ls", "--json"], { timeout: 15_000 });
    const start = stdout.indexOf("{");
    if (start < 0) return null;
    const parsed = JSON.parse(stdout.slice(start)) as {
      clients?: Array<{ client_id?: string; info?: { kind?: string } }>;
    };
    const app = parsed.clients?.find((c) => c.info?.kind === "app" && c.client_id);
    return app?.client_id ?? null;
  } catch {
    return null;
  }
}

/**
 * Ask the app client to display a session. Fails when the app has not
 * enabled Remote Control; callers should treat this as best-effort.
 */
export async function rexSelectSession(clientId: string, sessionId: string): Promise<void> {
  await run("rex", ["-C", clientId, "do", "session.select", `session_id=${sessionId}`], {
    timeout: 15_000,
  });
}

// --- doctor / reconciliation -------------------------------------------------

/** Is the Rex server reachable and healthy? */
export async function rexServerAvailable(): Promise<boolean> {
  try {
    await rexApiCall("server.status", {});
    return true;
  } catch {
    return false;
  }
}

export async function rexListSessions(): Promise<SessionListEntry[]> {
  const { stdout } = await run("rex", ["ls", "--json"], { timeout: 15_000 });
  const start = stdout.indexOf("{");
  if (start < 0) return [];
  const parsed = JSON.parse(stdout.slice(start)) as {
    sessions?: Array<{ session_id?: string; label?: string }>;
  };
  return (parsed.sessions ?? [])
    .filter((s) => typeof s.session_id === "string")
    .map((s) => ({ sessionId: s.session_id as string, label: s.label ?? "" }));
}

// --- wait / events (lifecycle integration) -----------------------------------

/**
 * Pure classifier for `rex wait` outcomes — unit-testable.
 * rex exit codes: child's status on exit; 1 with "timed out" on --for expiry;
 * nonzero + message on server disconnect. execFile adds err.killed on our
 * own process timeout.
 */
export function parseWaitResult(
  opts: { exitCode: number | null; killed?: boolean; stderr?: string; stdout?: string; spawnError?: string },
): WaitResult {
  if (opts.spawnError) return { kind: "failed", reason: opts.spawnError };
  const text = `${opts.stderr ?? ""} ${opts.stdout ?? ""}`;
  if (opts.killed) return { kind: "failed", reason: "rex wait was terminated" };
  if (text.includes("timed out")) return { kind: "timeout" };
  if (opts.exitCode !== null && opts.exitCode !== undefined) {
    // Child's exit status is rex's exit status (verified); parse the JSON
    // payload for the authoritative copy when present.
    let exitCode = opts.exitCode;
    try {
      const start = (opts.stdout ?? "").indexOf("{");
      if (start >= 0) {
        const parsed = JSON.parse((opts.stdout ?? "").slice(start)) as { exit_code?: unknown };
        if (typeof parsed.exit_code === "number") exitCode = parsed.exit_code;
      }
    } catch {
      // keep CLI exit code
    }
    return { kind: "exited", exitCode };
  }
  return { kind: "failed", reason: text.trim() || "rex wait ended unexpectedly" };
}

/**
 * Block until the worker's child process exits (works with keep-open blocks;
 * idempotent on late attach). Server disconnect ends the wait — callers
 * fall back to polling.
 */
export async function rexWaitBlock(
  sessionId: string,
  blockId: string,
  forSeconds?: number,
  signal?: AbortSignal,
): Promise<WaitResult> {
  const args = ["wait", "-s", sessionId, blockId];
  if (forSeconds !== undefined) args.push("--for", `${forSeconds}s`);
  args.push("--json");
  try {
    const { stdout, stderr } = await run("rex", args, {
      timeout: forSeconds !== undefined ? (forSeconds + 15) * 1000 : undefined,
      maxBuffer: 1024 * 1024,
      signal,
    });
    return parseWaitResult({ exitCode: 0, stderr, stdout });
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      code?: number | string;
      killed?: boolean;
      stderr?: string;
      name?: string;
    };
    if (e.name === "AbortError") return { kind: "failed", reason: "aborted" };
    if (e.code === "ENOENT") return { kind: "failed", reason: "rex not found on PATH" };
    const exitCode = typeof e.code === "number" ? e.code : null;
    return parseWaitResult({ exitCode, killed: e.killed, stderr: e.stderr ?? "", spawnError: undefined });
  }
}

/** Parse one events-stream line; non-JSON lines (rex diagnostics) yield null. */
export function parseEventLine(line: string): BackendEvent | null {
  const trimmed = line.replace(/\r$/, "").trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const raw = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof raw["type"] !== "string") return null;
    return raw as unknown as BackendEvent;
  } catch {
    return null;
  }
}

/**
 * Server-wide event stream as an async iterable. Ends when the child exits
 * or the signal aborts; reconnect is the caller's job.
 */
export function rexEventsStream(signal?: AbortSignal): AsyncIterable<BackendEvent> {
  return {
    [Symbol.asyncIterator]() {
      const child = spawn("rex", ["events", "--json"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let buffer = "";
      const queue: (BackendEvent | null)[] = [];
      let ended = false;

      const pump = (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          queue.push(parseEventLine(line));
          settle();
        }
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", pump);
      const finish = () => {
        ended = true;
        settle();
      };
      child.on("exit", finish);
      child.on("error", finish);
      signal?.addEventListener("abort", () => {
        try {
          child.kill();
        } catch {
          // already gone
        }
        finish();
      });

      type Resolver = (r: IteratorResult<BackendEvent>) => void;
      let pending: Resolver | undefined;

      const iterator: AsyncIterator<BackendEvent> = {
        next(): Promise<IteratorResult<BackendEvent>> {
          if (queue.length > 0) {
            const ev = queue.shift()!;
            return ev === null ? iterator.next() : Promise.resolve({ value: ev, done: false });
          }
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise<IteratorResult<BackendEvent>>((resolve) => {
            pending = resolve;
          });
        },
        async return() {
          try {
            child.kill();
          } catch {
            // already gone
          }
          return { value: undefined, done: true };
        },
      };

      const settle = (): void => {
        const r = pending;
        if (!r) return;
        if (queue.length > 0) {
          pending = undefined;
          const ev = queue.shift()!;
          if (ev === null) {
            void iterator.next().then((res) => r(res));
          } else {
            r({ value: ev, done: false });
          }
        } else if (ended) {
          pending = undefined;
          r({ value: undefined, done: true });
        }
        // otherwise: keep waiting; pump()/finish() call settle() again
      };

      return iterator;
    },
  };
}

// execFile is promisified above; spawn is needed for streaming
import { spawn } from "node:child_process";

// --- TerminalBackend facade ---------------------------------------------------

/** Shared adapter state: track display client lazily per call. */
export const rexBackend: TerminalBackend = {
  kind: "rex",
  async newSession(label, cwd, windowLabel) {
    const s = await rexNewSession(label, cwd, windowLabel);
    return { sessionId: s.sessionId, shellPaneId: s.blockIds[0] };
  },
  run: rexRun,
  split: rexSplit,
  killSession: rexKillSession,
  sessionAlive: rexSessionAlive,
  processState: rexProcessState,
  focus: rexFocus,
  async close(sessionId, paneId) {
    await rexBlockClose(sessionId, paneId);
  },
  capture: rexCapture,
  sendKey: rexSendKey,
  wait: rexWaitBlock,
  listSessions: rexListSessions,
  async displaySession(sessionId) {
    const clientId = await rexAppClientId();
    if (clientId) await rexSelectSession(clientId, sessionId);
  },
};
