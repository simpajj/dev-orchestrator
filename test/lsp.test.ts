import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MessageParser, contentLength, encodeMessage } from "../src/lib/lsp/jsonrpc.ts";
import { SymbolNotFoundError, resolveSymbolPosition } from "../src/lib/lsp/position.ts";
import {
  capReferences,
  formatDefinition,
  formatDiagnostics,
  formatDocumentSymbols,
  formatHover,
  formatReferences,
  type LspLocation,
} from "../src/lib/lsp/format.ts";
import { registerLspTools, type RegisterableTool } from "../src/lib/lsp/tools.ts";

// --- JSON-RPC framing -------------------------------------------------------

test("LSP framing: Content-Length measures UTF-8 bytes", () => {
  const frame = encodeMessage({ jsonrpc: "2.0", id: 1, result: "héllo" });
  const headerEnd = frame.indexOf("\r\n\r\n");
  assert.ok(headerEnd > 0);
  const header = frame.subarray(0, headerEnd).toString("ascii");
  const body = frame.subarray(headerEnd + 4);
  assert.equal(contentLength(header), body.length);
  assert.equal(JSON.parse(body.toString("utf8")).result, "héllo");
});

test("LSP framing: parser handles split chunks, multiple frames, unicode", () => {
  const first = encodeMessage({ jsonrpc: "2.0", id: 1, result: { text: "a😀b" } });
  const second = encodeMessage({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: "x" } });
  const parser = new MessageParser();

  // Split mid-header and mid-body.
  assert.deepEqual(parser.push(first.subarray(0, 8)), []);
  assert.deepEqual(parser.push(first.subarray(8, 20)), []);
  const rest = Buffer.concat([first.subarray(20), second]);
  const messages = parser.push(rest) as Array<Record<string, any>>;
  assert.equal(messages.length, 2);
  assert.equal(messages[0]!.result.text, "a😀b");
  assert.equal(messages[1]!.method, "textDocument/publishDiagnostics");
  assert.deepEqual(parser.push(Buffer.alloc(0)), []);
});

test("LSP framing: malformed headers/bodies are dropped, later frames survive", () => {
  const badHeader = Buffer.from("Content-Length: nope\r\n\r\n", "ascii");
  const badBody = Buffer.from("Content-Length: 4\r\n\r\nnope", "ascii");
  const good = encodeMessage({ jsonrpc: "2.0", id: 7, result: true });
  const parser = new MessageParser();
  const messages = parser.push(Buffer.concat([badHeader, badBody, good])) as Array<Record<string, any>>;
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.id, 7);
  assert.equal(messages[0]!.result, true);
});

test("LSP framing: header lookup is case-insensitive and tolerates extra headers", () => {
  assert.equal(contentLength("content-length: 12\r\nContent-Type: application/vscode-jsonrpc"), 12);
  assert.equal(contentLength("Content-Length: 0"), 0);
  assert.equal(contentLength("Content-Type: application/vscode-jsonrpc"), null);
});

// --- symbol → column resolution --------------------------------------------

test("symbol resolution: 1-indexed line becomes a zero-based LSP position", () => {
  const text = ["const foo = 1;", "  const bar = foo + foo;", "export function baz() {}"].join("\n");
  assert.deepEqual(resolveSymbolPosition(text, 2, "bar"), { line: 1, character: 8 });
  // First occurrence on the line wins; the model supplies text, never a column.
  assert.deepEqual(resolveSymbolPosition(text, 2, "foo"), { line: 1, character: 14 });
  assert.deepEqual(resolveSymbolPosition(text, 3, "baz"), { line: 2, character: 16 });
});

test("symbol resolution: CRLF files and Unicode prefixes keep UTF-16 columns", () => {
  const text = "const emoji = \"😀\";\r\nconst target = emoji;\r\n";
  assert.deepEqual(resolveSymbolPosition(text, 2, "target"), { line: 1, character: 6 });
  assert.deepEqual(resolveSymbolPosition(text, 2, "emoji"), { line: 1, character: 15 });
});

test("symbol resolution: missing symbol and bad lines fail with actionable messages", () => {
  const text = "const foo = 1;\nconst bar = 2;\n";
  assert.throws(
    () => resolveSymbolPosition(text, 1, "bar"),
    (err: unknown) =>
      err instanceof SymbolNotFoundError &&
      /not found on line 1/.test(err.message) &&
      /"const foo = 1;"/.test(err.message),
  );
  assert.throws(() => resolveSymbolPosition(text, 0, "foo"), /positive integer/);
  assert.throws(() => resolveSymbolPosition(text, 9, "foo"), /past the end of the file/);
  assert.throws(() => resolveSymbolPosition(text, 1, ""), /must not be empty/);
});

