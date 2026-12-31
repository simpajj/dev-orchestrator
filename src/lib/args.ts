/**
 * Uniform argv parsing for the fader CLI. Global flags may appear anywhere,
 * including before the command (e.g. `fader --repo X spawn a --prompt ...`).
 * Exported so tests can pin the parser behavior — notably that every
 * space-separated value flag is listed in VALUE_FLAGS (a missing entry
 * silently turned `--linear-port-file <path>` into a boolean flag and the
 * path into a positional arg, which left the linear broker's port file
 * unwritten).
 */

export interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | boolean>;
  /** Every value seen for each flag, in argv order (repeatable flags). */
  lists: Map<string, string[]>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  const lists = new Map<string, string[]>();
  const remember = (name: string, value: string): void => {
    const values = lists.get(name) ?? [];
    values.push(value);
    lists.set(name, values);
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        const name = arg.slice(2, eq);
        const value = arg.slice(eq + 1);
        flags.set(name, value);
        remember(name, value);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--") && needsValue(arg.slice(2))) {
          const name = arg.slice(2);
          flags.set(name, next);
          remember(name, next);
          i++;
        } else {
          const name = arg.slice(2);
          flags.set(name, true);
          // A repeatable value flag with no value must fail downstream
          // instead of disappearing (e.g. a trailing bare --param).
          if (REPEATABLE_VALUE_FLAGS.has(name)) remember(name, "");
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags, lists };
}

/** Value flags that may appear more than once (collected in ParsedArgs.lists). */
export const REPEATABLE_VALUE_FLAGS = new Set(["param"]);

/** Flags that take a value even if the next token doesn't look like a flag. */
export const VALUE_FLAGS = new Set([
  "base",
  "into",
  "model",
  "thinking",
  "slug",
  "lines",
  "last",
  "prompt",
  "prompt-file",
  "timeout",
  "repo",
  "context",
  "repos",
  "task",
  "log",
  "port-file",
  "linear-port-file",
  "sandbox",
  "backend",
  "profile",
  "issue",
  "param",
  "add-context",
  "rm-context",
  "focus",
  "mode",
  "ask",
  "width",
  "diffs",
  "expand-diffs",
  "collapse-diffs",
  "ignore",
  "only",
  "parent-pid",
]);

export function needsValue(name: string): boolean {
  return VALUE_FLAGS.has(name);
}

export function str(flags: Map<string, string | boolean>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
}

export function bool(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true || typeof flags.get(name) === "string";
}
