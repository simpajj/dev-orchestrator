import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  version: string;
  bin: string | Record<string, string>;
};
const binPath =
  typeof pkg.bin === "string" ? join(root, pkg.bin) : join(root, Object.values(pkg.bin)[0]!);

test("CLI --version prints the package.json version", () => {
  const result = spawnSync(process.execPath, [join(root, "src", "cli.ts"), "--version"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), pkg.version);
});

test("bin launcher --version prints the package.json version", () => {
  const result = spawnSync(binPath, ["--version"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), pkg.version);
});
