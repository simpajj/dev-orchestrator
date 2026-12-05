/**
 * Persistent TypeScript language-server client for worker agents.
 *
 * One child process per worker, started lazily on the first LSP tool call
 * and reused for the rest of the session. It runs in the worker's cwd (the
 * task worktree) and therefore inherits the existing Seatbelt sandbox —
 * no extra process policy is introduced here.
 *
 * Failures degrade to a clear message: a missing binary or a repository
 * without `tsconfig.json` must never crash the worker.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  displayPath,
  formatDefinition,
  formatDiagnostics,
  formatDocumentSymbols,
  formatHover,
  formatReferences,
  type DefinitionResult,
  type LspDiagnostic,
  type LspDocumentSymbol,
  type LspHover,
  type LspLocation,
  type LspSymbolInformation,
} from "./format.ts";
import { MessageParser, encodeMessage } from "./jsonrpc.ts";
import { resolveSymbolPosition } from "./position.ts";

export class LspUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LspUnavailableError";
  }
}

export interface LspClientOptions {
  /** Task worktree — the language server's cwd. */
  cwd: string;
  /** Binary name, overridable for tests. */
  command?: string;
  requestTimeoutMs?: number;
  diagnosticsTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface DiagnosticWaiter {
  minVersion: number;
  finish: () => void;
}

interface DiagnosticState {
  version: number | null;
  items: LspDiagnostic[];
}

interface OpenedDocument {
  version: number;
  text: string;
}

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_DIAGNOSTICS_TIMEOUT_MS = 2_000;

export function findTsconfig(cwd: string): string | null {
  const candidate = join(cwd, "tsconfig.json");
  return existsSync(candidate) ? candidate : null;
}

/** Prefer the worktree's devDependency binary over whatever PATH has. */
function defaultCommand(cwd: string): string {
  const local = join(cwd, "node_modules", ".bin", "typescript-language-server");
  return existsSync(local) ? local : "typescript-language-server";
}

function errorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null ? (err as NodeJS.ErrnoException).code : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function languageIdFor(file: string): string {
  switch (extname(file)) {
    case ".tsx":
      return "typescriptreact";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "javascriptreact";
    default:
      return "typescript";
  }
}

export class LspClient {
  readonly cwd: string;
  private readonly command: string;
  private readonly requestTimeoutMs: number;
  private readonly diagnosticsTimeoutMs: number;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly rootUri: string;
  private readonly rootName: string;

  private child: ChildProcessWithoutNullStreams | null = null;
  private parser = new MessageParser();
  private stderr = "";
  private spawnError: unknown = null;
  private started = false;
  private disposed = false;
  private startPromise: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly opened = new Map<string, OpenedDocument>();
  private readonly diagnosticsByUri = new Map<string, DiagnosticState>();
  private readonly diagnosticWaiters = new Map<string, DiagnosticWaiter[]>();
  private exitHandler: (() => void) | null = null;

  constructor(options: LspClientOptions) {
    this.cwd = resolve(options.cwd);
    this.command = options.command ?? defaultCommand(this.cwd);
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.diagnosticsTimeoutMs = options.diagnosticsTimeoutMs ?? DEFAULT_DIAGNOSTICS_TIMEOUT_MS;
    this.env = options.env;
    this.rootUri = pathToFileURL(this.cwd).href;
    this.rootName = basename(this.cwd);
  }

  /** True once the initialize handshake has completed. */
  get isRunning(): boolean {
    return this.started && this.child !== null;
  }

  async ensureStarted(): Promise<void> {
    if (this.disposed) throw new LspUnavailableError("LSP tools have been shut down for this session.");
    if (this.started) return;
    if (!this.startPromise) {
      this.startPromise = this.start().catch((err: unknown) => {
        this.startPromise = null;
        throw err;
      });
    }
    await this.startPromise;
  }

