import { verifyMergeAudit } from "../lib/audit.ts";
import { info, fail } from "../lib/ui.ts";

export interface AuditOptions {
  verify?: boolean;
}

export async function cmdAudit(opts: AuditOptions): Promise<void> {
  const result = verifyMergeAudit();
  if (opts.verify && !result.valid) {
    fail(`${result.message} (count=${result.count})`);
  }
  info(result.message);
  if (result.count > 0) {
    info(`  entries: ${result.count}`);
  }
}
