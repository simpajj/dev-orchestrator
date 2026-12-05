/**
 * Configuration for the read-only research sub-agent exposed to headless
 * workers as `subagent_research` (see docs/execution.md).
 *
 * Kept dependency-free so the worker extension can resolve its env-provided
 * copy without pulling in the CLI's config loader (and its monitor imports).
 */

export interface SubagentConfig {
  /**
   * Fast/cheap model for research sub-workers. Absent/null means "use the
   * parent task's model" (resolved at spawn time).
   */
  model?: string | null;
  /** Hard wall-clock deadline for one sub-worker (seconds). Default 120. */
  maxDurationSeconds?: number;
  /** Maximum sub-worker calls attributable to one parent run. Default 5. */
  maxCallsPerRun?: number;
}

export interface ResolvedSubagentConfig {
  model: string | null;
  maxDurationSeconds: number;
  maxCallsPerRun: number;
}

export const DEFAULT_SUBAGENT_CONFIG: ResolvedSubagentConfig = {
  model: null,
  maxDurationSeconds: 120,
  maxCallsPerRun: 5,
};

/** Resolve the `execution.subagent` block (defaults + valid overrides). */
export function resolveSubagentConfig(config: SubagentConfig | undefined): ResolvedSubagentConfig {
  const model =
    typeof config?.model === "string" && config.model.trim().length > 0
      ? config.model.trim()
      : DEFAULT_SUBAGENT_CONFIG.model;
  const duration = config?.maxDurationSeconds;
  const calls = config?.maxCallsPerRun;
  return {
    model,
    maxDurationSeconds:
      typeof duration === "number" && Number.isFinite(duration) && duration > 0
        ? duration
        : DEFAULT_SUBAGENT_CONFIG.maxDurationSeconds,
    maxCallsPerRun:
      typeof calls === "number" && Number.isInteger(calls) && calls >= 0
        ? calls
        : DEFAULT_SUBAGENT_CONFIG.maxCallsPerRun,
  };
}