  private unavailable(err: unknown): LspUnavailableError {
    const code = errorCode(err) ?? errorCode(this.spawnError);
    const tail = this.stderr.trim().split("\n").slice(-4).join("\n");
    const suffix = tail.length > 0 ? `\nServer stderr:\n${tail}` : "";
    if (code === "ENOENT") {
      return new LspUnavailableError(
        `typescript-language-server is not installed or not on PATH (${this.command}). ` +
          `Install it with "npm install -g typescript-language-server typescript", or fall back to grep/read.`,
      );
    }
    return new LspUnavailableError(`typescript-language-server could not start: ${errorMessage(err)}${suffix}`);
  }

  private async start(): Promise<void> {
    if (this.disposed) throw new LspUnavailableError("LSP tools have been shut down for this session.");
    if (!findTsconfig(this.cwd)) {
      throw new LspUnavailableError(
        `No tsconfig.json found in ${this.cwd}. LSP navigation is only available for TypeScript repositories; ` +
          `fall back to grep/read.`,
      );
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.command, ["--stdio"], {
        cwd: this.cwd,
        env: this.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      throw this.unavailable(err);
    }

    this.child = child;
    this.parser = new MessageParser();
    this.stderr = "";
    this.spawnError = null;

    child.stdout.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      let messages: unknown[];
      try {
        messages = this.parser.push(chunk);
      } catch (err) {
        this.failPending(this.unavailable(err));
        return;
      }
      for (const message of messages) this.onMessage(message);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-8_000);
    });
    child.on("error", (err) => {
      this.spawnError = err;
      if (this.child === child) this.failPending(this.unavailable(err));
    });
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.started = false;
      this.startPromise = null;
      this.removeExitHandler();
      // The replacement process knows nothing about documents the old one had
      // open: drop the cache so syncFile() sends didOpen again. Cached
      // diagnostics go too, or the next diagnostics() call would return them
      // as if they came from the new server.
      this.opened.clear();
      this.diagnosticsByUri.clear();
      this.failPending(
        new LspUnavailableError(
          `typescript-language-server exited (${signal ?? `code ${code ?? "unknown"}`}). ` +
            `It will be restarted on the next LSP tool call.`,
        ),
      );
      this.finishAllDiagnosticWaiters();
    });

    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve());
        child.once("error", (err) => reject(err));
      });
      await this.request("initialize", {
        // Deliberately null. typescript-language-server starts a 3s watchdog
        // that calls process.kill(processId, 0) and exits(1) when that throws.
        // Sandboxed workers (Seatbelt) deny signalling other processes with
        // EPERM, so a real pid makes the server kill itself three seconds into
        // every session, leaving navigation dead. The stdio pipe is the real
        // lifecycle link: when this client dies the server reads EOF and exits.
        processId: null,
        clientInfo: { name: "dev-orchestrator" },
        rootPath: this.cwd,
        rootUri: this.rootUri,
        workspaceFolders: [{ uri: this.rootUri, name: this.rootName }],
        capabilities: {
          workspace: {
            configuration: true,
            workspaceFolders: true,
          },
          textDocument: {
            synchronization: { dynamicRegistration: false },
            definition: { linkSupport: true },
            references: {},
            hover: { contentFormat: ["markdown", "plaintext"] },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            publishDiagnostics: { relatedInformation: true },
          },
        },
      });
      this.notify("initialized", {});
      this.started = true;
      this.exitHandler = () => {
        try {
          this.child?.kill("SIGKILL");
        } catch {
          // process is already exiting
        }
      };
      process.on("exit", this.exitHandler);
    } catch (err) {
      this.started = false;
      this.startPromise = null;
      this.child = null;
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      throw this.unavailable(err);
    }
  }

  private removeExitHandler(): void {
    if (this.exitHandler) {
      process.off("exit", this.exitHandler);
      this.exitHandler = null;
    }
  }

  private onMessage(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    const message = raw as RpcMessage;

    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        this.respondToServerRequest(message.id, message.method, message.params);
      } else {
        this.onNotification(message.method, message.params);
      }
      return;
    }

    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      const code = message.error.code !== undefined ? ` (${message.error.code})` : "";
      pending.reject(new Error(`${message.error.message ?? "LSP request failed"}${code}`));
    } else {
      pending.resolve(message.result);
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (method !== "textDocument/publishDiagnostics") return;
    if (typeof params !== "object" || params === null) return;
    const payload = params as { uri?: unknown; version?: unknown; diagnostics?: unknown };
    if (typeof payload.uri !== "string") return;
    const version =
      typeof payload.version === "number"
        ? payload.version
        : (this.opened.get(payload.uri)?.version ?? null);
    const items = Array.isArray(payload.diagnostics) ? (payload.diagnostics as LspDiagnostic[]) : [];
    this.diagnosticsByUri.set(payload.uri, { version, items });
    this.resolveDiagnosticWaiters(payload.uri);
  }

  private respondToServerRequest(id: number | string, method: string, params: unknown): void {
    let result: unknown = null;
    switch (method) {
      case "workspace/configuration": {
        const items = (params as { items?: unknown } | null)?.items;
        result = Array.isArray(items) ? items.map(() => null) : [];
        break;
      }
      case "workspace/workspaceFolders":
        result = [{ uri: this.rootUri, name: this.rootName }];
        break;
      case "workspace/applyEdit":
        result = { applied: false };
        break;
      default:
        result = null;
    }
    this.write({ jsonrpc: "2.0", id, result });
  }

  private write(message: unknown): void {
    const child = this.child;
    if (!child || !child.stdin.writable) return;
    try {
      child.stdin.write(encodeMessage(message));
    } catch {
      // The child exit handler reports the failure.
    }
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private request<T = unknown>(method: string, params: unknown, timeoutMs = this.requestTimeoutMs): Promise<T> {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return Promise.reject(new LspUnavailableError("typescript-language-server is not running."));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP ${method} request timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        child.stdin.write(encodeMessage({ jsonrpc: "2.0", id, method, params }), (err) => {
          if (!err) return;
          const pending = this.pending.get(id);
          if (!pending) return;
          this.pending.delete(id);
          clearTimeout(pending.timer);
          pending.reject(new Error(`LSP ${method} write failed: ${err.message}`));
        });
      } catch (err) {
        const pending = this.pending.get(id);
        if (pending) {
          this.pending.delete(id);
          clearTimeout(pending.timer);
        }
        reject(new Error(`LSP ${method} write failed: ${errorMessage(err)}`));
      }
    });
  }

  private failPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private resolveDiagnosticWaiters(uri: string): void {
    const waiters = this.diagnosticWaiters.get(uri);
    if (!waiters || waiters.length === 0) return;
    const state = this.diagnosticsByUri.get(uri);
    const current = state?.version ?? null;
    const remaining: DiagnosticWaiter[] = [];
    for (const waiter of waiters) {
      if (current === null || current >= waiter.minVersion) waiter.finish();
      else remaining.push(waiter);
    }
    if (remaining.length === 0) this.diagnosticWaiters.delete(uri);
    else this.diagnosticWaiters.set(uri, remaining);
  }

  private finishAllDiagnosticWaiters(): void {
    for (const waiters of this.diagnosticWaiters.values()) {
      for (const waiter of waiters) waiter.finish();
    }
    this.diagnosticWaiters.clear();
  }

  private waitForDiagnostics(uri: string, minVersion: number): Promise<void> {
    const cached = this.diagnosticsByUri.get(uri);
    if (cached && (cached.version === null || cached.version >= minVersion)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const waiters = this.diagnosticWaiters.get(uri);
        if (waiters) {
          const remaining = waiters.filter((waiter) => waiter.finish !== finish);
          if (remaining.length === 0) this.diagnosticWaiters.delete(uri);
          else this.diagnosticWaiters.set(uri, remaining);
        }
        resolve();
      };
      const timer = setTimeout(finish, this.diagnosticsTimeoutMs);
      const waiters = this.diagnosticWaiters.get(uri) ?? [];
      waiters.push({ minVersion, finish });
      this.diagnosticWaiters.set(uri, waiters);
    });
  }

  /** Resolve a tool-supplied path against the worktree, stripping pi's `@`. */
  resolveFile(file: string): string {
    const normalized = file.startsWith("@") ? file.slice(1) : file;
    return resolve(this.cwd, normalized);
  }

  /** Open or full-sync a document so edits are visible to the server. */
  private syncFile(file: string): { uri: string; version: number; text: string } {
    const absPath = this.resolveFile(file);
    const text = readFileSync(absPath, "utf8");
    const uri = pathToFileURL(absPath).href;
    const current = this.opened.get(uri);
    if (!current) {
      this.opened.set(uri, { version: 1, text });
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: languageIdFor(absPath), version: 1, text },
      });
      return { uri, version: 1, text };
    }
    if (current.text !== text) {
      current.version += 1;
      current.text = text;
      this.notify("textDocument/didChange", {
        textDocument: { uri, version: current.version },
        contentChanges: [{ text }],
      });
    }
    return { uri, version: current.version, text: current.text };
  }

  async definition(file: string, line: number, symbol: string): Promise<string> {
    await this.ensureStarted();
    const doc = this.syncFile(file);
    const position = resolveSymbolPosition(doc.text, line, symbol);
    const result = await this.request<DefinitionResult>("textDocument/definition", {
      textDocument: { uri: doc.uri },
      position,
    });
    return formatDefinition(result, this.cwd);
  }

  async references(file: string, line: number, symbol: string, cap = 50): Promise<string> {
    await this.ensureStarted();
    const doc = this.syncFile(file);
    const position = resolveSymbolPosition(doc.text, line, symbol);
    const result = await this.request<LspLocation[] | null>("textDocument/references", {
      textDocument: { uri: doc.uri },
      position,
      context: { includeDeclaration: true },
    });
    return formatReferences(result ?? [], this.cwd, cap);
  }

  async hover(file: string, line: number, symbol: string): Promise<string> {
    await this.ensureStarted();
    const doc = this.syncFile(file);
    const position = resolveSymbolPosition(doc.text, line, symbol);
    const result = await this.request<LspHover | null>("textDocument/hover", {
      textDocument: { uri: doc.uri },
      position,
    });
    return formatHover(result);
  }

  async diagnostics(file: string): Promise<string> {
    await this.ensureStarted();
    const doc = this.syncFile(file);
    await this.waitForDiagnostics(doc.uri, doc.version);
    const state = this.diagnosticsByUri.get(doc.uri);
    return formatDiagnostics(state?.items ?? [], displayPath(doc.uri, this.cwd));
  }

  async symbols(file: string): Promise<string> {
    await this.ensureStarted();
    const doc = this.syncFile(file);
    const result = await this.request<Array<LspDocumentSymbol | LspSymbolInformation> | null>(
      "textDocument/documentSymbol",
      { textDocument: { uri: doc.uri } },
    );
    return formatDocumentSymbols(result ?? [], displayPath(doc.uri, this.cwd), this.cwd);
  }

  /** LSP shutdown/exit, then TERM→KILL with a bounded wait. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.removeExitHandler();
    const child = this.child;
    this.child = null;
    this.started = false;
    this.startPromise = null;
    this.failPending(new LspUnavailableError("LSP client shut down."));
    this.finishAllDiagnosticWaiters();
    if (!child) return;

    try {
      if (child.stdin.writable) {
        child.stdin.write(encodeMessage({ jsonrpc: "2.0", id: this.nextId++, method: "shutdown", params: null }));
        child.stdin.write(encodeMessage({ jsonrpc: "2.0", method: "exit" }));
      }
    } catch {
      // fall through to signals
    }

    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve();
      };
      const termTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          finish();
        }
      }, 100);
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
        finish();
      }, 2_000);
      child.once("exit", finish);
    });
  }
}
