import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";
import {
  applyModalOverlay,
  modalInputLine,
  modalOverlayLines,
  type ModalContent,
} from "../src/lib/dashboard/modal.ts";
import {
  startTextPrompt,
  textPromptContent,
  textPromptKey,
} from "../src/lib/dashboard/text-prompt.ts";

function plain(lines: readonly string[]): string {
  return lines.map(stripVTControlCharacters).join("\n");
}

test("modal: content is centered, width-exact and includes badge/hint", () => {
  const content: ModalContent = {
    title: "Merge task",
    body: ["Merge demo into main?", "Nothing is pushed to a remote."],
    hint: "Enter confirm · Esc cancel",
    badge: "CONFIRM",
    tone: "amber",
  };
  const overlay = modalOverlayLines(content, 80, 24);
  assert.ok(overlay.top > 0);
  for (const line of overlay.lines) assert.equal(visibleLength(line), 80);
  const text = plain(overlay.lines);
  assert.match(text, /Merge task/);
  assert.match(text, /CONFIRM/);
  assert.match(text, /Nothing is pushed/);
  assert.match(text, /Enter confirm/);

  const frame = Array.from({ length: 24 }, () => "x".repeat(80));
  const composed = applyModalOverlay(frame, 80, 24, content);
  assert.equal(composed.length, 24);
  for (const line of composed) assert.equal(visibleLength(line), 80);
});

test("modal: input line shows a cursor and a placeholder", () => {
  const empty = modalInputLine("", "Type here…", 30);
  assert.match(stripVTControlCharacters(empty), /› Type here…/);
  assert.ok(empty.includes("\x1b[7m"), "cursor is inverse video");
  assert.equal(visibleLength(empty), 13);

  const long = modalInputLine("a".repeat(100), "ignored", 20);
  assert.match(stripVTControlCharacters(long), /^› …a+/);
  assert.ok(visibleLength(long) <= 20);
});

test("text prompt: edits, validates, submits and cancels", () => {
  let state = startTextPrompt("Ask about demo", "Question");
  state = { ...state, buffer: "why" };
  state = textPromptKey(state, { sequence: "?" }).state;
  assert.equal(state.buffer, "why?");
  state = textPromptKey(state, { name: "backspace" }).state;
  assert.equal(state.buffer, "why");

  const empty = textPromptKey(startTextPrompt("Answer demo", "Response"), { sequence: "\r" });
  assert.match(empty.state.error!, /Enter a value/);

  const submit = textPromptKey({ ...state, buffer: "why this order?" }, { sequence: "\r" });
  assert.equal(submit.submit, "why this order?");

  assert.equal(textPromptKey(state, { sequence: "\u001b" }).cancel, true);
  assert.equal(textPromptKey(state, { sequence: "\u0003" }).cancel, true);
});

test("text prompt: content exposes the label, input and error", () => {
  let state = startTextPrompt("Answer demo", "Response", [
    "Which database should I use?",
    "  1) Postgres",
    "  2) SQLite",
  ]);
  const withDetail = plain(textPromptContent(state, 60).body);
  assert.match(withDetail, /Which database/);
  assert.match(withDetail, /1\) Postgres/);
  state = textPromptKey(state, { sequence: "\r" }).state;
  const content = textPromptContent(state, 60);
  assert.equal(content.title, "Answer demo");
  const text = plain(content.body);
  assert.match(text, /Response/);
  assert.match(text, /Enter a value/);
  assert.match(content.hint, /Enter submit/);
  assert.equal(content.badge, "INPUT");
});
