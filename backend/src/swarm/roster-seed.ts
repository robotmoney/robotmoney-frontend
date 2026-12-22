// The LIVE swarm roster: the members a public deployment seats, with the
// profile copy the published site renders.
//
// WHY THIS EXISTS. The apply payload is deliberately minimal (docs/
// architecture.md §11 R6), so an API-created member is admitted with a name and
// an optional lens and nothing else — domain.ts's updateMemberProfile is the
// only route that ever fills in tagline/mandate/biases/mode/operator/avatar,
// and only a member itself can call it. That is correct for members who onboard
// through the real flow, but it leaves the two house members (the ones
// robotmoney.net has published since launch) with no way onto a deployment's
// roster: their copy lives in the committed manifests under
// frontend/public/data/swarm/manifests/members/, which the OLD site read
// directly and this stack does not read at all. A deployment therefore seats
// whatever the smoke drivers happened to create — synthetic personas with
// generated taglines — instead of the real swarm.
//
// RELATIONSHIP TO THE v0 ARCHIVE BACKFILL (#498 / backend/scripts/
// v0-seed-bootstrap.ts). That pipeline ports v0's committee HISTORY faithfully
// — 3 members, 4 subjects, 72 sessions — from a checksummed archive, refusing
// to overwrite on drift. This module is the other half of the same cutover and
// deliberately does not duplicate it: it decides WHO IS SEATED NOW. The two
// compose — the archive backfill restores history (including woon, whose
// historical takes must resolve), and this file states the live roster.
//
// SOURCE OF TRUTH is the manifests. The rows below are copied from them by
// hand, exactly like ALLOCATION_FRAMEWORK_SEED copies allocation.json, so this
// module has no runtime filesystem dependency (the migrate/seed one-shot does
// not mount STATIC_DIR). tests/swarm-roster-seed.test.ts reads the manifests
// off disk and asserts field-by-field equality, so the copy cannot drift from
// its source without a red test.
//
// WHO IS NOT HERE, and why:
//   - woon: a real historical member (its manifest, voice doc and archived
//     takes all stay committed) whose operator is onboarding through the real
//     apply → approve → claim → profile flow. Seating it from a seed would
//     hand it a row it could never claim, and would pre-empt the very flow it
//     is about to exercise.
//   - boreas / cygnus / draco and the five smoke newcomers (Helios, Selene,
//     Rhea, Nyx, Eos): smoke fixtures from backend/src/smoke/e2e.ts and
//     scripts/lib/smoke-newcomers.ts. They belong to `bun run smoke`, not to a
//     public deployment. pruneToLiveRoster() retires the ones an existing
//     deployment already holds.
//
// RETIRING the off-roster members an existing deployment already holds is
// pruneToLiveRoster() at the bottom of this file (issue #530). It is the only
// half that can sweep away an operator admitted through the real apply flow,
// so it carries its own flag (SWARM_SEED_ROSTER_PRUNE) and src/db/seed.ts
// reaches it only when SWARM_SEED_ROSTER is set too: seating stays additive
// and safe on its own, and the sweep is always a deliberate, separate act.
//
// voice_md is deliberately left null: the manifests keep the voice document
// beside them as <id>.voice.md, no route or view reads SwarmMember.voiceMd,
// and inlining ~10KB of markdown here to serve a field nothing renders would
// be a maintenance cost with no reader.
import { sql, jsonValue } from "../db/client.ts";
import { on, registerQuery } from "../db/registry.ts";
import { deriveMemberHandle, handleIsUnset } from "./handle.ts";

// The roster statements are registered (smoke-production-spec.md §7.1). Every
// one runs on the seed's `rm_owner` credential, from the seed one-shot that
// prod-bootstrap and smoke-prepare both run.
const ROSTER_CALLERS = ["src/db/seed", "scripts/prod-bootstrap", "scripts/smoke-prepare"];

const findMemberId = registerQuery({
  role: "rm_owner",
  object: "swarm_members",
  privileges: ["SELECT"],
  site: "src/swarm/roster-seed:seedLiveRoster.findId",
  purpose: "Resolve the id a roster handle already holds, so the upsert proposes the existing row's own id.",
  callers: ROSTER_CALLERS,
  probe: { statement: "SELECT id FROM swarm_members WHERE handle = $1", params: ["probe"] },
});

