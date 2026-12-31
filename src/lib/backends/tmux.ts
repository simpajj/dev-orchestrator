import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  ProcessState,
  RunOptions,
  SessionListEntry,
  SplitOptions,
  TerminalBackend,
  WaitResult,
} from "./types.ts";

const runT = promisify(execFile);

/**
 * tmux adapter.
 *
 * Semantics mapped onto tmux primitives:
 * - session ids  → tmux session names (`fader-<slug>`, same labels as rex)
 * - pane ids     → tmux unique pane ids (`%N`), checked against the session
 *                  before use (ids are recycled after a tmux server restart)
 * - keep-open    → per-pane `remain-on-exit on`, so dead panes persist and
 *                  report `#{pane_dead_status}` (also powers wait/exit codes)
 * - wait         → polling `#{pane_dead}`; there is no tmux wait-for with an
 *                  exit status, and dead panes persist, so missed-exit is
 *                  impossible once remain-on-exit is on
 *
 * All commands are built as argv vectors for execFile (no shell on our side);
 * the pane command itself is one shell-quoted string (tmux runs it through
 * the user's default shell).
 */

export const TMUX_WAIT_POLL_MS = 500;

/** POSIX single-quote an argument for the pane's shell command string. */
export function shquote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The shell command string tmux runs inside the new pane. */
export function paneCommandOf(args: string[]): string {
  return args.map(shquote).join(" ");
}

/**
 * tmux session names may not contain `.` or `:` (target-syntax separators).
 * fader labels are `fader-<slug>` with slugs `[a-z0-9][a-z0-9-]*` — already
 * safe — but sanitize defensively for labels we don't fully control.
 */
export function tmuxSessionName(label: string): string {
  return label.replace(/[.:]/g, "-");
}

/** Window names are cosmetic; keep them target-safe too. */
function tmuxWindowName(label: string): string {
  return label.replace(/[.:]/g, "-");
}

/** Map fader key names ("ctrl+c") to tmux key names ("C-c"); passthrough else. */
export function tmuxKeyFor(key: string): string {
  const m = /^ctrl\+(.+)$/i.exec(key.trim());
  if (m) return `C-${m[1]!.toLowerCase()}`;
  return key.trim();
}

// --- pure command builders (unit-tested) ------------------------------------

export function buildNewSessionArgs(label: string, cwd: string, windowLabel: string): string[] {
  return ["new-session", "-d", "-s", tmuxSessionName(label), "-c", cwd, "-n", tmuxWindowName(windowLabel)];
}

export function buildListPanesArgs(sessionId: string): string[] {
  return ["list-panes", "-t", tmuxSessionName(sessionId), "-F", "#{pane_id}"];
}

/** tmux argv for new-window; the last element is the shell-command string. */
export function buildRunArgs(sessionId: string, opts: RunOptions): string[] {
  const argv = [
    "new-window",
    "-t", tmuxSessionName(sessionId),
    "-n", tmuxWindowName(opts.label),
    "-c", opts.cwd,
    "-P", "-F", "#{pane_id}",
  ];
  if (opts.focus === false) argv.push("-d");
  argv.push("--", paneCommandOf(opts.args));
  return argv;
}

/** tmux argv for split-window; the last element is the shell-command string. */
export function buildSplitArgs(sessionId: string, opts: SplitOptions): string[] {
  const direction = opts.direction ?? "right";
  const argv = ["split-window"];
  if (direction === "left" || direction === "above") argv.push("-b");
  argv.push(direction === "above" || direction === "below" ? "-v" : "-h");
  argv.push(
    "-t", opts.anchorPaneId,
    "-c", opts.cwd,
    "-l", `${opts.ratio ?? 50}%`,
    "-P", "-F", "#{pane_id}",
  );
  if (opts.focus === false) argv.push("-d");
  argv.push("--", paneCommandOf(opts.args));
  return argv;
}

/** Per-pane keep-open: dead panes persist and keep their exit status. */
export function buildRemainOnExitArgs(paneId: string): string[] {
  return ["set-option", "-p", "-t", paneId, "remain-on-exit", "on"];
}

export function buildCaptureArgs(paneId: string): string[] {
  return ["capture-pane", "-p", "-S", "-", "-t", paneId];
}

export function buildProcessStateArgs(paneId: string): string[] {
  // session_name first: pane ids are server-global and recycled, so every
  // inspection must confirm the pane belongs to the expected session.
  return [
    "display-message", "-p", "-t", paneId,
    "#{session_name}\t#{pane_pid}\t#{pane_dead}\t#{pane_dead_status}",
  ];
}

// --- probing ------------------------------------------------------------------

