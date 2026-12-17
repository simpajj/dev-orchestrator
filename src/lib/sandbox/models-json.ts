/**
 * Seed a worker's `models.json` from the host's model *configuration*.
 *
 * The worker agent dir gets `auth.json` and `models-store.json` (the cached
 * pi.dev catalog), but pi also reads `models.json` from the agent dir, and
 * that file holds the user's per-model compat/routing and overrides. Without
 * it, request-shaping config such as `openRouterRouting.ignore` (sent as
 * OpenRouter's `provider` field) silently does not apply inside the sandbox.
 *
 * Only request-shaping metadata is propagated: provider `compat` (e.g.
 * openRouterRouting, thinkingFormat) and `modelOverrides`. Anything that
 * changes where a worker connects or what it authenticates with —
 * `baseUrl`, `api`, `apiKey`, `headers`, `oauth`, `authHeader`, and `models`
 * definitions (which may carry their own baseUrl) — is dropped: the sandbox
 * pins egress to allowed hosts through the task gateway and workers hold no
 * credentials beyond the seeded OpenRouter key.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SAFE_PROVIDER_FIELDS = ["compat", "modelOverrides"] as const;
/** Per-model fields that resolve like apiKey and must not reach a worker. */
const UNSAFE_OVERRIDE_FIELDS = ["headers"] as const;
const DEFAULT_SCHEMA = "https://pi.dev/schemas/models.schema.json";

/** Strip auth-bearing fields from a modelOverrides map. */
function safeOverrides(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const overrides: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const entry = { ...(value as Record<string, unknown>) };
    for (const field of UNSAFE_OVERRIDE_FIELDS) delete entry[field];
    if (Object.keys(entry).length > 0) overrides[id] = entry;
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

/** Reduce a host models.json to the fields a sandboxed worker may share. */
export function workerModelsConfig(hostConfig: unknown): Record<string, unknown> | undefined {
  if (!hostConfig || typeof hostConfig !== "object") return undefined;
  const root = hostConfig as { $schema?: unknown; providers?: unknown };
  if (!root.providers || typeof root.providers !== "object") return undefined;
  const providers: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(root.providers as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const entry: Record<string, unknown> = {};
    for (const field of SAFE_PROVIDER_FIELDS) {
      const raw0 = (raw as Record<string, unknown>)[field];
      const value = field === "modelOverrides" ? safeOverrides(raw0) : raw0;
      if (value && typeof value === "object" && Object.keys(value).length > 0) entry[field] = value;
    }
    if (Object.keys(entry).length > 0) providers[id] = entry;
  }
  if (Object.keys(providers).length === 0) return undefined;
  const schema = typeof root.$schema === "string" && root.$schema ? root.$schema : DEFAULT_SCHEMA;
  return { $schema: schema, providers };
}

/**
 * Write the sanitized config into the worker agent dir. Sources are tried in
 * order (a parent worker's already-sanitized copy first, then the host) and
 * the first one with something to share wins. Best effort: an unreadable or
 * invalid host file leaves the worker on the bundled catalog, exactly like
 * the model-catalog seeding.
 */
export function seedModelsConfig(agentDir: string, sources: string[]): void {
  const target = join(agentDir, "models.json");
  for (const source of sources) {
    let parsed: unknown;
    try {
      if (!existsSync(source)) continue;
      parsed = JSON.parse(readFileSync(source, "utf8"));
    } catch {
      continue;
    }
    const config = workerModelsConfig(parsed);
    if (!config) continue;
    const content = `${JSON.stringify(config, null, 2)}\n`;
    try {
      if (existsSync(target) && readFileSync(target, "utf8") === content) return;
      writeFileSync(target, content, { mode: 0o600 });
    } catch {
      // Best effort — pi falls back to the bundled catalog.
    }
    return;
  }
}
