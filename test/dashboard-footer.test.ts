import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stripVTControlCharacters } from "node:util";
import { visibleLength } from "../src/lib/dashboard/ansi.ts";
import {
  footerBindings,
  footerCandidates,
  formatTimestamp,
  renderFooterBar,
  type FooterBinding,
} from "../src/lib/dashboard/footer.ts";
import { resolveTaskCta, type CtaTaskInput } from "../src/lib/dashboard/cta.ts";

function cta(overrides: Partial<CtaTaskInput> = {}) {
  return resolveTaskCta({ status: "stopped", ...overrides });
}

function binding(bindings: FooterBinding[], key: string): FooterBinding {
  const found = bindings.find((candidate) => candidate.key === key);
  assert.ok(found, `footer binding ${key} must exist`);
  return found;
}

function withNoColor<T>(enabled: boolean, run: () => T): T {
  const previous = process.env["NO_COLOR"];
  try {
    if (enabled) process.env["NO_COLOR"] = "1";
    else delete process.env["NO_COLOR"];
    return run();
  } finally {
    if (previous === undefined) delete process.env["NO_COLOR"];
    else process.env["NO_COLOR"] = previous;
  }
}

test("dashboard footer: scannable bar keeps core nav, primary actions, help and quit", () => {
  const bindings = footerBindings(cta({ status: "running" }));
  assert.deepEqual(
    bindings.map((entry) => entry.key),
    ["j/k", "1-4", "n", "/", "a", "m", "s", "r", "f", "c", "x", "S", "h", "q"],
  );
  assert.equal(binding(bindings, "j/k").label, "select");
  assert.equal(binding(bindings, "1-4").label, "tab");
  assert.equal(binding(bindings, "n").label, "new");
  assert.equal(binding(bindings, "/").label, "filter");
  assert.equal(binding(bindings, "x").label, "challenge");
  assert.equal(binding(bindings, "S").label, "sync");
  assert.equal(binding(bindings, "s").label, "stop");
  assert.equal(binding(bindings, "h").label, "help");
  assert.equal(binding(bindings, "q").label, "quit");
});

test("dashboard footer: the CTA's 1-2 primary keys are recommended in its accent", () => {
  const running = footerBindings(cta({ status: "running" }));
  assert.equal(binding(running, "a").state, "recommended");
  assert.equal(binding(running, "s").state, "recommended");
  assert.equal(binding(running, "c").state, "normal");

  const completed = footerBindings(cta({ status: "stopped", outcome: "completed" }));
  assert.equal(binding(completed, "m").state, "recommended");
  assert.equal(binding(completed, "s").state, "unavailable");
  assert.equal(binding(completed, "r").state, "unavailable");
  assert.equal(binding(completed, "f").state, "unavailable");

  const blocking = footerBindings(
    cta({ status: "stopped", outcome: "completed", blockingFindings: 2 }),
  );
  assert.equal(binding(blocking, "f").state, "recommended");
  assert.equal(binding(blocking, "m").state, "unavailable");

  const challenge = footerBindings(
    cta({
      status: "stopped",
      outcome: "completed",
      challenge: { verdict: "broken" },
    }),
  );
  assert.equal(binding(challenge, "f").state, "recommended");

  const recover = footerBindings(cta({ status: "stopped", outcome: "failed" }));
  assert.equal(binding(recover, "r").state, "recommended");
  assert.equal(binding(recover, "m").state, "unavailable");

  const waiting = footerBindings(cta({ status: "needs_input" }));
  assert.equal(binding(waiting, "m").state, "unavailable");
  assert.equal(binding(waiting, "r").state, "unavailable");
  assert.equal(binding(waiting, "s").state, "unavailable");
  assert.equal(binding(waiting, "f").state, "unavailable");
  assert.equal(binding(waiting, "A").state, "recommended");

  const plan = footerBindings(cta({ status: "awaiting_approval" }));
  assert.equal(binding(plan, "p").state, "recommended");
  assert.equal(binding(plan, "P").state, "recommended");
});

