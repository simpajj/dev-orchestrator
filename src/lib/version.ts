import { readFileSync } from "node:fs";

/** Return the version from the package root's package.json. */
export function packageVersion(): string {
  const pkgUrl = new URL("../../package.json", import.meta.url);
  const pkg = JSON.parse(readFileSync(pkgUrl, "utf8")) as { version?: unknown };
  if (typeof pkg.version !== "string" || pkg.version.length === 0) {
    throw new Error("package.json is missing a string version");
  }
  return pkg.version;
}