// --- result formatting / capping -------------------------------------------

function location(cwd: string, index: number): LspLocation {
  return {
    uri: pathToFileURL(join(cwd, `file${index % 4}.ts`)).href,
    range: {
      start: { line: index, character: index % 7 },
      end: { line: index, character: (index % 7) + 3 },
    },
  };
}

test("references: capped at 50 with the total count and remainder", () => {
  const cwd = "/repo/worktree";
  const locations = Array.from({ length: 60 }, (_, i) => location(cwd, i));
  const capped = capReferences(locations, 50);
  assert.equal(capped.total, 60);
  assert.equal(capped.shown.length, 50);
  assert.equal(capped.truncated, true);

  const output = formatReferences(locations, cwd, 50);
  assert.match(output, /References \(60 total, showing first 50\):/);
  assert.match(output, /file0\.ts:1:1/);
  assert.match(output, /\.\.\. and 10 more references \(truncated at 50\)/);
  assert.equal(output.split("\n").filter((line) => line.startsWith("- ")).length, 50);

  // Small result sets carry no truncation noise.
  const few = formatReferences(locations.slice(0, 2), cwd, 50);
  assert.match(few, /References \(2 total\):/);
  assert.doesNotMatch(few, /truncated/);
  assert.match(formatReferences([], cwd), /No references found/);
});

test("definition/hover/diagnostics/symbols: compact model-facing text", () => {
  const cwd = "/repo/worktree";
  const loc = location(cwd, 3);
  assert.match(formatDefinition(loc, cwd), /^Definition: file3\.ts:4:4$/);
  assert.match(formatDefinition([loc, location(cwd, 4)], cwd), /Definitions \(2\):/);
  assert.match(formatDefinition(null, cwd), /No definition found/);
  assert.match(
    formatDefinition({ targetUri: loc.uri, targetRange: loc.range, targetSelectionRange: loc.range }, cwd),
    /file3\.ts:4:4/,
  );

  assert.equal(
    formatHover({ contents: { kind: "markdown", value: "```ts\nconst value: number\n```\n\nA value." } }),
    "```ts\nconst value: number\n```\n\nA value.",
  );
  assert.equal(formatHover({ contents: [{ language: "ts", value: "type T = string" }, "Doc"] }), "type T = string\n\nDoc");
  assert.match(formatHover(null), /No type information/);

  const diagnostics = [
    {
      range: { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } },
      severity: 1,
      source: "ts",
      code: 2322,
      message: "Type 'string' is not assignable to type 'number'.",
    },
    {
      range: { start: { line: 9, character: 0 }, end: { line: 9, character: 1 } },
      severity: 2,
      message: "Unused variable.",
    },
  ];
  const diag = formatDiagnostics(diagnostics, "src/a.ts");
  assert.match(diag, /src\/a\.ts: 2 diagnostics \(1 error, 1 warning\)/);
  assert.match(diag, /- line 3:5 \[error ts2322\] Type 'string'/);
  assert.match(diag, /- line 10:1 \[warning\] Unused variable/);
  assert.match(formatDiagnostics([], "src/a.ts"), /no TypeScript diagnostics/);

  const outline = formatDocumentSymbols(
    [
      {
        name: "Runner",
        kind: 5,
        range: { start: { line: 0, character: 0 }, end: { line: 9, character: 1 } },
        children: [
          {
            name: "run",
            kind: 6,
            detail: "(input: string)",
            range: { start: { line: 2, character: 2 }, end: { line: 5, character: 3 } },
          },
        ],
      },
    ],
    "src/runner.ts",
    cwd,
  );
  assert.match(outline, /Outline: src\/runner\.ts/);
  assert.match(outline, /- class Runner \(L1-10\)/);
  assert.match(outline, /  - method run \(input: string\) \(L3-6\)/);
  assert.match(
    formatDocumentSymbols(
      [{ name: "helper", kind: 12, location: location(cwd, 0), containerName: "Runner" }],
      "src/runner.ts",
      cwd,
    ),
    /- function Runner\.helper \(file0\.ts:1:1\)/,
  );
});

// --- graceful degradation ---------------------------------------------------

function capturePi(): { tools: Map<string, RegisterableTool>; pi: { registerTool(tool: RegisterableTool): void } } {
  const tools = new Map<string, RegisterableTool>();
  return {
    tools,
    pi: { registerTool: (tool) => tools.set(tool.name, tool) },
  };
}

