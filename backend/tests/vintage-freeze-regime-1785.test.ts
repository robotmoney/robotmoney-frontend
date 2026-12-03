// The v5 regime freeze stays well under 5 s at production shape (issue 1785).
//
// Stage run 20261201T041801Z (Q34a-analytics-load) logged one
// POST /api/analytics/vintages at 6.5 s: heads 0.78 s, manifest 3.45 s,
// members 1.86 s. The v5 regime sends 323,087 regimeVersionIds, and the freeze
// read all of them again by id (1.4 s on stage's copy of production), walked
// them through a Map and a Set of joined strings (0.7 s), sorted 468k members
// on padded string keys, sorted the member runs as BigInts, and inserted 21k
// runs in three 10k-row VALUES statements. Now:
//   * the api keeps the committed read it served, and the freeze takes the
//     regime members from it when the cutoffs match and every id is in it;
//   * the head read runs while the regime members are found and the regime-only
//     series are hashed;
//   * the manifest sorts series by series, the runs sort as numbers, and the
//     runs go in one unnest statement.
// Measured on stage's copy of production (the same 323,087 ids): the old freeze
// 5.9 to 6.7 s, the new one 3.2 s from the kept read and 4.5 s without it.
//
// This file proves each new piece equals what it replaces, then freezes at
// production shape (323k regime members over the main line's keys, 145k other
// heads) with and without the kept read: one digest, one member set, under
// 2.5 s from the kept read (best of three after a warm-up), and the slow
// line's phases parse.
import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { withRequestTiming } from "../src/api/request-timing.ts";
import {
  assembleVintageManifest,
  buildVintageManifest,
  sha256Hex,
  sortedMembers,
  vintageSeriesFingerprints,
  type FrozenSourceValue,
} from "../src/analytics/run-ledger.ts";
import {
  REGIME_STORAGE_KEYS,
  _forgetCommittedReadForTests,
  beginRun,
  everyRegimeMemberValid,
  freezeVintage,
  loadCommittedInputs,
  loadFrozenVintage,
  memberRanges,
  regimeMembersFromCommittedRead,
  rememberCommittedRead,
} from "../src/analytics/store/run-ledger-store.ts";
import { parseApiLog } from "../../scripts/release/analytics-load-check.ts";
import { useCleanDatabase } from "./support/clean-db.ts";
import { fixtureDb } from "./support/fixture-db.ts";
import { vacuumAnalyzeAsOwner } from "./support/vacuum-as-owner.ts";

useCleanDatabase(import.meta.file);

// The manifest as it stood before issue 1785: one sort of every member on its full key.
function manifestBefore1785(members: readonly FrozenSourceValue[], methodologyVersionId: string, buildIdentity: string) {
  const bySeries = new Map<string, FrozenSourceValue[]>();
  for (const m of sortedMembers(members)) {
    const list = bySeries.get(m.sourceKey);
    if (list) list.push(m);
    else bySeries.set(m.sourceKey, [m]);
  }
  const fingerprints = new Map<string, string>();
  for (const sourceKey of [...bySeries.keys()].sort()) {
    const points = bySeries.get(sourceKey)!.map((p) => ({ coordinate: p.marketDate ?? p.marketInstant, value: p.value, versionId: p.versionId }));
    fingerprints.set(sourceKey, sha256Hex(JSON.stringify({ buildIdentity, methodologyVersionId, points, sourceKey })));
  }
  return assembleVintageManifest(fingerprints, members.length, methodologyVersionId, buildIdentity, "2026-12-01T05:38:09.846000Z", "2026-12-01");
}

