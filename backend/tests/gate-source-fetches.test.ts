// The query both release gates use to tell one aborted source fetch from a dead
// source (issue 1907): the newest succeeded acquisition of a source, whatever
// failed after it. On a migrated database, through the api's own role (rm_app),
// which is the role the gates read as.
import { beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { INDICATORS } from "../../packages/analyst-sdk/src/analyze/indicators.ts";
import { sourceFetchesSql, validateRules, type SourceFetchRow } from "../../scripts/lib/gate/log-inventory.ts";
import { liveYahooPlan } from "../src/analytics/access/data-source.ts";
import { sql } from "../src/db/client.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";

useCleanDatabase(import.meta.file, { migrationBuilt: true });

const AAPL = { provider: "yahoo", cacheIdentity: "AAPL:2010-01-01" };
const BTC_ACTIVE = { provider: "blockchain_com", cacheIdentity: '"n-unique-addresses"' };
const read = (sources: { provider: string; cacheIdentity: string }[]) => sql.unsafe<SourceFetchRow[]>(sourceFetchesSql(sources));

async function acquisition(source: { provider: string; cacheIdentity: string }, outcome: "succeeded" | "failed", hoursAgo: number): Promise<void> {
  const id = crypto.randomUUID();
  await fixtureDb`INSERT INTO source_acquisitions (id, provider, parser_version, cache_identity, knowledge_time)
    VALUES (${id}, ${source.provider}, 'test:1', ${source.cacheIdentity}, now() - make_interval(hours => ${hoursAgo}))`;
  await fixtureDb`INSERT INTO source_acquisition_events (acquisition_id, sequence, event_type, knowledge_time)
    VALUES (${id}, 1, 'started', now() - make_interval(hours => ${hoursAgo})), (${id}, 2, ${outcome}, now() - make_interval(hours => ${hoursAgo}))`;
}

beforeAll(async () => {
  await acquisition(BTC_ACTIVE, "succeeded", 30);
  await acquisition(BTC_ACTIVE, "succeeded", 6);
  await acquisition(BTC_ACTIVE, "failed", 3);
  await acquisition(BTC_ACTIVE, "failed", 0);
  await acquisition(AAPL, "failed", 1);
  await acquisition({ provider: "yahoo", cacheIdentity: "SPY:2010-01-01" }, "succeeded", 1);
  await acquisition({ provider: "other", cacheIdentity: AAPL.cacheIdentity }, "succeeded", 1);
}, 60_000);

test("the newest succeeded acquisition wins, and newer failed ones are ignored", async () => {
  const rows = await read([BTC_ACTIVE]);
  expect(rows.map((r) => [r.provider, r.cache_identity])).toEqual([["blockchain_com", '"n-unique-addresses"']]);
  expect(rows[0]!.age_hours).toBeGreaterThanOrEqual(6);
  expect(rows[0]!.age_hours).toBeLessThan(6.5);
  expect(Math.abs(Date.now() - Date.parse(rows[0]!.last_success) - rows[0]!.age_hours * 3_600_000)).toBeLessThan(60_000);
}, 30_000);

test("a source that only failed has no row, and another source's success is not its own", async () => {
  expect([...(await read([AAPL]))]).toEqual([]);
  expect((await read([AAPL, BTC_ACTIVE])).map((r) => r.provider)).toEqual(["blockchain_com"]);
}, 30_000);

test("the committed rules name the sources the producer records", () => {
  const rules = validateRules(JSON.parse(readFileSync(join(import.meta.dir, "../../scripts/lib/gate/log-classifications.json"), "utf8")));
  const sourceOf = (id: string) => rules.find((r) => r.id === id)?.sourceFetch;
  // fetchAll (packages/analyst-sdk/src/extract/sources.ts) records JSON.stringify(series).
  const btc = INDICATORS.find((i) => i.id === "BTC_ACTIVE")!;
  expect(sourceOf("external-btc-active-fetch-aborted")).toEqual({ provider: btc.source, cacheIdentity: JSON.stringify(btc.series) });
  // fetchResearchInputs (src/analytics/access/data-source.ts) records `<symbol>:<start>`.
  const start = new Date(liveYahooPlan({ regime: false, research: true }).AAPL! * 1000).toISOString().slice(0, 10);
  expect(sourceOf("external-aapl-fetch-aborted")).toEqual({ provider: "yahoo", cacheIdentity: `AAPL:${start}` });
});