test("graceful fallback: no tsconfig returns a clear message, no crash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lsp-no-tsconfig-"));
  const { tools, pi } = capturePi();
  const registered = registerLspTools(pi, { cwd: dir, command: "typescript-language-server" });
  try {
    const result = await tools.get("lsp_hover")!.execute("t1", { file: "a.ts", line: 1, symbol: "a" });
    assert.match(result.content[0]!.text, /No tsconfig\.json found/);
    assert.match(result.content[0]!.text, /fall back to grep\/read/);
    assert.equal(result.isError, undefined);
    // Repeated calls keep degrading, never throw.
    const again = await tools.get("lsp_definition")!.execute("t2", { file: "a.ts", line: 1, symbol: "a" });
    assert.match(again.content[0]!.text, /No tsconfig\.json found/);
  } finally {
    await registered.dispose();
  }
});

test("graceful fallback: missing typescript-language-server returns install guidance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lsp-missing-bin-"));
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  writeFileSync(join(dir, "a.ts"), "const value = 1;\n");
  const { tools, pi } = capturePi();
  const registered = registerLspTools(pi, {
    cwd: dir,
    command: join(dir, "definitely-not-typescript-language-server"),
  });
  try {
    const result = await tools.get("lsp_hover")!.execute("t1", { file: "a.ts", line: 1, symbol: "value" });
    assert.match(result.content[0]!.text, /not installed or not on PATH/);
    assert.match(result.content[0]!.text, /npm install -g typescript-language-server/);
    assert.equal(result.isError, undefined);
  } finally {
    await registered.dispose();
  }
});

// --- end-to-end client against a controllable fake server ------------------

const FAKE_LSP = String.raw`#!/usr/bin/env node
import { appendFileSync } from "node:fs";

appendFileSync(process.argv[1] + ".starts", "start\n");

let buffer = Buffer.alloc(0);
const docs = new Map();

function send(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\r\n\r\n");
  process.stdout.write(body);
}

function publish(uri, version) {
  const text = docs.get(uri) ?? "";
  send({
    jsonrpc: "2.0",
    method: "textDocument/publishDiagnostics",
    params: {
      uri,
      version,
      diagnostics: [{
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 1,
        source: "ts",
        code: 2322,
        message: "saw " + text.length + " chars",
      }],
    },
  });
}

function handle(message) {
  if (message.method === "initialize") {
    appendFileSync(process.argv[1] + ".init", JSON.stringify(message.params) + "\n");
    send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
    return;
  }
  if (message.method === "initialized") return;
  if (message.method === "textDocument/didOpen") {
    docs.set(message.params.textDocument.uri, message.params.textDocument.text);
    appendFileSync(process.argv[1] + ".opens", "open\n");
    publish(message.params.textDocument.uri, message.params.textDocument.version);
    return;
  }
  if (message.method === "textDocument/didChange") {
    docs.set(message.params.textDocument.uri, message.params.contentChanges[0].text);
    publish(message.params.textDocument.uri, message.params.textDocument.version);
    return;
  }
  if (message.method === "textDocument/definition") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        uri: message.params.textDocument.uri,
        range: { start: { line: 2, character: 4 }, end: { line: 2, character: 7 } },
      },
    });
    return;
  }
  if (message.method === "textDocument/references") {
    const uri = message.params.textDocument.uri;
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: Array.from({ length: 60 }, (_, i) => ({
        uri,
        range: { start: { line: i, character: 0 }, end: { line: i, character: 3 } },
      })),
    });
    return;
  }
  if (message.method === "textDocument/hover") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { contents: { kind: "markdown", value: "const foo: number\n\nJSDoc for foo" } },
    });
    // Crash after answering so the client sees a live server that then dies,
    // like typescript-language-server's watchdog exiting mid-session.
    if ((docs.get(message.params.textDocument.uri) ?? "").includes("please-crash")) {
      setTimeout(() => process.exit(1), 20);
    }
    return;
  }
  if (message.method === "textDocument/documentSymbol") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: [{
        name: "Foo",
        kind: 5,
        range: { start: { line: 0, character: 0 }, end: { line: 9, character: 1 } },
        children: [{
          name: "run",
          kind: 6,
          range: { start: { line: 2, character: 2 }, end: { line: 4, character: 3 } },
        }],
      }],
    });
    return;
  }
  if (message.method === "shutdown") {
    send({ jsonrpc: "2.0", id: message.id, result: null });
    return;
  }
  if (message.method === "exit") process.exit(0);
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) return;
    const header = buffer.subarray(0, headerEnd).toString("ascii");
    const match = /content-length:\s*(\d+)/i.exec(header);
    if (!match) {
      buffer = buffer.subarray(headerEnd + 4);
      continue;
    }
    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    if (buffer.length < bodyStart + length) return;
    const body = buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
    buffer = buffer.subarray(bodyStart + length);
    try {
      handle(JSON.parse(body));
    } catch {
      // ignore malformed test input
    }
  }
});
`;