/** Is the tmux binary on PATH? (Does not require a running server.) */
export async function tmuxAvailable(): Promise<boolean> {
  try {
    await runT("tmux", ["-V"], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/** Is a tmux server currently running (i.e. does it have sessions)? */
export async function tmuxServerRunning(): Promise<boolean> {
  try {
    await runT("tmux", ["list-sessions"], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

async function paneBelongsToSession(sessionId: string, paneId: string): Promise<boolean> {
  try {
    const { stdout } = await runT("tmux", buildProcessStateArgs(paneId), {
      maxBuffer: 1024 * 1024,
      timeout: 15_000,
    });
    return stdout.split("\t")[0]?.trim() === tmuxSessionName(sessionId);
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// --- adapter ------------------------------------------------------------------

const parsePaneFields = (stdout: string): { session: string; dead: boolean; exit: number | null } | undefined => {
  const [session, , dead, exit] = stdout.trim().split("\t");
  if (session === undefined) return undefined;
  const exitNum = exit !== undefined && exit !== "" && exit !== "-" ? Number.parseInt(exit, 10) : Number.NaN;
  return {
    session: session.trim(),
    dead: dead === "1",
    exit: Number.isFinite(exitNum) ? exitNum : null,
  };
};

export const tmuxBackend: TerminalBackend = {
  kind: "tmux",

  async newSession(label, cwd, windowLabel) {
    const name = tmuxSessionName(label);
    await runT("tmux", buildNewSessionArgs(label, cwd, windowLabel), { timeout: 30_000 });
    const { stdout } = await runT("tmux", buildListPanesArgs(name), {
      maxBuffer: 1024 * 1024,
      timeout: 15_000,
    });
    const shellPaneId = stdout.split("\n").map((l) => l.trim()).find(Boolean);
    return { sessionId: name, shellPaneId };
  },

  async run(sessionId, opts) {
    const { stdout } = await runT("tmux", buildRunArgs(sessionId, opts), {
      maxBuffer: 1024 * 1024,
      timeout: 30_000,
    });
    const paneId = stdout.trim();
    await remainOnExit(paneId);
    return paneId || undefined;
  },

  async split(sessionId, opts) {
    const { stdout } = await runT("tmux", buildSplitArgs(sessionId, opts), {
      maxBuffer: 1024 * 1024,
      timeout: 30_000,
    });
    const paneId = stdout.trim();
    await remainOnExit(paneId);
    return paneId || undefined;
  },

  async killSession(sessionId) {
    await runT("tmux", ["kill-session", "-t", tmuxSessionName(sessionId)], { timeout: 15_000 });
  },

  async sessionAlive(sessionId) {
    try {
      await runT("tmux", ["has-session", "-t", tmuxSessionName(sessionId)], { timeout: 15_000 });
      return true;
    } catch {
      return false;
    }
  },

  async processState(sessionId, paneId): Promise<ProcessState> {
    try {
      const { stdout } = await runT("tmux", buildProcessStateArgs(paneId), {
        maxBuffer: 1024 * 1024,
        timeout: 15_000,
      });
      const parsed = parsePaneFields(stdout);
      if (!parsed || parsed.session !== tmuxSessionName(sessionId)) {
        // Pane id resolved to a foreign session (tmux server restart recycled
        // the id) — treat as unreachable, never as evidence of anything.
        return { reachable: false, running: false };
      }
      return { reachable: true, running: !parsed.dead, lastExit: parsed.exit };
    } catch {
      return { reachable: false, running: false };
    }
  },

  async focus(sessionId, paneId) {
    if (!(await paneBelongsToSession(sessionId, paneId))) return;
    await runT("tmux", ["select-window", "-t", paneId], { timeout: 15_000 });
    await runT("tmux", ["select-pane", "-t", paneId], { timeout: 15_000 });
  },

  async close(sessionId, paneId) {
    if (!(await paneBelongsToSession(sessionId, paneId))) return;
    await runT("tmux", ["kill-pane", "-t", paneId], { timeout: 15_000 });
  },

  async capture(sessionId, paneId, trim = true) {
    const { stdout } = await runT("tmux", buildCaptureArgs(paneId), {
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
    });
    if (!trim) return stdout;
    return stdout.replace(/^\n+/, "").replace(/\n+$/, "");
  },

  async sendKey(sessionId, paneId, key) {
    if (!(await paneBelongsToSession(sessionId, paneId))) return;
    await runT("tmux", ["send-keys", "-t", paneId, tmuxKeyFor(key)], { timeout: 15_000 });
  },

  async wait(sessionId, paneId, forSeconds, signal): Promise<WaitResult> {
    const deadline = forSeconds === undefined ? Infinity : Date.now() + forSeconds * 1000;
    for (;;) {
      if (signal?.aborted) return { kind: "failed", reason: "aborted" };
      if (!(await this.sessionAlive(sessionId))) {
        return { kind: "failed", reason: `tmux session ${sessionId} is gone` };
      }
      const ps = await this.processState(sessionId, paneId);
      if (!ps.reachable) {
        return { kind: "failed", reason: `pane ${paneId} not found in ${sessionId}` };
      }
      if (!ps.running) return { kind: "exited", exitCode: ps.lastExit ?? null };
      if (Date.now() > deadline) return { kind: "timeout" };
      await sleep(TMUX_WAIT_POLL_MS);
    }
  },

  async listSessions(): Promise<SessionListEntry[]> {
    let stdout: string;
    try {
      ({ stdout } = await runT("tmux", ["list-sessions", "-F", "#{session_name}"], {
        maxBuffer: 1024 * 1024,
        timeout: 15_000,
      }));
    } catch {
      return []; // no server / no sessions
    }
    return stdout.split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((name) => ({ sessionId: name, label: name }));
  },
};

/** Internal: enable keep-open on a fresh worker pane (best-effort). */
async function remainOnExit(paneId: string): Promise<void> {
  if (!paneId) return;
  try {
    await runT("tmux", buildRemainOnExitArgs(paneId), { timeout: 15_000 });
  } catch {
    // Pane already gone (command exited before the option landed) — the
    // worker's event log remains the authoritative outcome evidence.
  }
}