// The member runs as they stood before issue 1785: a BigInt sort.
function rangesBefore1785(members: readonly FrozenSourceValue[]) {
  const sorted = members.map((m) => ({ id: BigInt(m.versionId), sourceKey: m.sourceKey })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const runs: { first: bigint; last: bigint; sourceKey: string }[] = [];
  for (const m of sorted) {
    const open = runs[runs.length - 1];
    if (open && open.sourceKey === m.sourceKey && m.id === open.last + 1n) open.last = m.id;
    else runs.push({ first: m.id, last: m.id, sourceKey: m.sourceKey });
  }
  return runs.map((r) => ({ firstVersionId: r.first.toString(), lastVersionId: r.last === r.first ? null : r.last.toString(), sourceKey: r.sourceKey }));
}

/** A seeded member set with every awkward shape: keys that prefix each other or hold '|', instants, ids of every length, tiny and huge values. */
function members(seed: number, n: number): FrozenSourceValue[] {
  // mulberry32: integer math only, so the sequence never collapses into a short cycle.
  let x = seed >>> 0;
  const rnd = () => {
    x = (x + 0x6d2b79f5) >>> 0;
    let t = Math.imul(x ^ (x >>> 15), 1 | x);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const keys = ["a", "ab", "a|b", "b", "z:y", "raw_indicator_history:VIX"];
  const out: FrozenSourceValue[] = [];
  const ids = new Set<string>();
  while (out.length < n) {
    const id = String(Math.floor(rnd() * 10 ** (1 + Math.floor(rnd() * 9))));
    if (ids.has(id)) continue;
    ids.add(id);
    const instant = rnd() < 0.1;
    const day = 1 + Math.floor(rnd() * 28);
    out.push({
      versionId: id,
      sourceKey: keys[Math.floor(rnd() * keys.length)]!,
      marketDate: instant ? null : `20${10 + Math.floor(rnd() * 16)}-0${1 + Math.floor(rnd() * 9)}-${String(day).padStart(2, "0")}`,
      marketInstant: instant ? `2020-01-${String(day).padStart(2, "0")}T00:00:0${Math.floor(rnd() * 10)}Z` : null,
      value: rnd() < 0.05 ? 1e-7 : rnd() < 0.05 ? 1e21 : rnd() * 1e6,
    });
  }
  return out;
}

describe("each piece equals what it replaces", () => {
  test("buildVintageManifest gives the pre-1785 bytes and digest, whatever the input order", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const set = members(seed, 3_000);
      const before = manifestBefore1785(set, "5", "build-1785");
      const after = buildVintageManifest([...set].reverse(), "5", "build-1785", "2026-12-01T05:38:09.846000Z", "2026-12-01");
      expect(after.manifestBytes).toBe(before.manifestBytes);
      expect(after.manifest.manifestDigest).toBe(before.manifest.manifestDigest);
    }
  });

  test("fingerprints of two sets with no key in common merge into the fingerprints of their union", () => {
    const set = members(7, 4_000);
    const left = set.filter((m) => m.sourceKey < "b");
    const right = set.filter((m) => m.sourceKey >= "b");
    const merged = new Map([...vintageSeriesFingerprints(left, "5", "b"), ...vintageSeriesFingerprints(right, "5", "b")]);
    expect(Object.fromEntries([...merged].sort())).toEqual(Object.fromEntries([...vintageSeriesFingerprints(set, "5", "b")].sort()));
  });

  test("memberRanges gives the pre-1785 runs, and ids past 2^53 still come out exact", () => {
    for (let seed = 1; seed <= 10; seed++) {
      const set = members(seed, 3_000);
      expect(memberRanges(set)).toEqual(rangesBefore1785(set));
      const dense = set.map((m, i) => ({ ...m, versionId: String(5_000 + i), sourceKey: i % 700 < 350 ? "p" : "q" }));
      expect(memberRanges(dense)).toEqual(rangesBefore1785(dense));
    }
    const huge = ["9007199254740993", "9007199254740994", "9007199254740996"].map((versionId) => ({ versionId, sourceKey: "k", marketDate: "2020-01-01", marketInstant: null, value: 1 }));
    expect(memberRanges(huge)).toEqual(rangesBefore1785(huge));
    expect(memberRanges(huge)[0]).toEqual({ firstVersionId: "9007199254740993", lastVersionId: "9007199254740994", sourceKey: "k" });
  });

  test("everyRegimeMemberValid passes a valid read and fails each fault the per-id walk names", () => {
    const keys = new Set(["k1", "k2"]);
    const ok = [
      { source_key: "k1", market_date: "2026-11-30", known: true },
      { source_key: "k1", market_date: "2026-12-01", known: true },
      { source_key: "k2", market_date: "2026-12-01", known: true },
    ];
    expect(everyRegimeMemberValid(ok, keys, "2026-12-01")).toBe(true);
    const faults = [
      { source_key: "k3", market_date: "2026-11-30", known: true }, // not a regime key
      { source_key: "k2", market_date: null, known: true }, // no market date
      { source_key: "k2", market_date: "2026-12-02", known: true }, // after the market cutoff
      { source_key: "k2", market_date: "2026-11-29", known: false }, // after the knowledge cutoff
      { source_key: "k1", market_date: "2026-12-01", known: true }, // a second row on one coordinate
    ];
    for (const fault of faults) expect(everyRegimeMemberValid([...ok, fault], keys, "2026-12-01")).toBe(false);
  });

  test("regimeMembersFromCommittedRead answers only for the kept read's cutoff, its own ids, once each, on regime keys up to the market cutoff", () => {
    const read = {
      knowledgeTimeCutoff: "2026-12-01T05:38:09.846123Z",
      values: [
        { versionId: "11", sourceKey: "k1", marketDate: "2026-11-30", value: 1.5 },
        { versionId: "12", sourceKey: "k1", marketDate: "2026-12-01", value: 2.5 },
        { versionId: "13", sourceKey: "k2", marketDate: "2026-12-01", value: 3.5 },
        { versionId: "14", sourceKey: "other", marketDate: "2026-12-01", value: 4.5 },
      ],
    };
    rememberCommittedRead(read);
    const cut = read.knowledgeTimeCutoff;
    expect(regimeMembersFromCommittedRead(["13", "11"], cut, "2026-12-01", ["k1", "k2"])).toEqual([
      { versionId: "13", sourceKey: "k2", marketDate: "2026-12-01", marketInstant: null, value: 3.5 },
      { versionId: "11", sourceKey: "k1", marketDate: "2026-11-30", marketInstant: null, value: 1.5 },
    ]);
    expect(regimeMembersFromCommittedRead(["11"], "2026-12-01T05:38:09.846124Z", "2026-12-01", ["k1"])).toBeNull(); // another cutoff
    expect(regimeMembersFromCommittedRead(["11", "99"], cut, "2026-12-01", ["k1"])).toBeNull(); // an id the read did not return
    expect(regimeMembersFromCommittedRead(["11", "11"], cut, "2026-12-01", ["k1"])).toBeNull(); // a repeated id
    expect(regimeMembersFromCommittedRead(["14"], cut, "2026-12-01", ["k1", "k2"])).toBeNull(); // not a regime key
    expect(regimeMembersFromCommittedRead(["12"], cut, "2026-11-30", ["k1"])).toBeNull(); // after the market cutoff
    _forgetCommittedReadForTests();
    expect(regimeMembersFromCommittedRead(["11"], cut, "2026-12-01", ["k1"])).toBeNull(); // nothing kept
  });
});

