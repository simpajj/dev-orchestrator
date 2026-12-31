import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { repoRootFrom } from "../lib/git.ts";
import { deliverHumanInputAnswer } from "../lib/needs-input.ts";
import { resolveTask, resolutionError } from "../lib/state.ts";
import { fail, info } from "../lib/ui.ts";

export interface AnswerOptions {
  slug: string;
  /** Inline response; omitted means prompt interactively. */
  response?: string;
}

function selectOption(response: string, options: string[] | undefined): string {
  if (!options || options.length === 0) return response;
  const trimmed = response.trim();
  if (!/^\d+$/.test(trimmed)) return response;
  const index = Number.parseInt(trimmed, 10) - 1;
  return index >= 0 && index < options.length ? options[index]! : response;
}

async function promptForAnswer(
  slug: string,
  question: string,
  context: string | undefined,
  options: string[] | undefined,
): Promise<string> {
  if (!process.stdin.isTTY) {
    fail(`no response given — run: fader answer ${slug} "<response>"`);
  }
  // Prompt on stderr so answer output can stay pipe-friendly on stdout.
  process.stderr.write(`\nTask ${slug} is waiting for input:\n\n  ${question}\n\n`);
  if (context) process.stderr.write(`  Context: ${context}\n\n`);
  if (options && options.length > 0) {
    process.stderr.write("  Options:\n");
    options.forEach((option, index) => process.stderr.write(`    ${index + 1}) ${option}\n`));
    process.stderr.write("\n");
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    for (;;) {
      const response = await rl.question(
        options && options.length > 0 ? "Answer (number or text): " : "Answer: ",
      );
      const trimmed = selectOption(response, options).trim();
      if (trimmed.length > 0) return trimmed;
      process.stderr.write("An empty answer cannot unblock the worker.\n");
    }
  } finally {
    rl.close();
  }
}

/**
 * fader answer <slug> ["<response>"]: deliver a human answer to a worker that
 * called ask_human. Clears needs_input and resumes the blocked tool call.
 * With no response, prompts interactively (and lists the options when the
 * model supplied any).
 */
export async function cmdAnswer(opts: AnswerOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { task, repoRoot } = resolution;
  if (task.status !== "needs_input" || !task.needsInput) {
    fail(
      `task "${task.id}" is not waiting for input (status: ${task.status})` +
        (task.status === "running"
          ? " — the worker is still working; fader status for progress"
          : task.status === "awaiting_approval"
            ? " — approve its plan with fader approve"
            : ""),
    );
  }
  const pending = task.needsInput;
  if (!existsSync(pending.runDir)) {
    fail(
      `worker run directory is gone: ${pending.runDir} — the worker may have stopped; ` +
        `fader status ${task.id} to reconcile`,
    );
  }

  info(`Task ${task.id} needs input:`);
  info(`  ${pending.question}`);
  if (pending.context) info(`  Context: ${pending.context}`);
  if (pending.options && pending.options.length > 0) {
    info(`  Options: ${pending.options.map((option, index) => `${index + 1}) ${option}`).join("  ·  ")}`);
  }

  let response = opts.response;
  if (response === undefined) {
    response = await promptForAnswer(task.id, pending.question, pending.context, pending.options);
  }
  const normalized = selectOption(response, pending.options).trim();
  if (normalized.length === 0) fail("empty answer — nothing delivered");
  if (response.trim() === "") fail("empty answer — nothing delivered");

  const delivered = deliverHumanInputAnswer(repoRoot, task.id, normalized);
  if (!delivered) {
    fail(`task "${task.id}" is no longer waiting for input (the answer raced another command)`);
  }
  info(`Answer delivered to ${task.id}; worker resumed.`);
  if (delivered.task.status !== "running") {
    info(
      `The worker has no live session (status: ${delivered.task.status}) — ` +
        `check fader status ${task.id} and fader logs ${task.id}.`,
    );
  }
}
