import { spawn } from "node:child_process";
import { loadConfig } from "./config.ts";

/**
 * Best-effort completion notification: terminal bell + macOS notification
 * (osascript). Fire-and-forget by design — a failed notification must never
 * fail the command that produced the news.
 *
 * Enabled by default; `notify: false` in ~/.dev/config.json disables both
 * channels. The bell only rings on a TTY (never pollutes piped output);
 * osascript notifications fire regardless, so detached supervisors and
 * piped `dev watch` runs still reach the user.
 */
export function notifyCompletion(taskId: string, summary: string): void {
  if (process.platform !== "darwin") return;
  try {
    if (loadConfig().notify === false) return;
  } catch {
    // unreadable config already warns elsewhere; default to enabled
  }
  if (process.stdout.isTTY) {
    try {
      process.stdout.write("\x07");
    } catch {
      // EPIPE or closed stdout — the notification below still fires
    }
  }
  try {
    // JSON.stringify yields a double-quoted, backslash-escaped string —
    // exactly what AppleScript string literals require.
    const script = `display notification ${JSON.stringify(`${taskId}: ${summary}`)} with title "dev"`;
    const child = spawn("osascript", ["-e", script], { stdio: "ignore", detached: true });
    child.on("error", () => {}); // no osascript / headless — silently skip
    child.unref();
  } catch {
    // notifications are best-effort
  }
}
