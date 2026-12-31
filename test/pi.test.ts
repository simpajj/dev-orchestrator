import { test } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TESTED_PI_VERSION_RANGE,
  compareSemVer,
  formatSemVer,
  isTestedPiVersion,
  parseSemVer,
  probePiVersion,
  type SemVer,
} from "../src/lib/pi.ts";

function parsed(input: string): SemVer {
  const version = parseSemVer(input);
  assert.ok(version, `expected to parse ${JSON.stringify(input)}`);
  return version;
}

test("semver: parses standard, prefixed and pi --version formats", () => {
  for (const input of ["1.5.2", "v1.5.2", "pi 1.5.2", "pi v1.5.2", "  pi version 1.5.2\n"]) {
    const version = parsed(input);
    assert.deepEqual(
      [version.major, version.minor, version.patch],
      [1, 5, 2],
      `wrong parse for ${JSON.stringify(input)}`,
    );
    assert.equal(formatSemVer(version), "1.5.2");
  }
  // build metadata is ignored; prerelease is retained
  assert.equal(formatSemVer(parsed("v1.6.0-beta.2+sha.abc")), "1.6.0-beta.2");
});

test("semver: rejects missing patches and non-version output", () => {
  for (const input of ["", "not a version", "1.5", "1.5.x", "abc1.5.2", "1.5.2.3", "unknown"]) {
    assert.equal(parseSemVer(input), null, `must not parse ${JSON.stringify(input)}`);
  }
});

test("semver: comparison handles numeric order, prereleases and releases", () => {
  assert.ok(compareSemVer(parsed("1.5.2"), parsed("1.5.3")) < 0);
  assert.ok(compareSemVer(parsed("1.10.0"), parsed("1.9.9")) > 0);
  assert.ok(compareSemVer(parsed("2.0.0"), parsed("1.99.99")) > 0);
  assert.equal(compareSemVer(parsed("v1.5.2"), parsed("1.5.2+build")), 0);
  assert.ok(compareSemVer(parsed("1.5.2-beta.2"), parsed("1.5.2-beta.11")) < 0);
  assert.ok(compareSemVer(parsed("1.5.2-beta"), parsed("1.5.2")) < 0);
  assert.ok(compareSemVer(parsed("1.5.2-alpha"), parsed("1.5.2-beta")) < 0);
});

test("semver: tested range is inclusive at the minimum and exclusive at the next major", () => {
  assert.equal(TESTED_PI_VERSION_RANGE, ">=1.5.2 <2.0.0");
  for (const input of ["1.5.2", "v1.5.3", "pi 1.5.99", "1.6.0", "1.10.0", "1.99.99"]) {
    assert.equal(isTestedPiVersion(input), true, `${input} must be in range`);
  }
  for (const input of ["1.5.1", "1.4.9", "1.5.2-beta.1", "1.6.0-beta.1", "2.0.0", "2.1.0"]) {
    assert.equal(isTestedPiVersion(input), false, `${input} must be out of range`);
  }
  assert.equal(isTestedPiVersion("not a version"), false);
});

test("probe: classifies missing, ok, out_of_range and unparseable output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-pi-probe-"));
  const previousPath = process.env.PATH;
  const bin = join(dir, "pi");
  try {
    process.env.PATH = dir;
    assert.deepEqual(await probePiVersion(), { status: "missing" });

    writeFileSync(bin, "#!/bin/sh\nprintf '1.5.2\\n'\n");
    chmodSync(bin, 0o755);
    let result = await probePiVersion();
    assert.equal(result.status, "ok");
    assert.equal(result.version, "1.5.2");

    writeFileSync(bin, "#!/bin/sh\nprintf 'pi 2.0.1\\n'\n");
    result = await probePiVersion();
    assert.equal(result.status, "out_of_range");
    assert.equal(result.version, "2.0.1");

    writeFileSync(bin, "#!/bin/sh\nprintf 'who knows\\n'\n");
    result = await probePiVersion();
    assert.equal(result.status, "unparseable");
    assert.equal(result.output, "who knows");
  } finally {
    process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
