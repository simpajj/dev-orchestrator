import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Interactive agent launcher script generator (shared by `fader start` and
 * `fader restart`): pi TUI + lifecycle-recorder extension + LSP navigation
 * extension + optional seatbelt sandbox + gateway proxy env + system-prompt
 * appendices (workspace map, conventions, context dirs) + optional pi session
 * resume.
 *
 * Unlike worker run.sh there is no commit.gpgsign override: interactive
 * commits use the user's global git config — with the 1Password signing
 * grant the signing agent socket is reachable, without it git fails loudly
 * (never silently unsigned).
 */
export interface LauncherOptions {
  gatewayPort?: number;
  sandboxPrefix?: string[];
  extPath: string;
  /** LSP navigation extension — interactive sessions get `lsp_*` tools. */
  lspExtPath?: string;
  worktree: string;
  agentDir?: string;
  gitConfig?: Array<{ k: string; v: string }>;
  /** Multi-repo workspace map file — appended to pi's system prompt. */
  workspaceMapPath?: string;
  /** Commit/PR conventions file — appended to pi's system prompt. */
  conventionsPath?: string;
  /** Read-only context dirs doc — appended to pi's system prompt. */
  contextPath?: string;
  /** Resume this pi session by file path or id (--session); absent → fresh. */
  piSessionRef?: string;
  /**
   * Initial interactive message (e.g. composed review findings). Passed after
   * `--` so prompt text that starts with a dash is never parsed as a flag.
   */
  prompt?: string;
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export function interactiveRunSh(
  dir: string,
  opts: LauncherOptions,
): string {
  const cacheLines =
    opts.gatewayPort === undefined
      ? ""
      : [
          `export XDG_CACHE_HOME="$RUN_CACHE"`,
          `export npm_config_cache="$RUN_CACHE/npm"`,
        ].join("\n");
  const proxyLines =
    opts.gatewayPort === undefined
      ? ""
      : [
          `export RUN_CACHE="$(dirname "$1")/cache"`,
          `mkdir -p "$RUN_CACHE/npm"`,
          `export HTTP_PROXY=http://localhost:${opts.gatewayPort}`,
          `export HTTPS_PROXY=http://localhost:${opts.gatewayPort}`,
          `export http_proxy=http://localhost:${opts.gatewayPort}`,
          `export https_proxy=http://localhost:${opts.gatewayPort}`,
          `export ALL_PROXY=http://localhost:${opts.gatewayPort}`,
          `export all_proxy=http://localhost:${opts.gatewayPort}`,
          // localhost is the linear credential broker's only exemption;
          // everything else must traverse the gateway.
          `export NO_PROXY="localhost" no_proxy="localhost"`,
        ].join("\n");
  const agentDirLine = opts.agentDir ? `export PI_CODING_AGENT_DIR="${opts.agentDir}"` : "";
  const gitEntries = [...(opts.gitConfig ?? [])];
  const gitLines =
    gitEntries.length === 0
      ? ""
      : [
          `export GIT_CONFIG_COUNT=${gitEntries.length}`,
          ...gitEntries.flatMap((e, i) => [
            `export GIT_CONFIG_KEY_${i}=${e.k}`,
            `export GIT_CONFIG_VALUE_${i}='${e.v.replace(/'/g, "'\\''")}'`,
          ]),
        ].join("\n");
  const envSource = `_env="$(dirname "$0")/env.sh"; [ -f "$_env" ] && . "$_env"; unset _env`;
  // Anti-hang defaults for the agent's tool-driven commands, after env.sh
  // so a per-task env override wins. CI=true stops test runners from
  // auto-entering watch mode (jest/vitest hang forever waiting for
  // keystrokes no one will send); npm_config_yes stops npx's interactive
  // install prompt, which blocks forever on closed stdin. See the same
  // block in lib/workers/store.ts (worker run.sh) — keep them in sync.
  const antiHangLines = [
    `export CI="true"`,
    `export npm_config_yes="true"`,
  ].join("\n");
  const prefix =
    opts.sandboxPrefix && opts.sandboxPrefix.length > 0
      ? `PREFIX=(${opts.sandboxPrefix.map((a) => JSON.stringify(a)).join(" ")})`
      : `PREFIX=()`;
  // Multi-repo: the agent must know its non-primary worktrees exist (and
  // that worktree .env copies are dev-only/unreadable). A file arg keeps
  // the multi-line map out of shell quoting entirely.
  const wsFlag = opts.workspaceMapPath ? ` --append-system-prompt "${opts.workspaceMapPath}"` : "";
  // Commit/PR conventions — the orchestrator's voice, same text headless
  // workers get (prompts.* in ~/.fader/config.json overrides).
  const convFlag = opts.conventionsPath ? ` --append-system-prompt "${opts.conventionsPath}"` : "";
  // Read-only context dirs (task.contextDirs — see lib/context.ts).
  const ctxFlag = opts.contextPath ? ` --append-system-prompt "${opts.contextPath}"` : "";
  // Session resume (fader restart): --session accepts a file path or id;
  // restart passes the resolved session file path (see commands/restart.ts).
  const sessionFlag = opts.piSessionRef ? ` --session "${opts.piSessionRef}"` : "";
  // Initial message (review findings): pi treats positional messages as the
  // first turn of the interactive conversation. `--` keeps dash-leading
  // prompt text out of option parsing.
  const promptFlag = opts.prompt ? ` -- ${shellQuote(opts.prompt)}` : "";
  // Interactive LSP tools: headless workers get them from worker-monitor.ts;
  // a separate extension keeps monitoring out of human-driven sessions.
  const lspFlag = opts.lspExtPath ? ` -e "${opts.lspExtPath}"` : "";
  const content = `#!/bin/bash
# Generated by fader start - do not edit.
set -u
cd "${opts.worktree}" || exit 127
export FADER_LIFECYCLE_LOG="$1"
${agentDirLine}
${envSource}
${antiHangLines}
${gitLines}
${proxyLines}
${cacheLines}
${prefix}
exec \${PREFIX[@]+"\${PREFIX[@]}"} pi -e "${opts.extPath}"${lspFlag}${wsFlag}${convFlag}${ctxFlag}${sessionFlag} --provider openrouter --model "$2" --thinking "$3"${promptFlag}
`;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "interactive.sh");
  writeFileSync(path, content, { mode: 0o755 });
  return path;
}
