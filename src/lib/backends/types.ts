/**
 * Terminal-backend contract. Every multiplexer interaction in fader goes
 * through this interface — callers never shell out to `rex` or `tmux`
 * directly. Two implementations exist: rex (GUI app + server) and tmux
 * (terminal multiplexer). Zellij was evaluated and skipped: no stable pane
 * ids, no exit-code wait, no dump-to-stdout — the CLI cannot address a
 * specific pane.
 */

export type BackendKind = "rex" | "tmux";

/** Command run in a new tab/window of an existing session. */
export interface RunOptions {
  cwd: string;
  label: string;
  /** Keep the pane alive after the command exits (shows last output). */
  keepOpen?: boolean;
  /** Command to run, as an argv vector (adapters handle shell quoting). */
  args: string[];
  /** Take focus after creation (default true). */
  focus?: boolean;
}

/** Command run in a pane split beside an existing one. */
export interface SplitOptions extends RunOptions {
  /** Anchor pane to split beside (typically the shell pane). */
  anchorPaneId: string;
  /** Direction relative to the anchor (default right). */
  direction?: "right" | "left" | "above" | "below";
  /** Percent of the split size for the new pane (default 50). */
  ratio?: number;
}

export interface ProcessState {
  /** false when the pane (or its session) cannot be inspected at all. */
  reachable: boolean;
  running: boolean;
  lastExit?: number | null;
}

export type WaitResult =
  | { kind: "exited"; exitCode: number | null }
  | { kind: "timeout" }
  | { kind: "failed"; reason: string };

export interface SessionListEntry {
  sessionId: string;
  label: string;
}

/**
 * Outer (server-wide) event shape, as `rex events --json` emits it. tmux
 * has no event stream; watch falls back to polling when no provider exists.
 * Tolerant: fields may be absent.
 */
export interface BackendEvent {
  type: string;
  payload?: {
    session?: { session_id?: string; label?: string };
    session_id?: string;
    event?: { type?: string };
  };
}

/**
 * A live handle to one multiplexer backend. Sessions/panes are opaque
 * string ids persisted in task state; adapters must treat an id that no
 * longer resolves (or belongs to a foreign session) as unreachable — tmux
 * pane ids are recycled after a server restart.
 */
export interface TerminalBackend {
  readonly kind: BackendKind;
  /** Create a session with one window running a shell. */
  newSession(label: string, cwd: string, windowLabel: string): Promise<{
    sessionId: string;
    shellPaneId?: string;
  }>;
  /** Run a command in a new tab/window; returns the new pane id. */
  run(sessionId: string, opts: RunOptions): Promise<string | undefined>;
  /** Run a command in a pane split beside an anchor; returns the new pane id. */
  split(sessionId: string, opts: SplitOptions): Promise<string | undefined>;
  killSession(sessionId: string): Promise<void>;
  sessionAlive(sessionId: string): Promise<boolean>;
  processState(sessionId: string, paneId: string): Promise<ProcessState>;
  /** Bring the pane to the foreground (best-effort). */
  focus(sessionId: string, paneId: string): Promise<void>;
  /** Close a pane and end the program running in it. */
  close(sessionId: string, paneId: string): Promise<void>;
  /** Read a pane's screen and scrollback (plain text). */
  capture(sessionId: string, paneId: string, trim?: boolean): Promise<string>;
  /** Send a key (e.g. "ctrl+c") to a pane. */
  sendKey(sessionId: string, paneId: string, key: string): Promise<void>;
  /** Block until the pane's process exits (keep-open panes; late attach safe). */
  wait(sessionId: string, paneId: string, forSeconds?: number, signal?: AbortSignal): Promise<WaitResult>;
  /** List sessions owned by this backend. */
  listSessions(): Promise<SessionListEntry[]>;
  /**
   * Optional display integration (rex app remote control). Absent on tmux —
   * attach there is just `tmux attach -t <session>`.
   */
  displaySession?(sessionId: string): Promise<void>;
}
