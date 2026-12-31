import { loadConfig } from "../config.ts";
import type { BackendKind, TerminalBackend } from "./types.ts";
import { rexBackend, rexServerAvailable } from "./rex.ts";
import { tmuxAvailable, tmuxBackend } from "./tmux.ts";

/**
 * Backend resolution.
 *
 * Choice order (decided at session-creation time — `fader start` / `fader spawn`
 * — and persisted on the task; every later command routes by task.backend):
 *   1. explicit `--backend` flag
 *   2. `terminal.backend` in ~/.fader/config.json
 *   3. "auto": rex server if reachable, else tmux if on PATH, else error
 */

export type BackendChoice = BackendKind | "auto";

const VALID = new Set(["auto", "rex", "tmux"]);

/** Validate a --backend flag value; throws with a user-facing message. */
export function parseBackendFlag(value: string): BackendChoice {
  const v = value.trim().toLowerCase() as BackendChoice;
  if (!VALID.has(v)) {
    throw new Error(`invalid --backend "${value}" (expected auto, rex, or tmux)`);
  }
  return v;
}

export function configuredBackend(): BackendChoice {
  const raw = loadConfig().terminal?.backend ?? "auto";
  if (raw === "auto" || raw === "rex" || raw === "tmux") return raw;
  console.error(`[fader config] terminal.backend "${String(raw)}" is not auto|rex|tmux — using auto.`);
  return "auto";
}

/** Resolve a choice to a concrete backend kind, probing availability. */
export async function resolveBackendKind(choice: BackendChoice): Promise<BackendKind> {
  if (choice === "rex") {
    if (!(await rexServerAvailable())) {
      throw new Error("backend rex: rex server not reachable (start the Rex app or use --backend tmux)");
    }
    return "rex";
  }
  if (choice === "tmux") {
    if (!(await tmuxAvailable())) {
      throw new Error("backend tmux: tmux not found on PATH (brew install tmux or use --backend rex)");
    }
    return "tmux";
  }
  // auto: rex first — unchanged behavior for existing setups.
  if (await rexServerAvailable()) return "rex";
  if (await tmuxAvailable()) return "tmux";
  throw new Error(
    "no terminal backend available: rex server is not reachable and tmux is not on PATH. " +
      "Run `fader doctor` for details.",
  );
}

/** Which backend drives a task? Absent field ⇒ legacy rex record. */
export function backendKindOfTask(task: { backend?: BackendKind }): BackendKind {
  return task.backend ?? "rex";
}

/** Route a task to its backend adapter (no probing — the id proves it existed). */
export function backendForTask(task: { backend?: BackendKind }): TerminalBackend {
  return backendOfKind(backendKindOfTask(task));
}

/** Adapter for a kind resolved via resolveBackendKind (new sessions, no task yet). */
export function backendOfKind(kind: BackendKind): TerminalBackend {
  return kind === "tmux" ? tmuxBackend : rexBackend;
}
