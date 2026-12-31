import type { ChallengeMode, ChallengeVerdict } from "../state.ts";
import type { AttackReport, AttackVerifyResult } from "./attack.ts";
import type { MutantResult } from "./mutate.ts";
import { redactJsonValue } from "../redact.ts";
import { summarizeMutants } from "./mutate.ts";

export interface ChallengeArtifacts {
  taskId: string;
  mode: ChallengeMode;
  focus?: string;
  verdict: ChallengeVerdict;
  startedAt: string;
  finishedAt: string;
  /** HEAD the challenge ran against (primary repo). */
  head?: string;
  repos: Array<{ name: string; repoRoot: string; worktree: string; base: string }>;
  mutants: MutantResult[];
  mutationError?: string;
  attack?: AttackReport;
  verifiedBreaks: AttackVerifyResult[];
  attackError?: string;
  detectedCommand?: string;
  reportPath: string;
  mutantsPath: string;
  survivingMutantsPath: string;
  attackReportPath?: string;
  reproductionPatchPath?: string;
  reproductionPatch?: string;
}

/**
 * Strip terminal control sequences from model/source-derived evidence. The
 * artifacts are not rendered by fader today, but users cat them and future
 * previews must not inherit an ANSI escape injection primitive.
 */
export function stripTerminalControls(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000d\u000e-\u001f\u007f-\u009f]/g, " ");
}

export function survivingMutants(mutants: readonly MutantResult[]): MutantResult[] {
  return mutants.filter((m) => m.status === "survived");
}

export function survivingMutantsJson(mutants: readonly MutantResult[]): string {
  const records = survivingMutants(mutants).map((m) => ({
    id: m.id,
    ...(m.repo ? { repo: m.repo } : {}),
    file: m.file,
    line: m.line,
    description: m.description,
    original: m.original,
    mutant: m.replacement,
    snippet: `- ${m.original}\n+ ${m.replacement}`,
    status: m.status,
    reason: m.reason,
  }));
  return `${JSON.stringify(redactJsonValue(records), null, 2)}\n`;
}