// Production shape: the v5 tick froze 467,733 members, 323,087 of them regime
// members, as about 21k runs. Here: the main line's regime keys share 323k
// heads, written a month of dates at a time across keys, the way acquisitions
// land, so a key's points have consecutive ids; 20 other keys hold 145k heads.
const REGIME_KEYS = [...REGIME_STORAGE_KEYS];
const REGIME_DATES = Math.ceil(323_000 / REGIME_KEYS.length);
const OTHER_KEYS = 20;
const OTHER_DATES = 7_250;
const MARKET_CUTOFF = "2026-11-30";
const METHODOLOGY = { toolId: "freeze-1785", versionLabel: "fixture-1785", config: { issue: 1785 } };

beforeAll(async () => {
  await fixtureDb.unsafe(`
    INSERT INTO source_acquisitions (id, provider, parser_version, cache_identity, knowledge_time)
    VALUES (md5('acq-1785')::uuid, 'fixture', 'test:1', 'freeze-1785', '2026-09-21'::timestamptz)`);
  await fixtureDb.unsafe(
    `INSERT INTO source_value_versions (acquisition_id, source_key, market_date, value, revision_kind, knowledge_time)
     SELECT md5('acq-1785')::uuid, k.key, '${MARKET_CUTOFF}'::date - d, k.n * 1000 + d * 0.25, 'initial',
            '2026-09-21'::timestamptz + make_interval(secs => d + k.n)
       FROM generate_series(0, ${REGIME_DATES - 1}) d, unnest($1::text[]) WITH ORDINALITY AS k(key, n)
      ORDER BY d / 30, k.n, d`,
    [REGIME_KEYS] as never[],
  );
  await fixtureDb.unsafe(`
    INSERT INTO source_value_versions (acquisition_id, source_key, market_date, value, revision_kind, knowledge_time)
    SELECT md5('acq-1785')::uuid, 'other:k' || lpad(k::text, 3, '0'), '${MARKET_CUTOFF}'::date - d, k * 7 + d * 0.5, 'initial',
           '2026-09-21'::timestamptz + make_interval(secs => d + k)
      FROM generate_series(0, ${OTHER_DATES - 1}) d, generate_series(1, ${OTHER_KEYS}) k
     ORDER BY d / 30, k, d`);
  await vacuumAnalyzeAsOwner("source_value_versions");
}, 600_000);

