import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { substituteTemplate } from "../issue.ts";

/**
 * Per-profile network allowlist entries.
 *
 * The global sandbox.allowedHosts list keeps its long-standing wildcard
 * semantics (`*.example.com`). Profile entries are stricter: they are
 * interpolated from resolved --param values, normalized to a host or
 * host:port, and must name an exact destination. Wildcards, credentials,
 * paths on bare hosts, and malformed ports/hostnames are rejected before a
 * task record or gateway ever sees them.
 */
export interface AllowedHostEntry {
  host: string;
  port?: number;
}

const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/;

function canonicalAllowedHost(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) throw new Error("empty host");
  if (host.includes("*")) throw new Error("wildcards are not allowed");
  const ip = isIP(host);
  if (ip === 4 || ip === 6) return host;
  if (/^[0-9.]+$/.test(host)) throw new Error("invalid IP address");
  const ascii = domainToASCII(host);
  if (!ascii) throw new Error("invalid hostname");
  if (!HOSTNAME_RE.test(ascii)) throw new Error("invalid hostname");
  return ascii;
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`invalid port "${raw}"`);
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`invalid port "${raw}" (expected 1-65535)`);
  }
  return port;
}

/**
 * Normalize one allowlist entry. Accepts:
 * - hostname (`api.example.com`)
 * - host:port (`api.example.com:8080`)
 * - bracketed IPv6 (`[::1]`, `[::1]:8080`)
 * - full http(s) URL (`https://api.example.com:8443/path` — path/query are
 *   discarded because the gateway allowlist is destination-scoped)
 *
 * Throws on wildcard, credential-bearing URL, malformed hostname or port.
 */
export function normalizeAllowedHostEntry(raw: string): AllowedHostEntry {
  if (typeof raw !== "string") throw new Error("entry must be a string");
  const value = raw.trim();
  if (!value) throw new Error("empty entry");
  if (value.includes("*")) throw new Error("wildcards are not allowed");

  let host: string;
  let port: number | undefined;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith("//")) {
    let url: URL;
    try {
      url = new URL(value.startsWith("//") ? `https:${value}` : value);
    } catch {
      throw new Error("malformed URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`unsupported URL scheme "${url.protocol.replace(/:$/, "")}"`);
    }
    if (url.username || url.password) throw new Error("URL credentials are not allowed");
    if (!url.hostname) throw new Error("URL has no hostname");
    host = canonicalAllowedHost(url.hostname);
    if (url.port) port = parsePort(url.port);
  } else {
    if (/[\s/\\@#?]/.test(value)) throw new Error("malformed host entry");
    if (value.startsWith("[")) {
      const match = value.match(/^\[([^\]]+)\](?::(\d+))?$/);
      if (!match?.[1]) throw new Error("malformed bracketed IPv6 host");
      host = canonicalAllowedHost(match[1]);
      if (match[2] !== undefined) port = parsePort(match[2]);
    } else {
      const colons = [...value].filter((c) => c === ":").length;
      if (colons > 1) {
        // Bare IPv6 literal (no port). A port requires the bracketed form.
        host = canonicalAllowedHost(value);
      } else if (colons === 1) {
        const idx = value.lastIndexOf(":");
        const hostPart = value.slice(0, idx);
        const portPart = value.slice(idx + 1);
        if (!hostPart) throw new Error("empty host before \":\"");
        if (!portPart) throw new Error("empty port after \":\"");
        host = canonicalAllowedHost(hostPart);
        port = parsePort(portPart);
      } else {
        host = canonicalAllowedHost(value);
      }
    }
  }

  return port === undefined ? { host } : { host, port };
}

/** Render a normalized entry back to its stable task-record form. */
export function formatAllowedHostEntry(entry: AllowedHostEntry): string {
  const host = isIP(entry.host) === 6 ? `[${entry.host}]` : entry.host;
  return entry.port === undefined ? host : `${host}:${entry.port}`;
}

/**
 * Interpolate and normalize a profile's sandbox.allowedHosts. Any unknown
 * placeholder fails (same rule as prompts); every entry is validated, so a
 * profile cannot inject a wildcard or malformed host into the gateway list.
 */
export function resolveProfileAllowedHosts(
  profileName: string | undefined,
  declared: readonly string[] | undefined,
  values: Record<string, string>,
): string[] {
  if (declared === undefined) return [];
  if (!Array.isArray(declared)) {
    throw new Error(`profile "${profileName ?? "<unknown>"}" sandbox.allowedHosts must be an array`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < declared.length; i++) {
    const raw = declared[i];
    if (typeof raw !== "string") {
      throw new Error(`profile "${profileName ?? "<unknown>"}" sandbox.allowedHosts[${i}] must be a string`);
    }
    let interpolated: string;
    try {
      interpolated = substituteTemplate(raw, values);
    } catch (err) {
      throw new Error(
        `profile "${profileName ?? "<unknown>"}" sandbox.allowedHosts[${i}]: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    let entry: string;
    try {
      entry = formatAllowedHostEntry(normalizeAllowedHostEntry(interpolated));
    } catch (err) {
      throw new Error(
        `profile "${profileName ?? "<unknown>"}" sandbox.allowedHosts[${i}]: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

/** Union the global allowlist with the profile's normalized entries. */
export function mergeAllowedHosts(
  globalHosts: readonly string[] | undefined,
  profileHosts: readonly string[] | undefined,
): string[] {
  return [...new Set([...(globalHosts ?? []), ...(profileHosts ?? [])])];
}

/** Split persisted task entries into gateway hosts and extra allowed ports. */
export function taskAllowedHostPolicy(entries: readonly string[] | undefined): {
  hosts: string[];
  ports: number[];
} {
  const hosts: string[] = [];
  const ports: number[] = [];
  for (const entry of entries ?? []) {
    try {
      const parsed = normalizeAllowedHostEntry(entry);
      if (!hosts.includes(parsed.host)) hosts.push(parsed.host);
      if (parsed.port !== undefined && !ports.includes(parsed.port)) ports.push(parsed.port);
    } catch {
      // Corrupt/legacy task state must not crash the gateway. The entry is
      // ignored; the normal approval path still applies.
    }
  }
  return { hosts, ports };
}

/**
 * Per-host port grants from profile entries. Keeping these separate from
 * the global allowedPorts set prevents a profile's custom port from
 * widening egress for unrelated allowlisted hosts (e.g. a global
 * `*.example.com` entry).
 */
export function taskAllowedHostPortMap(
  entries: readonly string[] | undefined,
): Record<string, number[]> {
  const map: Record<string, number[]> = {};
  for (const entry of entries ?? []) {
    try {
      const parsed = normalizeAllowedHostEntry(entry);
      if (parsed.port === undefined) continue;
      const ports = map[parsed.host] ?? [];
      if (!ports.includes(parsed.port)) ports.push(parsed.port);
      map[parsed.host] = ports;
    } catch {
      // ignored (see taskAllowedHostPolicy)
    }
  }
  return map;
}
