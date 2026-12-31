import type { WorkerExitResult } from "../review/workflow.ts";

/**
 * Platform-independent sandbox description. Shared orchestration code
 * speaks only this language; backend-specific details (seatbelt profiles,
 * Docker flags, VM config) stay inside backend implementations.
 */
export interface SandboxPolicy {
  /** Writable directories: implementation worktrees, worker run dirs. */
  writablePaths: string[];
  /**
   * Read-only directories the worker may inspect (review snapshots, plan-
   * first and report-only worktrees). Seatbelt also emits an explicit
   * file-write deny for each, after every broad write allow.
   */
  readOnlyPaths: string[];
  /** Pi's own session state store (worker writes session files there). */
  sessionStorePath: string;
  /** The gateway the worker must route all traffic through. */
  gatewayPort: number;
  /**
   * The linear credential broker (localhost HTTP, forwards GraphQL with the
   * real key attached server-side — see sandbox/broker.ts). Set only when
   * the linear grant resolved a key; workers reach it instead of
   * api.linear.app (LINEAR_GRAPHQL_ENDPOINT).
   */
  linearBrokerPort?: number;
  /**
   * Outbound Unix domain sockets the worker may CONNECT to (absolute paths,
   * e.g. the 1Password SSH agent socket for git commit signing and ssh
   * push/fetch auth). Emitted as regex-matched network-outbound allows —
   * quoted literal paths do not parse in the seatbelt grammar.
   */
  unixSockets?: string[];
  /**
   * Extra file-read allows for specific files (e.g. a git signing pubkey).
   * Placed after the deny lines: the seatbelt profile is last-match-wins, so
   * these poke precise holes through the broad secret denies without
   * re-allowing whole directories.
   */
  readPaths?: string[];
  /**
   * Additional file-read denies (subpaths), applied after the broad allow.
   * Use with `readPathSubpaths` to isolate a worker from sibling tasks/state:
   * deny a parent, then re-open the current run/worktree.
   */
  deniedReadPaths?: string[];
  /**
   * File-read deny patterns (seatbelt regex) applied before the policy's
   * readPathSubpaths. Used for cross-task worktree isolation.
   */
  deniedReadPatterns?: string[];
  /**
   * File-read allow subpaths applied after the denies but before the .env
   * denies. Re-opens the current worktree/run dir/context dirs when a parent
   * (e.g. ~/.fader or a .worktrees container) was denied.
   */
  readPathSubpaths?: string[];
  /**
   * File-read deny patterns (seatbelt regex) applied after the broad allow:
   * root-level .env* files inside worktrees/snapshots. The copies exist for
   * developers to start services; agents are denied reads via these. A global
   * .env deny is always emitted after this list.
   */
  deniedFileReadPatterns?: string[];
  /**
   * Writable-path regexps (seatbelt regex source over canonical absolute
   * paths) for tool state that lives in the shared .git under flat file
   * names (gh-stack's stack state + locks) — a subpath grant there would
   * expose all of .git, a regex keeps it to the tool's own namespace.
   * Seatbelt-only: backends without regex write grants may ignore these
   * (a capability gap, never a loosening).
   */
  writablePathRegexps?: string[];
}

export interface SandboxPrepared {
  /** Prefix to put before the worker command, e.g. ["sandbox-exec","-f",profile]. */
  argvPrefix: string[];
  /** Release any resources (profile files) when the worker ends. */
  cleanup(): void;
}

/**
 * Backend contract. Enforces the policy around the whole worker process
 * tree. Implementations: SeatbeltBackend (macOS); future: Docker, Gondolin.
 */
export interface SandboxBackend {
  readonly name: string;
  /** Capability check. Not ok → callers must fail closed. */
  available(): Promise<{ ok: boolean; reason?: string }>;
  /** Materialize the policy; returns the argv prefix for the worker command. */
  prepare(policy: SandboxPolicy): Promise<SandboxPrepared>;
}

/** A worker command wrapped by the backend (or not, if sandbox disabled). */
export interface SandboxedLaunch {
  args: string[];
  prepared?: SandboxPrepared;
  waitResult?: WorkerExitResult; // never used in launch path; reserved
}

export function sandboxDisabled(): SandboxBackend {
  return {
    name: "off",
    available: async () => ({ ok: true }),
    prepare: async () => {
      throw new Error("sandbox is disabled");
    },
  };
}
