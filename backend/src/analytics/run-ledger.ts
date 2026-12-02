// Issue #977: pure types + canonicalization for the analytics run/vintage
// ledger. No I/O, no SQL — mirrors the source-ledger.ts / persistence.ts split
// (source-ledger.ts is pure evidence-shaping; store/source-ledger-store.ts is
// the SQL writer). The SQL writer for this module is
// store/run-ledger-store.ts.
import { createHash } from "node:crypto";
import { canonicalStringify } from "../../../packages/analyst-sdk/src/report/canonical.ts";

export type RunLifecycleEvent = "started" | "succeeded" | "degraded" | "failed";

// One frozen (source_key, market coordinate) observation, as selected by
// either typed selection operation in store/run-ledger-store.ts
// (loadCurrentSourceValues / loadHistoricalSourceValues). `versionId` is
// source_value_versions.id, carried as a string (Postgres bigint) end to end
// so no precision is lost.
export interface FrozenSourceValue {
  versionId: string;
  sourceKey: string;
  marketDate: string | null;
  marketInstant: string | null;
  value: number;
}

export interface MethodologyIdentity {
  toolId: string;
  versionLabel: string;
  config: Record<string, unknown>;
}

export interface VintageManifest {
  methodologyVersionId: string;
  buildIdentity: string;
  knowledgeTimeCutoff: string;
  marketTimeCutoff: string;
  seriesCount: number;
  memberCount: number;
  // sourceKey -> sha256 hex, each folding in methodologyVersionId +
  // buildIdentity (issue #977 AC4: a per-series fingerprint must also change
  // when either identity changes, not only the manifest digest).
  seriesFingerprints: Record<string, string>;
  manifestDigest: string;
}

export function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// Deterministic JSON (every object's keys sorted, recursively; a Date written
// as its ISO string) lives in the SDK (issue 1751). Re-exported for the
// backend's importers.
export { canonicalStringify };

// A total order over members that does not depend on input array order:
// (sourceKey, coordinate, versionId). `versionId` (a Postgres bigint,
// unbounded digit count) is zero-padded wide enough for any real id before
// lexical comparison, so "10" never sorts before "9".
//
// '|' is the field separator, deliberately a PRINTABLE character: a literal
// NUL here would make this whole file diff as binary in git, so it could
// never be reviewed in a pull request. It cannot collide, because the two
// trailing fields are fixed-format (a date/ISO instant, then digits only) —
// no component ever contains '|'.
function memberSortKey(m: FrozenSourceValue): string {
  const coordinate = m.marketDate ?? m.marketInstant ?? "";
  return `${m.sourceKey}|${coordinate}|${m.versionId.padStart(24, "0")}`;
}

export function sortedMembers(members: readonly FrozenSourceValue[]): FrozenSourceValue[] {
  // Issue 1514 (v0.7.1): each key is built once, not on every comparison of a 270k-member sort.
  const keyed = members.map((member) => ({ member, key: memberSortKey(member) }));
  keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return keyed.map((k) => k.member);
}

/**
 * Build the canonical vintage manifest + its digest from a frozen member set.
 * Deterministic regardless of `members`' input order (issue #977 AC4):
 * every member is sorted before anything is hashed. The manifest — and every
 * per-series fingerprint — changes if any selected `versionId`, `marketDate`/
 * `marketInstant` coordinate, `value`, `methodologyVersionId`, or
 * `buildIdentity` changes.
 */
export function buildVintageManifest(
  members: readonly FrozenSourceValue[],
  methodologyVersionId: string,
  buildIdentity: string,
  knowledgeTimeCutoff: string,
  marketTimeCutoff: string,
): { manifest: VintageManifest; manifestBytes: string } {
  return assembleVintageManifest(
    vintageSeriesFingerprints(members, methodologyVersionId, buildIdentity),
    members.length,
    methodologyVersionId,
    buildIdentity,
    knowledgeTimeCutoff,
    marketTimeCutoff,
  );
}

/**
 * The per-series fingerprints of buildVintageManifest, sourceKey -> sha256 hex.
 * Each depends only on its own series' members, so the fingerprints of member
 * sets with no source key in common can be computed apart and merged (issue
 * 1785: the freeze hashes the regime series while the head read runs).
 */
export function vintageSeriesFingerprints(
  members: readonly FrozenSourceValue[],
  methodologyVersionId: string,
  buildIdentity: string,
): Map<string, string> {
  // Issue 1785: group first, then sort each series by the rest of
  // memberSortKey (coordinate, padded versionId). Within one series every key
  // shares the `${sourceKey}|` prefix, so this is the order sortedMembers
  // gives, without building and comparing ~470k full keys in one sort.
  const grouped = new Map<string, { member: FrozenSourceValue; key: string }[]>();
  for (const m of members) {
    const entry = { member: m, key: `${m.marketDate ?? m.marketInstant ?? ""}|${m.versionId.padStart(24, "0")}` };
    const list = grouped.get(m.sourceKey);
    if (list) list.push(entry);
    else grouped.set(m.sourceKey, [entry]);
  }
  const fingerprints = new Map<string, string>();
  for (const [sourceKey, list] of grouped) {
    list.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    // Issue 1514 (v0.7.1): the keys below are written in sorted order (coordinate, value,
    // versionId; then buildIdentity, methodologyVersionId, points, sourceKey), so JSON.stringify
    // prints the bytes canonicalStringify would, without rebuilding 270k point objects.
    const points = list.map(({ member: p }) => ({
      coordinate: p.marketDate ?? p.marketInstant,
      value: p.value,
      versionId: p.versionId,
    }));
    fingerprints.set(sourceKey, sha256Hex(JSON.stringify({ buildIdentity, methodologyVersionId, points, sourceKey })));
  }
  return fingerprints;
}

/** The manifest from per-series fingerprints over `memberCount` members (buildVintageManifest's second half). */
export function assembleVintageManifest(
  fingerprints: ReadonlyMap<string, string>,
  memberCount: number,
  methodologyVersionId: string,
  buildIdentity: string,
  knowledgeTimeCutoff: string,
  marketTimeCutoff: string,
): { manifest: VintageManifest; manifestBytes: string } {
  const seriesFingerprints: Record<string, string> = {};
  for (const sourceKey of [...fingerprints.keys()].sort()) seriesFingerprints[sourceKey] = fingerprints.get(sourceKey)!;

  // Normalized to ISO-8601 before hashing (issue #977 AC7): the cutoff this
  // function is called with at freeze time is a JS Date's ISO string, but a
  // vintage reloaded from Postgres gets its knowledge_time_cutoff back via a
  // ::text cast, which prints timestamptz in Postgres's OWN format, not
  // ISO-8601 — same instant, different bytes. Hashing the raw string would
  // make a byte-for-bit replay comparison fail for a reason that has nothing
  // to do with the frozen selection. `new Date(...).toISOString()` collapses
  // every equivalent representation of the same instant to one canonical
  // string before it ever reaches the hash.
  const normalizedKnowledgeTimeCutoff = new Date(knowledgeTimeCutoff).toISOString();
  const manifestCore = {
    methodologyVersionId,
    buildIdentity,
    knowledgeTimeCutoff: normalizedKnowledgeTimeCutoff,
    marketTimeCutoff,
    seriesCount: fingerprints.size,
    memberCount,
    seriesFingerprints,
  };
  const manifestBytes = canonicalStringify(manifestCore);
  const manifestDigest = sha256Hex(manifestBytes);
  return { manifest: { ...manifestCore, manifestDigest }, manifestBytes };
}

export function configDigest(config: Record<string, unknown>): string {
  return sha256Hex(canonicalStringify(config));
}
