// The regime recheck (issue 1914; house swarm seats spec §8): an analyst checks
// the regime the API serves before it relies on it. It replays the run the
// optimizers answer names (`latest.run`) from its local copy of the archive and
// reports ONE result: `agree`; `differ` with the fields and both values; or
// `not_rechecked` with the reason. A `differ` or a `not_rechecked` is a finding
// and never stops a take. Pure over an opened archive: no file, no HTTP.
import { ArchiveError, type Row } from "../archive/format1.ts";
import type { Archive } from "../archive/reader.ts";
import { canonicalStringify } from "../report/canonical.ts";
import { projectRow, COMPARED_FIELDS } from "./compare.ts";
import { replayRun, UnknownRunError } from "./replay.ts";

/** The recheck record: what `profile.recheck` and `usage.recheck` carry. */
export type RegimeRecheck =
  | { result: "agree" }
  | { result: "differ"; fields: { field: string; published: string; replayed: string }[] }
  | { result: "not_rechecked"; reason: string };

/** The run the optimizers answer names: a ledger run key, or the ledger id `latest.run.runId` serves. */
export interface ServedRun {
  runKey?: string | null;
  runId?: string | number | null;
}

const VALUE_MAX = 120;
const FIELDS_MAX = 20;
const clip = (s: string) => (s.length > VALUE_MAX ? `${s.slice(0, VALUE_MAX - 1)}…` : s);

/**
 * Replay the served run from the copy and report the one result. `open` opens
 * the copy (it may throw `ArchiveError`: a corrupt or incomplete copy).
 * `regimeDay` is the session's regime day: a run whose as-of day is another day
 * is not what the take files on, so it is `not_rechecked`.
 */
export function recheckRegime(open: () => Archive, served: ServedRun | null | undefined, regimeDay: string): RegimeRecheck {
  const notRechecked = (reason: string): RegimeRecheck => ({ result: "not_rechecked", reason });
  const key = served?.runKey ?? null;
  const id = served?.runId ?? null;
  if ((key === null || key === "") && (id === null || String(id) === "")) return notRechecked("the optimizers answer names no run (latest.run is empty)");
  let copy: Archive;
  try {
    copy = open();
  } catch (e) {
    return notRechecked(`the local copy cannot be read: ${(e as Error).message}`);
  }
  try {
    let runKey = key !== null && key !== "" ? key : null;
    if (runKey === null) {
      const rows = copy.table("analytics_ledger_runs").filter((r: Row) => r.id === String(id));
      if (rows.length === 0) return notRechecked(`run ${id} is not in the local copy's run ledger (the copy is older than the run, or incomplete)`);
      runKey = rows[0]!.run_key ?? null;
      if (runKey === null) return notRechecked(`run ${id} has no run key in the local copy`);
    }
    const result = replayRun(copy, runKey);
    if (result.problems.length > 0 || result.diff === null) {
      return notRechecked(clip(result.problems.join("; ") || `run ${runKey} cannot be replayed`).slice(0, 400));
    }
    if (result.run.asof !== regimeDay) return notRechecked(`the run's as-of day ${result.run.asof} is not the session's regime day ${regimeDay}`);
    if (result.diff.match) return { result: "agree" };
    const published = result.published.asof === null ? null : projectRow(result.published.asof);
    const computed = result.computed.asof === null ? null : projectRow(result.computed.asof);
    const fields = result.diff.differing.slice(0, FIELDS_MAX).map((field) => ({
      field,
      published: published === null ? "absent" : clip(canonicalStringify(published[field] ?? null)),
      replayed: computed === null ? "absent" : clip(canonicalStringify(computed[field] ?? null)),
    }));
    return { result: "differ", fields };
  } catch (e) {
    if (e instanceof UnknownRunError) return notRechecked(`run ${e.runKey} is not in the local copy's run ledger`);
    if (e instanceof ArchiveError) return notRechecked(`the local copy is incomplete or corrupt: ${e.message}`.slice(0, 400));
    throw e;
  }
}

/** Every field a recheck can name. */
export const RECHECK_FIELDS: readonly string[] = COMPARED_FIELDS;