test("LSP client: one warm process, didOpen/didChange sync, all five queries", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lsp-fake-"));
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  const file = join(dir, "fake.ts");
  writeFileSync(file, "const foo = 1;\nconst bar = foo;\n");
  const server = join(dir, "fake-lsp.mjs");
  writeFileSync(server, FAKE_LSP, { mode: 0o755 });

  const { tools, pi } = capturePi();
  const registered = registerLspTools(pi, { cwd: dir, command: server });
  try {
    const definition = await tools.get("lsp_definition")!.execute("t1", {
      file: "fake.ts",
      line: 2,
      symbol: "bar",
    });
    assert.match(definition.content[0]!.text, /^Definition: fake\.ts:3:5$/);

    const hover = await tools.get("lsp_hover")!.execute("t2", { file: "fake.ts", line: 1, symbol: "foo" });
    assert.match(hover.content[0]!.text, /const foo: number/);
    assert.match(hover.content[0]!.text, /JSDoc for foo/);

    const symbols = await tools.get("lsp_symbols")!.execute("t3", { file: "fake.ts" });
    assert.match(symbols.content[0]!.text, /class Foo \(L1-10\)/);
    assert.match(symbols.content[0]!.text, /method run \(L3-5\)/);

    const references = await tools.get("lsp_references")!.execute("t4", {
      file: "fake.ts",
      line: 1,
      symbol: "foo",
    });
    assert.match(references.content[0]!.text, /References \(60 total, showing first 50\)/);
    assert.match(references.content[0]!.text, /and 10 more/);

    const firstDiag = await tools.get("lsp_diagnostics")!.execute("t5", { file: "fake.ts" });
    const firstLength = /saw (\d+) chars/.exec(firstDiag.content[0]!.text)?.[1];
    assert.ok(firstLength, "fake diagnostics must include the synced text length");

    // didChange: edited content reaches the server before the next query.
    writeFileSync(file, "const foo = 1;\nconst bar = foo;\n// edited\n");
    const secondDiag = await tools.get("lsp_diagnostics")!.execute("t6", { file: "fake.ts" });
    const secondLength = /saw (\d+) chars/.exec(secondDiag.content[0]!.text)?.[1];
    assert.ok(secondLength, "edited diagnostics must be published");
    assert.notEqual(secondLength, firstLength);

    // One server process served every call.
    const starts = readFileSync(server + ".starts", "utf8").trim().split("\n");
    assert.equal(starts.length, 1);
    assert.equal(registered.client.isRunning, true);

    // processId is null on purpose: typescript-language-server's watchdog
    // kills itself when process.kill(processId, 0) throws, which is exactly
    // what happens under a worker sandbox (EPERM).
    const init = JSON.parse(readFileSync(server + ".init", "utf8").trim().split("\n")[0]!);
    assert.equal(init.processId, null);
  } finally {
    await registered.dispose();
  }
  assert.equal(registered.client.isRunning, false);
});

test("LSP client: a restarted server re-opens known documents for navigation", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lsp-restart-"));
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  const file = join(dir, "fake.ts");
  writeFileSync(file, "const foo = 1;\n// please-crash\nconst bar = foo;\n");
  const server = join(dir, "fake-lsp.mjs");
  writeFileSync(server, FAKE_LSP, { mode: 0o755 });

  const { tools, pi } = capturePi();
  const registered = registerLspTools(pi, { cwd: dir, command: server });
  try {
    // First server: opens the document, then exits right after the hover.
    const hover = await tools.get("lsp_hover")!.execute("r1", { file: "fake.ts", line: 1, symbol: "foo" });
    assert.match(hover.content[0]!.text, /const foo: number/);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(registered.client.isRunning, false);

    // The next call spawns a replacement. It must receive didOpen again, or
    // navigation and diagnostics go blind on this document.
    const diagnostics = await tools.get("lsp_diagnostics")!.execute("r2", { file: "fake.ts" });
    assert.match(diagnostics.content[0]!.text, /saw \d+ chars/, "replacement server must publish diagnostics for a re-opened document");
    assert.equal(registered.client.isRunning, true);

    const starts = readFileSync(server + ".starts", "utf8").trim().split("\n");
    const opens = readFileSync(server + ".opens", "utf8").trim().split("\n");
    assert.equal(starts.length, 2, "a crashed server is restarted once");
    assert.equal(opens.length, 2, "each server process sees one didOpen");
  } finally {
    await registered.dispose();
  }
});
