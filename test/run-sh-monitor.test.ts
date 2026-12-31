import { test } from "node:test";
import { strict as assert } from "node:assert";
import { runShContent } from "../src/lib/workers/store.ts";

test("run.sh loads the monitor extension only when the env names it", () => {
  const sh = runShContent();
  // The gate reads env sourced before piArgs are built.
  assert.match(sh, /if \[ -n "\$\{FADER_MONITOR_EXTENSION:-\}" \]; then piArgs\+=\(-e "\$FADER_MONITOR_EXTENSION"\); fi/);
  // The gate sits after env.sh sourcing and before the pi invocation.
  const envSourceIdx = sh.indexOf('env="$(dirname "$0")/env.sh"');
  const gateIdx = sh.indexOf("FADER_MONITOR_EXTENSION");
  const piIdx = sh.indexOf('pi "${piArgs[@]}"');
  assert.ok(envSourceIdx > -1 && gateIdx > envSourceIdx && piIdx > gateIdx);
});

test("run.sh keeps its cache in FADER_RUN_DIR when events live in the trusted tree", () => {
  const sh = runShContent(7777, undefined, undefined, undefined, {});
  assert.match(sh, /RUN_CACHE="\$\{FADER_RUN_DIR:-\$\(dirname "\$2"\)\}\/cache"/);
});

test("run.sh keeps legacy behavior when no monitor env is present", () => {
  const sh = runShContent(undefined, undefined, undefined, undefined);
  assert.match(sh, /piArgs=\(--mode json --provider openrouter/);
  // Without a gateway port, no proxy env.
  assert.ok(!sh.includes("HTTP_PROXY"));
});