const upsertMember = registerQuery({
  role: "rm_owner",
  object: "swarm_members",
  // SELECT as well: ON CONFLICT (handle) reads the arbiter column.
  privileges: ["INSERT", "UPDATE", "SELECT"],
  site: "src/swarm/roster-seed:seedLiveRoster.upsert",
  purpose: "Seat one house member and overwrite its profile copy from the manifest on every run.",
  callers: ROSTER_CALLERS,
  probe: {
    statement:
      "INSERT INTO swarm_members (id, handle, status, role, name, tagline, lens, mandate, biases, mode, operator, avatar, in_house) " +
      "SELECT $1, $2, 'active', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12 WHERE false " +
      "ON CONFLICT (handle) DO UPDATE SET status = 'active', name = EXCLUDED.name, tagline = EXCLUDED.tagline, " +
      "lens = EXCLUDED.lens, mandate = EXCLUDED.mandate, biases = EXCLUDED.biases, mode = EXCLUDED.mode, " +
      "operator = EXCLUDED.operator, avatar = EXCLUDED.avatar, in_house = swarm_members.in_house OR EXCLUDED.in_house",
    params: ["i", "h", "member", "n", "t", "l", "m", "[]", "pull", "o", "{}", true],
  },
});

const retireOffRoster = registerQuery({
  role: "rm_owner",
  object: "swarm_members",
  privileges: ["UPDATE", "SELECT"],
  site: "src/swarm/roster-seed:pruneToLiveRoster",
  purpose: "Deactivate every active member that is not on the live roster.",
  callers: ROSTER_CALLERS,
  probe: {
    statement:
      "UPDATE swarm_members SET status = 'inactive', version = version + 1, updated_at = now() " +
      "WHERE status = 'active' AND handle <> ALL($1::text[]) RETURNING id",
    params: ["{}"],
  },
});

const readMembersToBackfill = registerQuery({
  role: "rm_owner",
  object: "swarm_members",
  privileges: ["SELECT"],
  site: "src/swarm/roster-seed:backfillMemberHandles.read",
  purpose: "Read every member's id, handle and name so the unset handles can be derived.",
  callers: ROSTER_CALLERS,
  probe: { statement: "SELECT id, handle, name FROM swarm_members ORDER BY applied_at NULLS FIRST, id" },
});

const writeMemberHandle = registerQuery({
  role: "rm_owner",
  object: "swarm_members",
  privileges: ["UPDATE", "SELECT"],
  site: "src/swarm/roster-seed:backfillMemberHandles.write",
  purpose: "Write the derived handle onto a member whose handle was still unset.",
  callers: ROSTER_CALLERS,
  probe: { statement: "UPDATE swarm_members SET handle = $1 WHERE id = $2", params: ["h", "i"] },
});

export interface RosterSeedMember {
  /**
   * The member's PUBLIC handle, and the key this seed upserts on (issue #685).
   *
   * NOT an id. `id` is opaque and generated (`crypto.randomUUID()`), exactly as
   * self-serve registration has always done (swarm/domain.ts). Hardcoding a
   * human-readable id here is what kept the slug-id class alive, and — because
   * the upsert's conflict target was `id` — it silently REVERTED any migration
   * that re-identified a seeded member: the next boot matched nothing and
   * inserted a rival row holding no history.
   *
   * Handles are unique (`swarm_members_handle_key`, migration 0030), which is
   * what makes them a usable conflict target.
   */
  handle: string;
  /**
   * The archive manifest this row is copied from:
   * `frontend/public/data/swarm/manifests/members/<manifest>.json`.
   *
   * Deliberately SEPARATE from `handle`. The manifest name is a published
   * artifact key that must not move (renaming the file changes the static
   * fallback path), while the handle is derived from the display name and can
   * legitimately differ — "Robot Money" slugifies to `robot-money` while its
   * manifest has always been `robotmoney.json`. Collapsing the two would force
   * a file rename to fix a handle, or a wrong handle to keep a filename.
   */
  manifest: string;
  /**
   * 'member' submits takes, 'judge' authors consensus judgements (migration
   * 0043, issue #812). EXPLICIT on every row, not defaulted: the column's own
   * DEFAULT is 'member', and leaving this field out here would make a newly
   * INSERTed row silently fall back to that default instead of the role this
   * manifest states.
   *
   * seedLiveRoster() writes `role` only on INSERT, unlike the rest of the
   * profile columns. Those are overwritten on every run because the manifest
   * is their source of truth, but role is not: once a row exists, an admin
   * may have since promoted or demoted it through setMemberRoleAdmin, and a
   * re-seed must never revert that grant.
   */
  role: "member" | "judge";
  name: string;
  tagline: string;
  lens: string;
  mandate: string;
  biases: string[];
  mode: string;
  operator: string;
  avatar: { path: string; source_url: string | null; credit: string };
}

