import { repoRootFrom } from "../lib/git.ts";
import { parseContextList, validateContextDirs, addContextDirs, removeContextDirs } from "../lib/context.ts";
import { resolveTask, resolutionError, reposOf, upsertTask } from "../lib/state.ts";
import { fail, info } from "../lib/ui.ts";

export interface EditOptions {
  slug: string;
  /** Append context dirs (colon-separated). */
  addContext?: string;
  /** Remove context dirs (colon-separated, normalized match). */
  rmContext?: string;
  /** Replace the whole context dir list (colon-separated). */
  context?: string;
}

/**
 * fader edit: mutate a task's launch-time inputs without touching its
 * session. Today: read-only context dirs. Changes apply at the next
 * (re)launch — for a live session that's `fader restart <slug>` (which
 * resumes the pi conversation).
 */
export async function cmdEdit(opts: EditOptions): Promise<void> {
  const resolution = resolveTask(opts.slug, await repoRootFrom(process.cwd()));
  if (resolution.kind !== "found") fail(resolutionError(opts.slug, resolution)!);
  const { repoRoot, task } = resolution;
  const owningRoot = reposOf(task, repoRoot)[0]!.repoRoot;

  const read = (): string[] => task.contextDirs ?? [];

  if (opts.context !== undefined) {
    const dirs = parseContextList(opts.context);
    try {
      validateContextDirs(dirs);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    task.contextDirs = dirs;
  }
  if (opts.addContext !== undefined) {
    const dirs = parseContextList(opts.addContext);
    try {
      validateContextDirs(dirs);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    task.contextDirs = addContextDirs(read(), dirs);
  }
  if (opts.rmContext !== undefined) {
    task.contextDirs = removeContextDirs(read(), parseContextList(opts.rmContext));
  }

  if (opts.context === undefined && opts.addContext === undefined && opts.rmContext === undefined) {
    // Bare `fader edit <slug>`: show current context dirs.
    const dirs = read();
    if (dirs.length === 0) {
      info(`No context dirs for ${task.id}. Add with: fader edit ${task.id} --add-context <dir>`);
      return;
    }
    info(`Context dirs for ${task.id}:`);
    for (const d of dirs) info(`  ${d}`);
    info(`Edit: fader edit ${task.id} --add-context <dir>[:<dir>…] · --rm-context <dir>`);
    return;
  }

  upsertTask(owningRoot, task);
  const dirs = read();
  info(dirs.length > 0 ? `Context dirs (${dirs.length}):` : "Context dirs cleared.");
  for (const d of dirs) info(`  ${d}`);
  if (task.sessionId) {
    info(`Apply to the running session: fader restart ${task.id} (resumes the pi conversation).`);
  } else {
    info(`Applies at the next fader start ${task.id}.`);
  }
}
