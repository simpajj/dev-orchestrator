import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdDoctor, type DoctorOptions } from "../src/commands/doctor.ts";
import { TESTED_PI_VERSION_RANGE, type PiVersionResult } from "../src/lib/pi.ts";
import type { ReconcileResult } from "../src/lib/reconcile.ts";

// Keep the CA trust check out of the machine's real state.
const stateRoot = mkdtempSync(join(tmpdir(), "fader-doctor-pi-"));
process.env.FADER_STATE_ROOT = stateRoot;
test.after(() => rmSync(stateRoot, { recursive: true, force: true }));

const CLEAN: ReconcileResult = {
  rexAvailable: true,
  tmuxAvailable: true,
  problems: [],
  fixedCount: 0,
};

async function doctorOutput(pi: PiVersionResult, opts: DoctorOptions = {}): Promise<string[]> {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (msg) => logs.push(String(msg));
  try {
    await cmdDoctor(opts, {
      reconcile: async () => CLEAN,
      probePiVersion: async () => pi,
    });
  } finally {
    console.log = origLog;
  }
  return logs;
}

test("doctor: compatible pi version is reported with the installed version", async () => {
  const lines = await doctorOutput({ status: "ok", version: "1.5.2" });
  assert.ok(lines.includes("✔ pi 1.5.2 (compatible)"), lines.join("\n"));
});

test("doctor: missing pi reports PATH and the global install command", async () => {
  const lines = await doctorOutput({ status: "missing" });
  const text = lines.join("\n");
  assert.match(text, /pi: not found on PATH/);
  assert.ok(
    text.includes("npm install -g --ignore-scripts @earendil-works/pi-coding-agent"),
    text,
  );
  assert.doesNotMatch(text, /\(compatible\)/);
});

test("doctor: out-of-range pi warns with version, tested range and semantics", async () => {
  const lines = await doctorOutput({ status: "out_of_range", version: "2.0.1" });
  const text = lines.join("\n");
  assert.match(text, /pi 2\.0\.1/);
  assert.ok(text.includes(TESTED_PI_VERSION_RANGE), text);
  assert.match(text, /Event classification and worker extensions are tested against this range/);
});

test("doctor: unparseable pi --version output warns without claiming compatibility", async () => {
  const lines = await doctorOutput({ status: "unparseable", output: "??" });
  const text = lines.join("\n");
  assert.match(text, /could not parse `pi --version` output/);
  assert.doesNotMatch(text, /\(compatible\)/);
});

test("doctor: --fix never fixes, installs or upgrades pi", async () => {
  const lines = await doctorOutput({ status: "missing" }, { fix: true });
  const text = lines.join("\n");
  assert.ok(
    text.includes("npm install -g --ignore-scripts @earendil-works/pi-coding-agent"),
    "install command remains informational",
  );
  assert.doesNotMatch(text, /(?:would fix|fixed):.*pi/i);
});
