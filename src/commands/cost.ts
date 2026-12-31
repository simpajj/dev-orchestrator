import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { loadProjectStrict, stateRoot, type Task } from "../lib/state.ts";
import { taskUsage, usageForRole } from "../lib/workers/store.ts";
import { addUsage, emptyUsage, formatCost, formatTokens, hasUsageEvidence, type UsageSummary } from "../lib/workers/usage.ts";
import { info } from "../lib/ui.ts";
import { table } from "../lib/table.ts";

/**
 * fader cost: model spend across every project, from captured run evidence.
 * Sorted by cost so the expensive tasks surface first.
 */
export async function cmdCost(): Promise<void> {
  const projectsDir = join(stateRoot(), "projects");
  let entries: string[] = [];
  try {
    entries = readdirSync(projectsDir);
  } catch {
    info("No tasks yet. Create one with: fader new <slug>");
    return;
  }

  const rows: Array<{ project: string; task: Task; usage: UsageSummary; impl: number; review: number }> = [];
  let noEvidence = 0;
  for (const entry of entries) {
    try {
      const { repoRoot, tasks } = loadProjectStrict(join(projectsDir, entry));
      for (const task of tasks) {
        const usage = taskUsage(task);
        // Tasks without usage evidence (interactive-only tasks, never
        // spawned, or runs captured by older pi versions without per-message
        // usage) are excluded from the spend table — never counted as zero.
        if (!usage || !hasUsageEvidence(usage)) {
          if (usage && usage.turns > 0) noEvidence++;
          continue;
        }
        rows.push({
          project: basename(repoRoot) || entry,
          task,
          usage,
          impl: usageForRole(task, "implementation")?.costUsd ?? 0,
          review: usageForRole(task, "review")?.costUsd ?? 0,
        });
      }
    } catch {
      // corrupt/missing project state — doctor reports it; cost skips it
    }
  }

  if (rows.length === 0) {
    info("No captured usage yet. Headless workers (fader spawn, review) record token/cost usage; interactive sessions do not.");
    return;
  }

  rows.sort((a, b) => b.usage.costUsd - a.usage.costUsd);
  const total = rows.reduce((acc, r) => addUsage(acc, r.usage), emptyUsage());
  info(
    table(
      ["PROJECT", "TASK", "COST", "TURNS", "TOKENS", "STATUS"],
      rows.map((r) => [
        r.project,
        r.task.id,
        formatCost(r.usage.costUsd),
        String(r.usage.turns),
        formatTokens(r.usage.totalTokens),
        r.task.status,
      ]),
    ),
  );
  const implTotal = rows.reduce((sum, r) => sum + r.impl, 0);
  const reviewTotal = rows.reduce((sum, r) => sum + r.review, 0);
  info(
    `Total: ${formatCost(total.costUsd)} · ${total.turns} turns · ${formatTokens(total.totalTokens)} tok ` +
      `(implementation ${formatCost(implTotal)} · review ${formatCost(reviewTotal)})`,
  );
  info(
    "Usage comes from captured headless runs (fader spawn, review); interactive fader start sessions are not captured." +
      (noEvidence > 0 ? ` ${noEvidence} task${noEvidence === 1 ? "" : "s"} with older/interactive runs had no usage data and are excluded.` : ""),
  );
}