/** Render the human-readable challenge report (artifact + fader status target). */
export function renderChallengeReport(artifacts: ChallengeArtifacts): string {
  const summary = summarizeMutants(artifacts.mutants);
  const surviving = survivingMutants(artifacts.mutants);
  const matrix = artifacts.attack?.matrix ?? [];
  const verifiedBreaks = artifacts.verifiedBreaks.filter((b) => b.verified);
  const downgraded = artifacts.verifiedBreaks.filter((b) => !b.verified);
  const unverified = artifacts.attack?.unverifiedConcerns ?? [];
  const lines: string[] = [];
  lines.push(`# Adversarial challenge: ${artifacts.taskId}`);
  lines.push("");
  lines.push(`**Verdict:** ${artifacts.verdict}`);
  lines.push("");
  lines.push(`- Mode: ${artifacts.mode}`);
  if (artifacts.focus) lines.push(`- Focus: ${artifacts.focus}`);
  if (artifacts.head) lines.push(`- HEAD: ${artifacts.head}`);
  lines.push(`- Started: ${artifacts.startedAt}`);
  lines.push(`- Finished: ${artifacts.finishedAt}`);
  lines.push(`- Repos: ${artifacts.repos.map((r) => r.name).join(", ")}`);
  lines.push(
    `- Mutation testing: ${summary.killed} killed, ${summary.survived} survived, ` +
      `${summary.timeout} timeout, ${summary.error} error of ${summary.total}`,
  );
  lines.push(
    `- Attacks: ${verifiedBreaks.length} verified break(s), ` +
      `${unverified.length + downgraded.length} unverified concern(s), ${matrix.length} matrix probe(s)`,
  );
  if (artifacts.detectedCommand) lines.push(`- Verification command: ${artifacts.detectedCommand}`);
  lines.push("");

  if (artifacts.mutationError) {
    lines.push("## Mutation testing error");
    lines.push("");
    lines.push(artifacts.mutationError);
    lines.push("");
  }

  lines.push("## Verified breaks");
  lines.push("");
  if (verifiedBreaks.length === 0) {
    lines.push("None — no generated attack or matrix test failed against the implementation.");
  } else {
    for (const b of verifiedBreaks) {
      lines.push(`### ${b.title}`);
      lines.push("");
      if (b.risk) lines.push(`- Risk: ${b.risk}`);
      if (b.file) lines.push(`- Location: ${b.file}`);
      if (b.testFile) lines.push(`- Test: ${b.testFile}`);
      if (b.command) lines.push(`- Command: \`${b.command}\``);
      if (b.why) lines.push(`- Why: ${b.why}`);
      lines.push(`- Verification: ${b.reason}`);
      lines.push("");
    }
  }

  lines.push("## Matrix / property counterexamples");
  lines.push("");
  if (matrix.length === 0) {
    lines.push("None reported.");
  } else {
    for (const probe of matrix) {
      lines.push(`### ${probe.title}`);
      lines.push("");
      if (probe.dimensions && probe.dimensions.length > 0) {
        lines.push(`- Dimensions: ${probe.dimensions.join(" × ")}`);
      }
      if (probe.cases !== undefined) lines.push(`- Cases swept: ${probe.cases}`);
      if (probe.counterexample) lines.push(`- Counterexample: ${probe.counterexample}`);
      if (probe.testFile) lines.push(`- Test: ${probe.testFile}`);
      if (probe.command) lines.push(`- Command: \`${probe.command}\``);
      lines.push("");
    }
  }

  lines.push("## Surviving mutants (weak or missing tests)");
  lines.push("");
  if (surviving.length === 0) {
    lines.push("None — every mutant was killed or could not be evaluated.");
  } else {
    for (const m of surviving) {
      lines.push(`### ${m.repo ? `${m.repo}:` : ""}${m.file}:${m.line}`);
      lines.push("");
      lines.push(`- Mutation: ${m.description}`);
      lines.push(`- Reason: ${m.reason ?? "tests still passed"}`);
      lines.push("");
      lines.push("```diff");
      lines.push(`- ${m.original}`);
      lines.push(`+ ${m.replacement}`);
      lines.push("```");
      lines.push("");
    }
  }

  lines.push("## Unverified concerns");
  lines.push("");
  if (unverified.length === 0 && downgraded.length === 0) {
    lines.push("None reported.");
  } else {
    for (const c of unverified) {
      lines.push(`- **${c.title}**${c.file ? ` — ${c.file}` : ""}`);
      if (c.why) lines.push(`  - Why: ${c.why}`);
      if (c.suggestedTest) lines.push(`  - Suggested test: ${c.suggestedTest}`);
    }
    for (const b of downgraded) {
      lines.push(`- **${b.title}**${b.file ? ` — ${b.file}` : ""}`);
      lines.push(`  - Why: ${b.why ?? "reported as a break"}`);
      lines.push(`  - Verification: ${b.reason}`);
    }
  }
  lines.push("");

  if (artifacts.attackError) {
    lines.push("## Attack phase error");
    lines.push("");
    lines.push(artifacts.attackError);
    lines.push("");
  }

  lines.push("## Artifacts");
  lines.push("");
  lines.push(`- Report: ${artifacts.reportPath}`);
  lines.push(`- Mutants: ${artifacts.mutantsPath}`);
  lines.push(`- Surviving mutants: ${artifacts.survivingMutantsPath}`);
  if (artifacts.attackReportPath) lines.push(`- Attack report: ${artifacts.attackReportPath}`);
  if (artifacts.reproductionPatchPath) lines.push(`- Reproduction patch: ${artifacts.reproductionPatchPath}`);
  lines.push("");
  return stripTerminalControls(lines.join("\n"));
}