test("dashboard footer: CTA-only keys join the bar so every state has a visible recommendation", () => {
  const input = footerBindings(cta({ status: "needs_input" }));
  assert.equal(binding(input, "A").label, "answer");

  const plan = footerBindings(cta({ status: "awaiting_approval" }));
  assert.equal(binding(plan, "p").label, "edit");
  assert.equal(binding(plan, "P").label, "approve");

  const blocking = footerBindings(
    cta({ status: "stopped", outcome: "completed", blockingFindings: 1 }),
  );
  assert.equal(binding(blocking, "3").state, "recommended");
  assert.equal(binding(blocking, "f").state, "recommended");

  const completed = footerBindings(cta({ status: "stopped", outcome: "completed" }));
  assert.equal(binding(completed, "w").state, "recommended");
  assert.equal(binding(completed, "m").state, "recommended");
});

test("dashboard footer: recommended keys are bold+accent and unavailable keys dim", () => {
  withNoColor(false, () => {
    const running = cta({ status: "running" });
    const footer = renderFooterBar(140, new Date("2026-01-01T12:34:56Z"), running);
    assert.match(footer, /\x1b\[36m\x1b\[1ma\x1b\[22m\x1b\[39m/);
    assert.match(footer, /\x1b\[36m\x1b\[1ms\x1b\[22m\x1b\[39m/);
    assert.match(footer, /\x1b\[2mm\x1b\[22m/, "merge is dimmed while running");
    assert.match(footer, /\x1b\[2mr\x1b\[22m/, "retry is dimmed while running");
    assert.match(footer, /\x1b\[2mf\x1b\[22m/, "fix is dimmed without blocking findings");
    assert.match(stripVTControlCharacters(footer), /h help/);
    assert.match(stripVTControlCharacters(footer), /q quit/);
    assert.match(stripVTControlCharacters(footer), /updated \d\d:\d\d:\d\d/);
    assert.equal(visibleLength(footer), 140);
  });
});

test("dashboard footer: NO_COLOR retains hierarchy without any color SGR", () => {
  withNoColor(true, () => {
    const footer = renderFooterBar(
      140,
      new Date("2026-01-01T12:34:56Z"),
      cta({ status: "stopped", outcome: "completed" }),
    );
    assert.match(footer, /\x1b\[7m\x1b\[1mm\x1b\[22m\x1b\[27m/, "recommended key uses reverse+bold");
    assert.match(footer, /\x1b\[2ms\x1b\[22m/, "unavailable key is dim");
    assert.ok(!/\x1b\[(?:3[0-9]|4[0-9]|38;|48;)/.test(footer));
    assert.equal(visibleLength(footer), 140);
  });
});

test("dashboard footer: responsive layouts and exact width in narrow panes", () => {
  const running = cta({ status: "running" });
  const candidates = footerCandidates(running);
  assert.deepEqual(candidates.map((candidate) => candidate.layout), ["full", "medium", "compact", "minimal"]);
  assert.equal(candidates[0]!.bindings[0]!.label, "select");
  assert.equal(candidates[1]!.bindings[0]!.label, undefined);
  assert.equal(candidates[1]!.bindings.find((entry) => entry.key === "n")!.label, "new");
  assert.equal(candidates[1]!.bindings.find((entry) => entry.key === "a")!.label, "attach");
  assert.equal(candidates[2]!.bindings[0]!.label, undefined);
  assert.equal(candidates[2]!.bindings.find((entry) => entry.key === "n")!.label, undefined);
  assert.equal(candidates[3]!.bindings[0]!.label, undefined);

  for (const width of [1, 20, 40, 77, 100, 140]) {
    const line = renderFooterBar(width, new Date("2026-01-01T12:34:56Z"), running);
    assert.equal(visibleLength(line), width, `footer width ${width}`);
  }
});

test("dashboard footer: timestamp is local HH:MM:SS with a clean placeholder", () => {
  assert.match(formatTimestamp(new Date("2026-01-01T12:34:56Z")), /^\d\d:\d\d:\d\d$/);
  assert.equal(formatTimestamp(null), "--:--:--");
  assert.equal(formatTimestamp("not-a-date"), "--:--:--");
});
