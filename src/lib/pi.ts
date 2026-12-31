import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Pi releases whose event and extension semantics this codebase is tested
 * against. Pi is NOT a runtime dependency: a globally installed copy is
 * probed by `fader doctor`, and upgrades outside this range are surfaced.
 */
export const TESTED_PI_VERSION_RANGE = ">=1.5.2 <2.0.0";

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

/**
 * Parse a standard `X.Y.Z` version from common `pi --version` output
 * (`1.5.2`, `v1.5.2`, `pi 1.5.2`). Build metadata is ignored; a prerelease
 * suffix is retained for ordering. Returns null when no version is found.
 */
export function parseSemVer(input: string): SemVer | null {
  const match = /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(?:-((?:[0-9A-Za-z-]+)(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?(?=\s|$)/.exec(
    input.trim(),
  );
  if (!match) return null;
  const major = match[1];
  const minor = match[2];
  const patch = match[3];
  if (major === undefined || minor === undefined || patch === undefined) return null;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/** Render a parsed version without prefixes or build metadata. */
export function formatSemVer(version: SemVer): string {
  const core = `${version.major}.${version.minor}.${version.patch}`;
  return version.prerelease.length > 0 ? `${core}-${version.prerelease.join(".")}` : core;
}

/** Compare two versions using semver precedence (-1, 0, 1). */
export function compareSemVer(a: SemVer, b: SemVer): number {
  for (const part of ["major", "minor", "patch"] as const) {
    if (a[part] !== b[part]) return a[part] < b[part] ? -1 : 1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1; // a release outranks a prerelease
  if (b.length === 0) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const nx = Number(x);
      const ny = Number(y);
      if (nx !== ny) return nx < ny ? -1 : 1;
      continue;
    }
    if (xNumeric) return -1; // numeric identifiers sort before alphanumeric
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function testedBound(version: string): SemVer {
  const parsed = parseSemVer(version);
  if (!parsed) throw new Error(`invalid tested Pi version bound: ${version}`);
  return parsed;
}

const MIN_TESTED_PI = testedBound("1.5.2");
const MAX_TESTED_PI_EXCLUSIVE = testedBound("2.0.0");

/**
 * Is this version within the tested range? Prereleases are excluded (the
 * comparators carry no prerelease), matching standard semver range semantics.
 */
export function isTestedPiVersion(input: string): boolean {
  const version = parseSemVer(input);
  if (!version || version.prerelease.length > 0) return false;
  return (
    compareSemVer(version, MIN_TESTED_PI) >= 0 &&
    compareSemVer(version, MAX_TESTED_PI_EXCLUSIVE) < 0
  );
}

export type PiVersionStatus = "ok" | "out_of_range" | "missing" | "unparseable";

export interface PiVersionResult {
  status: PiVersionStatus;
  /** Normalized installed version when it parsed. */
  version?: string;
  /** Trimmed command output, when the probe produced any. */
  output?: string;
}

/** Probe `pi --version`; report-only, never installs or upgrades Pi. */
export async function probePiVersion(timeoutMs = 5_000): Promise<PiVersionResult> {
  let stdout = "";
  try {
    ({ stdout } = await run("pi", ["--version"], { timeout: timeoutMs }));
  } catch (err) {
    const e = err as { code?: string; stdout?: string; stderr?: string };
    if (e.code === "ENOENT") return { status: "missing" };
    const output = `${e.stdout ?? ""}${e.stderr ?? ""}`.trim();
    return { status: "unparseable", output: output || undefined };
  }
  const output = stdout.trim();
  const parsed = parseSemVer(output);
  if (!parsed) return { status: "unparseable", output };
  const version = formatSemVer(parsed);
  return {
    status: isTestedPiVersion(version) ? "ok" : "out_of_range",
    version,
    output,
  };
}

/** Build the Pi argv for an OpenRouter-backed interactive agent. */
export function piArgs(model: string, thinking: string): string[] {
  return [
    "--provider", "openrouter",
    "--model", model,
    "--thinking", thinking,
  ];
}

/**
 * Check that OPENROUTER_API_KEY will reach Pi inside a Rex pane.
 * Rex panes inherit the login shell's environment, so probe that.
 * Local-first: the orchestrator runs on the same machine as the server.
 */
export async function openRouterKeyPresent(): Promise<boolean> {
  if (process.env.OPENROUTER_API_KEY) return true;
  const shell = process.env.SHELL ?? "/bin/zsh";
  try {
    await run(shell, ["-l", "-c", "test -n \"$OPENROUTER_API_KEY\""], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/** Check that the pi binary is on PATH. */
export async function piInstalled(): Promise<boolean> {
  try {
    await run("which", ["pi"], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}
