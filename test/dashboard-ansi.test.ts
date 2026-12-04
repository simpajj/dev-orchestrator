import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import { fitAnsi, padAnsi, truncateAnsi, visibleLength } from "../src/lib/dashboard/ansi.ts";

test("dashboard ansi: visible length ignores SGR color sequences", () => {
  assert.equal(visibleLength("\x1b[31mhello\x1b[0m"), 5);
  assert.equal(visibleLength("\x1b[1;38;5;196mwide\x1b[0m"), 4);
});

test("dashboard ansi: truncation preserves complete escapes and appends a reset", () => {
  const input = "\x1b[38;5;196mabcdef\x1b[0m";
  const out = truncateAnsi(input, 4);
  assert.equal(visibleLength(out), 4);
  assert.equal(stripVTControlCharacters(out), "abc…");
  assert.ok(out.startsWith("\x1b[38;5;196m"), "full color sequence must be preserved");
  assert.ok(out.endsWith("\x1b[0m"), "styled output must reset before chrome/padding");
});

test("dashboard ansi: a styled line that fits still resets before padding", () => {
  const out = fitAnsi("\x1b[32mok\x1b[0m", 6);
  assert.equal(visibleLength(out), 6);
  assert.ok(out.startsWith("\x1b[32mok"));
  assert.ok(out.includes("\x1b[0m"));
  assert.equal(stripVTControlCharacters(out), "ok    ");
});

test("dashboard ansi: fit and pad always return the requested visible width", () => {
  assert.equal(visibleLength(fitAnsi("abcdef", 3)), 3);
  assert.equal(stripVTControlCharacters(fitAnsi("abcdef", 3)), "ab…");
  assert.equal(stripVTControlCharacters(padAnsi("x", 4)), "x   ");
  assert.equal(fitAnsi("", 0), "");
  assert.equal(truncateAnsi("anything", 0), "");
});

test("dashboard ansi: wide source text never leaves a partial escape", () => {
  const input = "\x1b[1mbold\x1b[22m and normal text";
  const out = truncateAnsi(input, 8);
  assert.equal(visibleLength(out), 8);
  // Every ESC in the result starts a complete sequence (reset included).
  assert.equal((out.match(/\x1b/g) ?? []).length, 3);
  assert.equal(stripVTControlCharacters(out), "bold an…");
});
