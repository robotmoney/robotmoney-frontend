// Issue 1914: the regime recheck. `bun run replay --recheck` replays the run the
// served /optimizers answer names from the local copy and prints ONE record:
// agree, differ (each field with both values) or not_rechecked (with a reason).
// It always exits 0 and never stops a take. The archive is the SDK's committed
// model-runs copy (real recorded runs); the tampered copy is the SDK's own
// tamper control, a rewritten table with its backup record updated.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveCopy, tamperArtifact } from "../../../packages/analyst-sdk/tests/support/archive-tamper.ts";
import { openBackupsDir } from "../../../packages/analyst-sdk/node/backups-dir.ts";
import { REGIME_ARTIFACT_KIND } from "../../../packages/analyst-sdk/src/analyze/regime-versions.ts";

const PKG = join(import.meta.dir, "..", "..", "..", "packages", "analyst-sdk");
const MODEL_RUNS = join(PKG, "tests", "fixtures", "archive", "model-runs");
type Fact = { runKey: string; asof: string; label: string };
const FACTS = JSON.parse(readFileSync(join(MODEL_RUNS, "facts.json"), "utf8")) as { v4: Fact; v5: Fact[] };
const V5 = FACTS.v5[2]!;
const TMP = mkdtempSync(join(tmpdir(), "regime-recheck-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

async function recheck(args: string[]): Promise<{ code: number; stdout: string; stderr: string; record: Record<string, any> | null }> {
  const p = Bun.spawn(["bun", "run", "replay", "--recheck", ...args], { cwd: PKG, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  let record: Record<string, any> | null = null;
  try {
    record = JSON.parse(stdout.trim().split("\n").at(-1)!);
  } catch {}
  return { code, stdout, stderr, record };
}

function ledgerId(dir: string, runKey: string): string {
  return String(openBackupsDir(dir).table("analytics_ledger_runs").find((r) => r.run_key === runKey)!.id);
}

describe("the regime recheck (issue 1914)", () => {
  test("agree: the committed run replays to its published row, by run key and by ledger id", async () => {
    const byKey = await recheck(["--archive", MODEL_RUNS, "--regime-day", V5.asof, "--run", V5.runKey]);
    expect(byKey.code).toBe(0);
    expect(byKey.record).toEqual({ result: "agree" });
    const byId = await recheck(["--archive", MODEL_RUNS, "--regime-day", V5.asof, "--run-id", ledgerId(MODEL_RUNS, V5.runKey)]);
    expect(byId.code).toBe(0);
    expect(byId.record).toEqual({ result: "agree" });
  }, 300_000);

  test("differ: a tampered published row names the field with both values, and the exit is still 0", async () => {
    const dir = join(TMP, "tampered");
    const copy = tamperArtifact(new ArchiveCopy(MODEL_RUNS), (() => {
      const c = openBackupsDir(MODEL_RUNS);
      const run = c.table("analytics_ledger_runs").find((r) => r.run_key === V5.runKey)!;
      return c.table("analytics_output_snapshots").find((o) => o.run_id === run.id && o.artifact_kind === REGIME_ARTIFACT_KIND.beside)!.id!;
    })(), (rows) => {
      rows.find((r) => r.date === V5.asof)!.onchainIndex += 0.01;
    });
    copy.writeTo(dir);
    const out = await recheck(["--archive", dir, "--regime-day", V5.asof, "--run", V5.runKey]);
    expect(out.code).toBe(0);
    expect(out.record!.result).toBe("differ");
    expect(out.record!.fields.map((f: any) => f.field)).toContain("onchainIndex");
    for (const f of out.record!.fields) expect(Object.keys(f).sort()).toEqual(["field", "published", "replayed"]);
  }, 300_000);

  test("not_rechecked, each with its reason and exit 0: no run, an unknown run, a day mismatch, an unreadable copy", async () => {
    const none = await recheck(["--archive", MODEL_RUNS, "--regime-day", V5.asof]);
    expect(none.code).toBe(0);
    expect(none.record).toMatchObject({ result: "not_rechecked" });
    const unknown = await recheck(["--archive", MODEL_RUNS, "--regime-day", V5.asof, "--run-id", "999999"]);
    expect(unknown.record).toMatchObject({ result: "not_rechecked" });
    expect(unknown.record!.reason).toContain("not in the local copy's run ledger");
    const wrongDay = await recheck(["--archive", MODEL_RUNS, "--regime-day", "2020-01-01", "--run", V5.runKey]);
    expect(wrongDay.code).toBe(0);
    expect(wrongDay.record!.result).toBe("not_rechecked");
    const unreadable = await recheck(["--archive", join(TMP, "no-such-copy"), "--regime-day", V5.asof, "--run", V5.runKey]);
    expect(unreadable.code).toBe(0);
    expect(unreadable.record!.result).toBe("not_rechecked");
    expect(unreadable.record!.reason).toContain("local copy");
  }, 300_000);

  test("a usage error (no --regime-day) exits 2", async () => {
    const out = await recheck(["--archive", MODEL_RUNS]);
    expect(out.code).toBe(2);
  });
});