describe("the regime freeze at production shape (issue 1785)", () => {
  test("from the kept read and from the database: one digest, one member set; under 2.5 s from the kept read; the slow line's phases parse", async () => {
    const read = await loadCommittedInputs(REGIME_KEYS, MARKET_CUTOFF);
    const ids = read.values.map((v) => v.versionId);
    expect(ids.length).toBeGreaterThanOrEqual(323_000);
    const buildIdentity = "build-1785";
    const freezeOnce = async (toolId: string) => {
      const run = await beginRun({ runKey: randomUUID(), asof: MARKET_CUTOFF, toolId, sourceLabel: "fixture", methodology: METHODOLOGY, buildIdentity });
      return freezeVintage({
        runId: run.runId, toolId, knowledgeTimeCutoff: read.knowledgeTimeCutoff, marketTimeCutoff: MARKET_CUTOFF,
        methodologyVersionId: run.methodologyVersionId, buildIdentity, regimeVersionIds: ids,
      });
    };

    // From the database (nothing kept): the reference.
    _forgetCommittedReadForTests();
    const cold = await freezeOnce("freeze-1785-cold");
    expect(cold.memberCount).toBeGreaterThanOrEqual(323_000 + OTHER_KEYS * OTHER_DATES);

    // From the kept read, inside the request timing the api wraps the route in.
    rememberCommittedRead(read);
    const lines: string[] = [];
    let kept: Awaited<ReturnType<typeof freezeOnce>> | undefined;
    await withRequestTiming(new Request("http://api/api/analytics/vintages", { method: "POST" }), "/api/analytics/vintages", async () => {
      kept = await freezeOnce("freeze-1785-kept");
      return new Response("{}");
    }, { slowMs: 0, log: { warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m) } });
    const [logged] = parseApiLog(lines.join("\n")).requests;
    expect(Object.keys(logged!.phases)).toEqual(["heads", "manifest", "members"]);

    // The methodology is shared, so the two vintages differ only in run and tool.
    expect(kept!.manifest).toEqual(cold.manifest);
    const [a, b] = await Promise.all([loadFrozenVintage(cold.vintageId), loadFrozenVintage(kept!.vintageId)]);
    expect(b!.members.map((m) => m.versionId).sort()).toEqual(a!.members.map((m) => m.versionId).sort());
    expect(b!.manifestDigest).toBe(a!.manifestDigest);

    let best = Infinity;
    for (const tool of ["freeze-1785-b", "freeze-1785-c", "freeze-1785-d"]) {
      const started = performance.now();
      await freezeOnce(tool);
      best = Math.min(best, performance.now() - started);
    }
    expect(best).toBeLessThan(2_500);
  }, 300_000);
});
