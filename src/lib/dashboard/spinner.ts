/**
 * Lightweight live-activity animation. The TTY layer owns the timer; this
 * module owns frame selection and the "is there anything to animate?" check so
 * neither ever depends on rendering or reading tasks.json.
 */
export const SPINNER_FRAMES = [
  "⠋",
  "⠙",
  "⠹",
  "⠸",
  "⠼",
  "⠴",
  "⠦",
  "⠧",
  "⠇",
  "⠏",
] as const;

/** ~8 frames/second: lively without costing a meaningful redraw budget. */
export const SPINNER_INTERVAL_MS = 120;

/** Frame for a monotonically increasing tick. */
export function spinnerFrame(tick: number): string {
  const raw = Math.trunc(tick) % SPINNER_FRAMES.length;
  const index = raw < 0 ? raw + SPINNER_FRAMES.length : raw;
  return SPINNER_FRAMES[index]!;
}

/** True when one or more cards should show the spinner. */
export function hasRunningTask(entries: readonly { task: { status: string } }[]): boolean {
  return entries.some((entry) => entry.task.status === "running");
}
