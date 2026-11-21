import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Build the Pi argv for an OpenRouter-backed interactive agent. */
export function piArgs(model: string, thinking: string): string[] {
  return [
    "--provider", "openrouter",
    "--model", model,
    "--thinking", thinking,
  ];
}

/**
 * Check that OPENROUTER_API_KEY will reach Pi inside a Rex pane.
 * Rex panes inherit the login shell's environment, so probe that.
 * Local-first: the orchestrator runs on the same machine as the server.
 */
export async function openRouterKeyPresent(): Promise<boolean> {
  if (process.env.OPENROUTER_API_KEY) return true;
  const shell = process.env.SHELL ?? "/bin/zsh";
  try {
    await run(shell, ["-l", "-c", "test -n \"$OPENROUTER_API_KEY\""], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/** Check that the pi binary is on PATH. */
export async function piInstalled(): Promise<boolean> {
  try {
    await run("which", ["pi"], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}