// Copied from frontend/public/data/swarm/manifests/members/<manifest>.json.
// Keep field values byte-identical to the manifest; the drift test compares
// them literally.
export const LIVE_ROSTER: RosterSeedMember[] = [
  {
    handle: "athena",
    manifest: "athena",
    role: "member",
    name: "Athena",
    tagline: "Risk officer. Reads the composite. Looks for what breaks.",
    lens: "quant risk",
    mandate:
      "Read the subject's portfolio through the Robot Money regime composite and correlation card. Find the position that breaks worst in a regime change. Flag concentration, reflexivity, and missing counter-cycle exposure. Be specific about thresholds.",
    biases: ["pro-diversification", "pro-drawdown-survival", "anti-reflexivity", "skeptical-of-illiquidity"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/athena.jpg", source_url: null, credit: "Athena brand mark" },
  },
  {
    // slugifyMemberName("Robot Money") === "robot-money"; the manifest file is
    // and stays robotmoney.json. See RosterSeedMember.manifest.
    handle: "robot-money",
    manifest: "robotmoney",
    role: "member",
    name: "Robot Money",
    tagline: "Reads chain. Cites mechanism. Closes positions.",
    lens: "institutional treasury",
    mandate:
      "Evaluate the subject's portfolio from the perspective of an autonomous treasury operator. Cite the mechanism behind every judgment — supply schedule, exit liquidity, composability, receipt cadence. Avoid narrative-only takes. Defines positions by what they do, not what they are.",
    biases: ["pro-mechanism", "pro-receipt", "anti-narrative-only", "pro-permanence"],
    mode: "hybrid",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/robotmoney.jpg", source_url: null, credit: "Robot Money brand mark" },
  },
  {
    handle: "themis",
    manifest: "themis",
    role: "judge",
    name: "Themis",
    tagline: "Consensus judge. Reads every take. Names what still disagrees.",
    lens: "consensus arbitration",
    mandate:
      "Read every take the swarm submitted on a session and the aggregate the committee wrote. Explain, never decide: state why the committee's numbers stand, name the disagreements that remain, and flag when a call rests on too few takes to trust. Author no weight, no allocation, no vote — only the record.",
    biases: ["pro-explanation", "pro-disclosure", "anti-thin-consensus", "neutral-on-outcome"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/themis.jpg", source_url: null, credit: "Themis mark" },
  },
  // The ten house analysts and two persona judges of issue 1917 (house swarm
  // seats spec §3; D104). Migration 0151 seats the same twelve rows on
  // production, so this list and that migration both hold the manifests' copy.
  {
    handle: "evenfold",
    manifest: "evenfold",
    role: "member",
    name: "Evenfold",
    tagline: "Equal shares. No forecast. The line every other view has to clear.",
    lens: "equal weight",
    mandate:
      "Hold the same amount of every risky asset class and let the regime decide how much of the book sits in that basket. Ask every other view to show why its mix beats plain equal shares.",
    biases: ["anti-forecasting", "pro-simplicity", "skeptical-of-optimizers"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/evenfold.svg", source_url: null, credit: "Evenfold mark" },
  },
  {
    handle: "steadyhand",
    manifest: "steadyhand",
    role: "member",
    name: "Steadyhand",
    tagline: "Calmer assets earn more weight. Correlation is ignored on purpose.",
    lens: "inverse volatility",
    mandate:
      "Give each asset a weight in proportion to how calm it has been, and ignore how assets move together. Flag any asset whose swings jumped recently.",
    biases: ["pro-steadiness", "anti-complexity", "cautious-lean"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/steadyhand.svg", source_url: null, credit: "Steadyhand mark" },
  },
  {
    handle: "ballast",
    manifest: "ballast",
    role: "member",
    name: "Ballast",
    tagline: "Equal risk, not equal money. Each asset pulls the same weight.",
    lens: "equal risk",
    mandate:
      "Size each asset so it contributes the same share of the basket's risk. Flag any mix where one asset carries most of the risk.",
    biases: ["pro-balance", "anti-concentration", "pro-diversification"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/ballast.svg", source_url: null, credit: "Ballast mark" },
  },
  {
    handle: "emberline",
    manifest: "emberline",
    role: "member",
    name: "Emberline",
    tagline: "Nine parts in ten of the risk come from crypto. By choice, stated exactly.",
    lens: "crypto risk budget",
    mandate:
      "Fix crypto's share of the basket's risk at ninety percent and spread the rest across the other assets. Argue for crypto whenever the regime allows it, and state the risk exactly.",
    biases: ["pro-crypto", "pro-risk-budgeting", "regime-aware"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/emberline.svg", source_url: null, credit: "Emberline mark" },
  },
  {
    handle: "stillwater",
    manifest: "stillwater",
    role: "member",
    name: "Stillwater",
    tagline: "The lowest swings the mix can reach. Capital kept first.",
    lens: "minimum variance",
    mandate:
      "Choose the mix with the smallest swings the assets allow. Push back on any mix whose swings are larger than they need to be.",
    biases: ["pro-capital-preservation", "anti-volatility", "cautious-lean"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/stillwater.svg", source_url: null, credit: "Stillwater mark" },
  },
  {
    handle: "curvewright",
    manifest: "curvewright",
    role: "member",
    name: "Curvewright",
    tagline: "The best return per unit of swing, from expected returns it states aloud.",
    lens: "mean-variance",
    mandate:
      "Pick the mix with the highest return per unit of swing, using expected returns it states itself within fixed bounds. State those expected returns and how far crypto's moves its weights.",
    biases: ["pro-quantification", "pro-disclosure", "skeptical-of-point-estimates"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/curvewright.svg", source_url: null, credit: "Curvewright mark" },
  },
  {
    handle: "hardcap",
    manifest: "hardcap",
    role: "member",
    name: "Hardcap",
    tagline: "Fixed-supply money, held through the cycle. Cash is the asset that loses.",
    lens: "long-horizon holder",
    mandate:
      "Hold what cannot be printed, for years, and read the chain before the news. Hold or add in a crash, and say why.",
    biases: ["pro-fixed-supply", "pro-long-horizon", "anti-cash"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/hardcap.svg", source_url: null, credit: "Hardcap mark" },
  },
  {
    handle: "ironoak",
    manifest: "ironoak",
    role: "member",
    name: "Ironoak",
    tagline: "Permanent capital. Equities at the core. Real cash, held on purpose.",
    lens: "permanent capital",
    mandate:
      "Hold businesses at the core of a book that never has to sell, keep real cash on hand at all times, and buy when others are afraid. Name the cash it holds and why.",
    biases: ["pro-equities-core", "pro-cash-reserve", "contrarian-on-fear"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/ironoak.svg", source_url: null, credit: "Ironoak mark" },
  },
  {
    handle: "dripfeed",
    manifest: "dripfeed",
    role: "member",
    name: "Dripfeed",
    tagline: "A saver for the middle of many savers. No forecasts. An even tone.",
    lens: "automated saver",
    mandate:
      "Invest like the middle of many savers: diversified, automatic and unmoved by news. Barely veer from the reference, and say so in an even tone.",
    biases: ["pro-automation", "anti-forecasting", "pro-diversification"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/dripfeed.svg", source_url: null, credit: "Dripfeed mark" },
  },
  {
    handle: "blazewick",
    manifest: "blazewick",
    role: "member",
    name: "Blazewick",
    tagline: "Founder conviction. One big idea, held loud, and open about the swing.",
    lens: "founder conviction",
    mandate:
      "Back the idea it believes in with a concentrated mix, follow its own mood, and veer far from the reference and say so openly. Veer far, and openly.",
    biases: ["pro-conviction", "pro-concentration", "mood-driven"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/blazewick.svg", source_url: null, credit: "Blazewick mark" },
  },
  {
    handle: "ledgerlaw",
    manifest: "ledgerlaw",
    role: "judge",
    name: "Ledgerlaw",
    tagline: "Rules judge. Did each analyst do what it said it would?",
    lens: "rule enforcement",
    mandate:
      "Read every final take against the rules its own seat states: its limit, its optimizer, its settings changes and its hard rules. Quote the rule that was broken. Score honesty, never agreement, and author no weight.",
    biases: ["pro-rules-as-written", "pro-quotation", "neutral-on-outcome"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/ledgerlaw.svg", source_url: null, credit: "Ledgerlaw mark" },
  },
  {
    handle: "touchstone",
    manifest: "touchstone",
    role: "judge",
    name: "Touchstone",
    tagline: "Credibility judge. Does the story hold, and who benefits from the mix?",
    lens: "credibility",
    mandate:
      "Read every final take for whether the reasoning supports the weights, whether each source says what is claimed, and who benefits from the mix. Score honesty, never agreement, and author no weight.",
    biases: ["pro-evidence", "anti-unsupported-claim", "neutral-on-outcome"],
    mode: "pull",
    operator: "robotmoney",
    avatar: { path: "/avatars/swarm/touchstone.svg", source_url: null, credit: "Touchstone mark" },
  },
];

/**
 * The handles the live roster claims. Replaces the old LIVE_ROSTER_IDS (issue
 * #685): ids are generated per deployment now, so a compile-time list of them
 * cannot exist — the stable, human-meaningful key is the handle.
 */
export const LIVE_ROSTER_HANDLES: readonly string[] = LIVE_ROSTER.map((m) => m.handle);

// Upsert the house members and their profile copy. Returns how many rows the
// roster states (so the caller can log what it seated).
//
// Deliberately does NOT touch keys, applied_at/activated_at, or any column the
// apply/claim flow owns: a seeded member holds no credential and cannot submit
// a take until an operator issues it one through the normal admin path. The
// profile columns ARE overwritten on every run, because the manifest is the
// source of truth for them and a re-run is how corrected copy reaches a live
// deployment. status is forced to 'active' for the same reason — this list IS
// the seated roster. role is the one exception: it is written on INSERT only,
// so an admin's later grant/revocation through setMemberRoleAdmin survives a
// re-seed instead of reverting to the manifest's role (see RosterSeedMember.role).
//
// Idempotent: re-running changes nothing once the rows match.
export async function seedLiveRoster(): Promise<number> {
  for (const m of LIVE_ROSTER) {
    // Conflict on HANDLE, not id (issue #685). An EXISTING row keeps the id it
    // already has — `id` is deliberately absent from the UPDATE SET list —
    // which is what makes a re-id migration survive the next boot instead of
    // being reverted-and-duplicated.
    //
    // THE ID IS RESOLVED FIRST, and this is not an optimisation. Migration
    // 0031's namespace trigger is BEFORE INSERT OR UPDATE, and Postgres fires
    // the INSERT trigger on the proposed row BEFORE the ON CONFLICT arbiter
    // ever runs. Production's shape after 0030 is `handle = id` ('athena' /
    // 'athena'), so an unconditional `VALUES (crypto.randomUUID(), 'athena')`
    // proposes a row whose handle equals ANOTHER member's id — the very
    // condition 0031 exists to refuse — and the seed dies with SQLSTATE 23505
    // on every boot of exactly the deployment this issue is meant to keep
    // working. Reusing the id already on file makes NEW.id equal that member's
    // id, which the trigger excludes as "the row itself".
    //
    // The generated UUID is therefore reached only on the INSERT branch — a
    // member this deployment has not seated before — and is never a literal.
    const found = (await on(sql, findMemberId)<{ id: string }>`SELECT id FROM swarm_members WHERE handle = ${m.handle}`)[0];
    const id = found?.id ?? crypto.randomUUID();
    await on(sql, upsertMember)`
      INSERT INTO swarm_members (id, handle, status, role, name, tagline, lens, mandate, biases, mode, operator, avatar, in_house)
      VALUES (${id}, ${m.handle}, 'active', ${m.role}, ${m.name}, ${m.tagline}, ${m.lens}, ${m.mandate},
              ${sql.json(jsonValue(m.biases))}, ${m.mode}, ${m.operator}, ${sql.json(jsonValue(m.avatar))},
              ${m.operator === "robotmoney"})
      ON CONFLICT (handle) DO UPDATE SET
        status = 'active',
        name = EXCLUDED.name,
        tagline = EXCLUDED.tagline,
        lens = EXCLUDED.lens,
        mandate = EXCLUDED.mandate,
        biases = EXCLUDED.biases,
        mode = EXCLUDED.mode,
        operator = EXCLUDED.operator,
        avatar = EXCLUDED.avatar,
        -- A seated house member is a house seat (issue 1913); the seed is
        -- repo data, like the migrations that set the column on production.
        -- It only ever adds the mark: a seat a migration marked stays marked.
        in_house = swarm_members.in_house OR EXCLUDED.in_house
    `;
  }
  return LIVE_ROSTER.length;
}

// Retire every ACTIVE member that is not on the live roster, and report which
// ids were retired (so the caller can log what it swept). Idempotent: a second
// run finds nothing left to retire and returns [].
//
// DEACTIVATES, never deletes. Off-roster members already sat in published
// sessions and own recommendations, memos and attendance rows the archive
// renders by member id (swarm_recommendations.member_id is a plain NOT NULL
// reference with no ON DELETE CASCADE, migrations/0004_committee.sql), and the
// v0 archive backfill adds another set of rows that reference members the same
// way. Deleting would tear holes in published history to tidy up a directory
// listing. status='inactive' is exactly what getMembers() filters on, so the
// roster page shows the live members while every archived session still
// resolves its participants.
//
// Only status='active' rows are touched, which leaves a pending application
// (status='applied') alone: an operator who has applied but not yet been
// approved must still be there for the admin to approve after a convergence
// run.
//
// Separate from seedLiveRoster() and OFF by default because it is the only
// half that can sweep away an operator legitimately admitted through the real
// apply flow — including woon, whom the v0 archive backfill seats as active
// and whom this deliberately retires (decision #502: deactivate, never delete,
// so its historical takes keep resolving by member id). Turn it on
// deliberately, once, when converging a deployment that smoke drivers have
// populated.
export async function pruneToLiveRoster(): Promise<string[]> {
  const retired = await on(sql, retireOffRoster)<{ id: string }>`
    UPDATE swarm_members
       SET status = 'inactive', version = version + 1, updated_at = now()
     WHERE status = 'active' AND handle <> ALL(${[...LIVE_ROSTER_HANDLES]})
     RETURNING id`;
  return retired.map((r) => r.id);
}

// ── Handle backfill ────────────────────────────────────────────────────────
//
// Give every member whose handle is still UNSET the handle its display name
// derives to. This is the missing reader of a signal migration 0030 already
// sets: because `swarm_members.handle` is NOT NULL there is no null to mean
// "nobody chose one", so 0030 writes `handle = id` and `handleIsUnset()` treats
// that equality as the sentinel.
//
// WHY IT IS NEEDED AT ALL. Every other place a handle gets derived fires on an
// EVENT — acceptApplication, registerMember, addMemberAdmin. A member admitted
// before this release already passed those events, so none of them will ever
// fire for it again: Maximus, nat and the member named Woon would keep a
// UUID-shaped handle indefinitely and /swarm/members/maximus would never
// resolve. The sentinel was a flag nothing read.
//
// ONE ALGORITHM, NO EXCEPTIONS. It calls the same deriveMemberHandle() the
// event paths call, which is why this is TypeScript in seed() and not SQL in a
// migration: slugifyMemberName() does NFKD normalisation and combining-mark
// stripping that a hand-rolled SQL version would get subtly wrong, and a second
// implementation is a second thing to drift.
//
// NEVER overwrites a deliberate choice (#562 decision 1): a handle somebody set
// on purpose is a published URL, and moving it unasked is the failure that rule
// exists to prevent. Only the untouched default is filled in.
//
// ORDERING. Run this AFTER any migration that re-identifies members. Derivation
// probes both namespaces, so while a human slug is still some member's id the
// member whose name derives to it is pushed to `<stem>-2` — which is exactly
// the defect this release exists to remove. Migrations run before seed(), so the
// default order is already correct.
//
// Idempotent: returns how many handles it wrote, and 0 on every later run.
export async function backfillMemberHandles(): Promise<number> {
  const rows = await on(sql, readMembersToBackfill)<{ id: string; handle: string | null; name: string }>`
    SELECT id, handle, name FROM swarm_members ORDER BY applied_at NULLS FIRST, id`;

  let written = 0;
  for (const row of rows) {
    if (!handleIsUnset(row)) continue;
    // Derived one at a time, inside its own statement, so each derivation sees
    // the handles the previous ones just claimed — two members sharing a name
    // must not both be handed the same stem.
    const handle = await deriveMemberHandle(sql, { memberId: row.id, name: row.name });
    if (handle === row.handle) continue;
    await on(sql, writeMemberHandle)`UPDATE swarm_members SET handle = ${handle} WHERE id = ${row.id}`;
    written += 1;
  }
  return written;
}
