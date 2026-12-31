import { analyzeTelemetry, formatRetroSummary, summarizeTelemetry, type RetroSummary } from "../lib/retro.ts";
import { readTelemetryRecords, selectTelemetryRecords } from "../lib/telemetry.ts";
import { fail, info } from "../lib/ui.ts";

export interface RetroOptions {
  /** Most recent N ledger entries (default 20). */
  last?: number;
  /** Filter by repository path recorded on the telemetry record. */
  repo?: string;
  /** Print the aggregate as JSON. */
  json?: boolean;
  /** Ask a read-only Pi worker to cluster patterns and propose improvements. */
  analyze?: boolean;
}

export async function cmdRetro(opts: RetroOptions): Promise<void> {
  const last = opts.last ?? 20;
  if (!Number.isFinite(last) || last < 1) {
    fail("--last expects a positive integer");
  }

  let read: ReturnType<typeof readTelemetryRecords>;
  try {
    read = readTelemetryRecords();
  } catch (err) {
    fail(
      `cannot read telemetry ledger: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (read.malformed > 0) {
    console.error(
      `fader retro: skipped ${read.malformed} malformed telemetry line${read.malformed === 1 ? "" : "s"}`,
    );
  }

  const records = selectTelemetryRecords(read.records, {
    last,
    ...(opts.repo !== undefined ? { repo: opts.repo } : {}),
  });

  if (records.length === 0) {
    const summary = summarizeTelemetry([]);
    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    info(
      read.missing
        ? "No telemetry yet. Clean a task (fader clean <slug>) to archive a run."
        : "No telemetry records match the selected window.",
    );
    return;
  }

  const summary: RetroSummary = summarizeTelemetry(records);

  let analysis: string | undefined;
  if (opts.analyze) {
    const result = await analyzeTelemetry({ records, summary });
    if (result.ok) analysis = result.text;
    else console.error(`fader retro: analysis unavailable — ${result.error ?? "unknown error"}`);
  }

  if (opts.json) {
    const payload = analysis === undefined ? summary : { ...summary, analysis };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  info(formatRetroSummary(summary));
  if (analysis) {
    info("");
    info("Retro analysis (read-only worker; security boundaries are off-limits):");
    info(analysis);
  }
}
