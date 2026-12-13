// The registered query interface — the ONE place a database statement may be
// issued from, and the reason preflight check 2 can be trusted.
//
// Implemented (issue #1026 W2): registration, enumeration and the fold check 2
// reads are all live, and application modules register their call sites here
// at module level and issue them through `on(...)` below. Governed by
// smoke-production-spec.md §7.1, with §7 check 2 as its main consumer; a
// declaration's `callers` are also read by the tests that pin who may reach a
// write (smoke-production-spec.md §6.2: "nothing but the admin route writes
// `swarm_judge_config`").
//
// ─────────────────────────────────────────────────────────────────────────────
// WHY THIS EXISTS
// ─────────────────────────────────────────────────────────────────────────────
//
// Spec §7 check 2 asks a question that sounds simple — "does each role hold
// every privilege its programs need, and nothing from the denylist?" — and the
// first half of it is unanswerable without a list of what the programs need.
// The obvious way to produce that list is to write one down. That list is wrong
// within a week: somebody adds a route that writes a new table, the grant is
// already there because 0053 line 129 handed `rm_app` `DELETE` on ALL tables,
// nothing fails, and the hand-maintained list never learns about the new call
// site. Preflight then passes on a database where the role's real privilege set
// and its declared one have nothing to do with each other, which is worse than
// no check at all — it is a check that reports green while measuring nothing.
//
// So the list is not written down. It is DERIVED from the call sites, because
// every call site has to declare `(role, object, privilege)` to issue a
// statement in the first place. Spec §7.1: "All database access goes through
// one registered query interface that declares `(role, object, privilege)` at
// the call site. CI forbids raw `sql` outside it, so the registry cannot drift
// into a hand-maintained list. It is the input to check 2."
//
// ─────────────────────────────────────────────────────────────────────────────
// WHAT IT IS NOT
// ─────────────────────────────────────────────────────────────────────────────
//
// Spec §7.1, verbatim: "It is not a runtime proof: execution under each role
// against a disposable database is a separate CI test." A declaration is a
// claim about what a call site needs, made by the person who wrote the call
// site. It can be wrong in both directions — over-declared (the check demands a
// privilege nobody uses) and under-declared (a statement runs that the registry
// never mentioned). Only executing the statements under the real role catches
// the second kind, and that test is tests/db-registry-execution.test.ts, not
// this module. What this module adds for it is the `probe` a declaration
// carries (see `QueryProbe`): the call site's own statement with sample
// parameters, which that test holds to the call site's text and runs as the
// declared LOGIN role without calling the application function around it.
//
// The registry is also NOT an allowlist of grants. Spec §7 check 2: "A grant
// absent from the registry is not forbidden by that fact alone." See
// `checkPrivileges` in ./preflight.ts for the full statement of that rule and
// why it has to hold.
//
// ─────────────────────────────────────────────────────────────────────────────
// HOW CI READS IT
// ─────────────────────────────────────────────────────────────────────────────
//
// Two enforcement halves, both W2.3's gate ("registry structurally enforced"):
//
//   1. tests/db-registry.test.ts parses every module under `src/` and treats
//      every tagged template as a statement, whatever its handle is called and
//      whether or not it carries a type argument, unless its tag is a call of
//      `on(...)` imported from this module; every `.unsafe(...)` call counts
//      too. A raw statement outside the db layer's named infrastructure files
//      (pools, this module, migrate, target lock, preflight, schema-*, the two
//      append-only boot guards) and outside the dated allowlist fails the build. The
//      allowlist is a ratchet that only shrinks. This is what makes the
//      registry complete rather than merely populated, and it is complete only
//      once that allowlist is empty.
//   2. `registeredSites()` below enumerates every declaration the process has
//      made, so the same test can assert that each one names a §3 role, an
//      object the schema snapshot (§8.1) creates, and callers that are real
//      modules — and so `requiredPrivileges()` can fold them into the
//      (role → object → privileges) map preflight check 2 compares against
//      `has_table_privilege`.
//
// Enumeration is only as complete as the module graph that has been imported.
// The test therefore does not read "whatever is registered so far": it finds
// every module whose source calls `registerQuery`, imports each one itself,
// and reads back the sites that module owns, so its answer does not depend on
// which test file ran first. A registration made lazily inside a function body
// would be invisible to that enumeration and to preflight; registrations are
// module-level by convention, and the test pins that from the source too.
import type postgresTypes from "postgres";
import { isVettedVerifierLiteral } from "./scram-verifier.ts";

/**
 * The four roles of spec §3. There is no `rm_migrator` — spec §3 says so in
 * those words, and D46/D47 record the removal. `doadmin` is absent on purpose:
 * it is cluster provisioning only (§3, §9.1), never a role any application
 * statement runs as, so no query may declare it. Its one command (D61) issues
 * the closed `PROVISIONING_SHAPES` list under `ProvisioningRole` instead.
 */
export type RmRole = "rm_owner" | "rm_app" | "rm_worker" | "rm_readonly";

/** The §3 roles as a runtime list, so a declaration's role is checked, not just typed. */
const RM_ROLES: readonly RmRole[] = Object.freeze(["rm_owner", "rm_app", "rm_worker", "rm_readonly"]);

/**
 * The provider's provisioning role (spec §3, §9.1). It is NOT an `RmRole`: no
 * query declares it, so check 2 never folds a requirement for it, and the
 * object-less kind admits it only for the closed `PROVISIONING_SHAPES` list.
 *
 * WHY IT IS HERE AT ALL. D61 amends §3: "`doadmin` is used by one command
 * only", `prod-init role-passwords`. That command's statements are
 * database statements like any other, and the registry is the one place a
 * statement may be issued from. So they are declared, under a role only that
 * one command may name. `PROVISIONING_SHAPES` says how that is held.
 */
export type ProvisioningRole = "doadmin";

/** The role an object-less statement may declare: a §3 role, or `doadmin` for a provisioning shape. */
export type StatementRole = RmRole | ProvisioningRole;

/**
 * Table-level privileges as `has_table_privilege` spells them. Check 2 is
 * catalog-only, so the vocabulary here has to be exactly the catalog's — a
 * synonym that Postgres does not recognise turns into a silently failing
 * privilege test rather than an error.
 */
export type TablePrivilege =
  | "SELECT"
  | "INSERT"
  | "UPDATE"
  | "DELETE"
  | "TRUNCATE"
  | "REFERENCES"
  | "TRIGGER";

/** Same handle shape the rest of `src/db` accepts, so a registered site can be
 *  run on the pool or inside a transaction (a fenced mutation per spec §2 runs
 *  inside one by definition). */
export type RegistryDb = postgresTypes.Sql<{}> | postgresTypes.TransactionSql<{}>;

/**
 * One call site's declaration — the (role, object, privilege) triple of §7.1
 * plus enough provenance for a refusal to name the offender.
 */
export interface QueryDeclaration {
  /** The role the program issuing this statement authenticates as. */
  readonly role: RmRole;
  /** The relation in `public` this statement touches, unqualified, exactly as
   *  `pg_class.relname` spells it. One declaration per relation: a statement
   *  that joins three tables registers three declarations, because check 2
   *  tests privileges per relation. */
  readonly object: string;
  /** Every privilege this statement needs on that relation. A read that also
   *  advances a cursor column is `["SELECT", "UPDATE"]`, not `["SELECT"]`. */
  readonly privileges: readonly TablePrivilege[];
  /** Stable identifier for the call site, conventionally
   *  `<module>:<function>`. It is what a check-2 failure prints, and what the
   *  lint test uses to assert declarations are unique. */
  readonly site: string;
  /** One sentence on what the statement is for. Read by humans reviewing a new
   *  privilege, which is the only review a grant widening ever gets. */
  readonly purpose: string;
  /**
   * The ENTRY modules through which this statement may be reached, as module
   * ids relative to `backend/` with no extension (`src/api/routes/swarm-admin`,
   * or `scripts/<cli>` for an operator command).
   * An entry module is the outermost application module on the path — the
   * route that receives the request, or the job handler that claims the job —
   * not every helper the call passes through.
   *
   * WHY IT IS DECLARED HERE AND NOT GREPPED. "Only the admin route writes
   * `swarm_judge_config`" (smoke-production-spec.md §6.2) is a statement about
   * a call site, and a grep for the import proves only what the grep happened
   * to match. The declaration sits next to the statement it governs, is
   * reviewed with it, and is enumerable through `registeredSites()`, so a test
   * can assert the property from the registry itself.
   */
  readonly callers: readonly string[];
  /**
   * The statement tests/db-registry-execution.test.ts runs, as `role`, in a
   * transaction it rolls back, on a disposable database bootstrapped from the
   * real snapshot (spec §7.1: "execution under each role against a disposable
   * database is a separate CI test").
   *
   * Optional in the TYPE only. The execution test refuses a registered site
   * with no probe unless the site is on its dated, shrink-only PROBE_PENDING
   * list, so an omission is a visible backlog entry, never a silent gap.
   */
  readonly probe?: QueryProbe;
}

/** A probe parameter: JSON-safe, because the execution test reads the probes
 *  out of a child process (the registry is process-global) as JSON. A value
 *  Postgres needs typed (a jsonb, a timestamp) is passed as text and cast in
 *  the statement. */
export type ProbeParam = string | number | boolean | null;

/**
 * One call site's statement, written out so it can run on its own.
 *
 * WHY IT IS WRITTEN OUT. The real statement is a template built at the call
 * site from runtime values, inside an application function that needs a
 * request, a job or a chain read to reach it. The probe is that statement's
 * text with each interpolated value as a `$n` placeholder and a sample
 * parameter for it, written next to the declaration it proves.
 *
 * IT IS THE CALL SITE'S STATEMENT, NOT A STAND-IN. tests/db-registry-
 * execution.test.ts reads every `on(...)` call site from source and requires
 * the probe to reduce to the same token form as the template it declares,
 * modulo only privilege-neutral differences (whitespace, comments, case, a
 * cast on a bound value, the postgres.js helper expansions, and an INSERT's
 * VALUES written as `SELECT ... WHERE false`; that file's header lists them).
 * So a call site that gains RETURNING, ON CONFLICT DO UPDATE, FOR UPDATE, a
 * JOIN or a column no longer matches its probe, and one declaration may not
 * serve two statements that differ: each gets its own site.
 *
 * WHAT "EXACTLY" MEANS. The execution test holds every probe to two things
 * beyond running as the declared role: it succeeds for a scratch role holding
 * ONLY what the declarations named in the same `on(...)` call declare (for a
 * JOIN, every joined relation's declaration of the same role), and it fails
 * with 42501 once any single privilege THIS declaration lists is taken away.
 * So a probe cannot be `SELECT 1` (which needs nothing), cannot touch a
 * relation its call site did not declare, and a declaration cannot list a
 * privilege its statement does not use. The declarations of one JOIN
 * therefore carry the same probe.
 */
export interface QueryProbe {
  /** One DML statement, `$1`-style placeholders, no trailing semicolon. It
   *  may write: the test rolls every probe back. */
  readonly statement: string;
  /** One value per placeholder, in order. */
  readonly params?: readonly ProbeParam[];
}

/** The rows a statement returns, plus the affected-row `count` postgres.js puts
 *  on every result — what an INSERT or UPDATE without RETURNING reports. */
export type RegistryRows<T> = T[] & { readonly count: number };

/**
 * What `registerQuery` hands back: a tagged template that issues the statement
 * and nothing else. There is no escape hatch to the underlying client, because
 * an escape hatch is how the registry stops being complete.
 */
export interface RegisteredQuery {
  /** The declaration this site registered, for error messages and tests. */
  readonly declaration: QueryDeclaration;
  /** Issue the statement. Values are interpolated by postgres.js exactly as a
   *  bare tagged template would, so registration costs a call site nothing but
   *  the declaration. */
  run<T = unknown>(
    db: RegistryDb,
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<RegistryRows<T>>;
}

/**
 * Register one call site and return its query runner.
 *
 * Inputs: the full declaration. Output: a `RegisteredQuery` bound to it.
 *
 * Refusals (all of them throw at registration, i.e. at module load, so a bad
 * declaration cannot reach production as a runtime surprise):
 *   - `site` already registered with a different declaration — duplicate ids
 *     make a check-2 failure unattributable.
 *   - `privileges` empty — a statement that needs no privilege is a statement
 *     that does not touch the object it named.
 *   - `object` not an unqualified relation name (contains a schema qualifier,
 *     quoting, or whitespace) — check 2 resolves it through `to_regclass` in
 *     `public` and a qualified name silently resolves elsewhere.
 *   - `callers` empty, repeated, or not a module id under `src/` or
 *     `scripts/` — a declaration that names no caller says nothing about who
 *     may reach the statement, and a misspelled one says something false.
 *   - `probe` present but not one DML statement that names the declared
 *     object, or with a placeholder count that does not match its params —
 *     a probe the execution test cannot run faithfully is a false proof.
 *
 * Serves spec §10 W2 "Registry structurally enforced; execution under each role
 * on a disposable database" — this half is the structural one.
 */
/** Registration order, which is the order `registeredSites()` reports. */
const order: QueryDeclaration[] = [];
/** Site id → its runner, so a re-registration is resolved rather than duplicated. */
const bySite = new Map<string, RegisteredQuery>();

let siteObserver: ((site: string) => void) | null = null;
/**
 * Tests only: `fn` sees the site id of every statement a registered query or object-less statement issues, before it runs (null stops). It
 * observes; it cannot change or stop a statement. Lets a test assert which statements a path issues, or that it
 * issues none (issue 1689).
 */
export function _observeRegisteredQueriesForTests(fn: ((site: string) => void) | null): void {
  siteObserver = fn;
}

export function registerQuery(declaration: QueryDeclaration): RegisteredQuery {
  if (!RM_ROLES.includes(declaration.role)) {
    throw new Error(
      `registry: call site ${declaration.site} declared role ${JSON.stringify(declaration.role)} — a query runs as one ` +
        "of the four §3 roles. `doadmin` is cluster provisioning only and declares no query (spec §3, D61).",
    );
  }
  assertValidObject(declaration);
  assertValidCallers(declaration);
  assertValidProbe(declaration);
  if (declaration.privileges.length === 0) {
    throw new Error(
      `registry: call site ${declaration.site} declared an empty privileges list on ${declaration.object} — ` +
        "a statement that needs no privilege is a statement that does not touch the object it named (spec §7.1).",
    );
  }

  const frozen = freezeDeclaration(declaration);
  if (statementBySite.has(frozen.site)) {
    throw new Error(`registry: site id ${frozen.site} is already registered as an object-less statement (D55 (13)).`);
  }
  const existing = bySite.get(frozen.site);
  if (existing) {
    if (!sameDeclaration(existing.declaration, frozen)) {
      throw new Error(
        `registry: site id ${frozen.site} is already registered with a different declaration ` +
          `(${describe(existing.declaration)} vs ${describe(frozen)}) — duplicate ids make a check-2 failure ` +
          "unattributable (spec §7.1).",
      );
    }
    return existing;
  }

  const query: RegisteredQuery = {
    declaration: frozen,
    run<T = unknown>(db: RegistryDb, strings: TemplateStringsArray, ...values: readonly unknown[]): Promise<RegistryRows<T>> {
      siteObserver?.(frozen.site);
      // postgres.js's tagged template, called with the caller's own strings and
      // values, so a registered site costs nothing but the declaration. The
      // handle is never exposed back to the call site.
      return (db as unknown as (s: TemplateStringsArray, ...v: readonly unknown[]) => Promise<RegistryRows<T>>)(
        strings,
        ...values,
      );
    },
  };

  bySite.set(frozen.site, query);
  order.push(frozen);
  return query;
}

/**
 * A registered site as a tag, so a statement reads as SQL rather than as a call:
 *
 *   const rows = await on(sql, readConfig)<{ mode: string }>`SELECT mode FROM swarm_judge_config`;
 *
 * Inputs: the handle to run on (the pool or a transaction), the registered
 * site, and — for a statement that touches more than one relation — the
 * declarations for the others. Output: a tagged template that forwards to
 * `query.run`. `T` is the ROW type, not the row-array type a bare postgres.js
 * tag takes.
 *
 * A JOIN IS SEVERAL DECLARATIONS. `QueryDeclaration.object` is one relation,
 * because check 2 tests privileges per relation, so a statement reading
 * `agent_activity_log` joined to `openclaw_agents` needs a declaration for
 * each. The statement runs through the first; the rest are named here so the
 * call site shows every relation it is covered for:
 *
 *   on(sql, activityRows, activityAgents)<Row>`SELECT ... FROM agent_activity_log LEFT JOIN openclaw_agents ...`
 *
 * ONE STATEMENT, SEVERAL ROLES, is the same shape. A declaration's `role` is
 * the role of the program that issues the statement, so a statement reached
 * from programs that connect as different roles (the api on `rm_app`, an
 * operator CLI on `rm_owner`, a worker handler on `rm_worker`) declares once
 * per role and names the others here. The runner does not know which role the
 * handle holds; check 2 needs every role's requirement recorded.
 *
 * WHY IT LIVES HERE. The structural lint (tests/db-registry.test.ts) treats
 * every tagged template outside the db layer as a raw statement unless its tag
 * is a call of THIS function, imported from this module. That is what lets the
 * lint match on the permitted shape instead of on a list of handle names: a
 * handle can be called anything (`sql`, `tx`, `h`, `handle`), but the one way
 * to issue a statement without declaring it is to tag a template with
 * something other than `on(...)`.
 */
export function on(db: RegistryDb, query: RegisteredQuery, ...joined: readonly RegisteredQuery[]) {
  // IDENTITY, NOT A SITE NAME. The structural lint accepts any tag that is a
  // call of this function, so this function is the only thing standing between
  // `on(...)` and an undeclared statement. A caller can hand it an object
  // literal shaped like a RegisteredQuery — `{ declaration: { site: 'x' }, run }`
  // — whose `run` issues whatever it likes. Checking that the site id is known
  // would not stop that either: a forgery can copy a real site id and still
  // carry its own `run` or a different object. So every query handed in, the
  // primary one included, must be the exact runner `registerQuery` returned for
  // that site, or nothing runs.
  for (const candidate of [query, ...joined]) assertRegistered(candidate, query);
  return <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: readonly unknown[]): Promise<RegistryRows<T>> =>
    query.run<T>(db, strings, ...values);
}

/** Refuse anything but the runner `registerQuery` handed back for its site. */
function assertRegistered(candidate: RegisteredQuery, primary: RegisteredQuery): void {
  const site = (candidate as Partial<RegisteredQuery> | undefined)?.declaration?.site;
  if (typeof site === "string" && bySite.get(site) === candidate) return;
  const named = (primary as Partial<RegisteredQuery> | undefined)?.declaration?.site;
  throw new Error(
    `registry: on() was handed an unregistered site (${JSON.stringify(site)}) for ${JSON.stringify(named)} — ` +
      "only the runner registerQuery returned may issue a statement (spec §7.1).",
  );
}

/** An unqualified relation name exactly as `pg_class.relname` spells it: no
 *  schema qualifier, no quoting, no whitespace. Check 2 resolves the name
 *  through `to_regclass` in `public`, where anything else silently resolves
 *  elsewhere or not at all. */
const UNQUALIFIED_RELATION = /^[A-Za-z_][A-Za-z0-9_$]*$/;

function assertValidObject(declaration: QueryDeclaration): void {
  if (UNQUALIFIED_RELATION.test(declaration.object)) return;
  throw new Error(
    `registry: call site ${declaration.site} declared object ${JSON.stringify(declaration.object)} ` +
      `(${declaration.object}) — an object must be an unqualified relation name in \`public\`, with no schema ` +
      "qualifier, quoting or whitespace (spec §7.1).",
  );
}

/** A module id relative to `backend/`, no extension: `src/api/routes/swarm-admin`, or an
 *  operator CLI under `scripts/`, which is an entry module in its own right. */
// A segment may carry a dot only before a digit (`0.5.0-to-0.5.1`, a release's
// upgrade directory), so a file extension (`.ts`) and `..` are still refused.
const MODULE_SEGMENT = "[a-z0-9_-](?:[a-z0-9_-]|\\.(?=[0-9]))*";
const MODULE_ID = new RegExp(`^(?:src|scripts)/${MODULE_SEGMENT}(?:/${MODULE_SEGMENT})*$`);

function assertValidCallers(declaration: { readonly site: string; readonly callers: readonly string[] }): void {
  const callers = declaration.callers as readonly unknown[] | undefined;
  if (!Array.isArray(callers) || callers.length === 0) {
    throw new Error(
      `registry: call site ${declaration.site} declared no callers — a declaration must name the entry ` +
        "module(s) through which its statement is reached, or it says nothing about who may issue it.",
    );
  }
  for (const caller of callers) {
    if (typeof caller !== "string" || !MODULE_ID.test(caller)) {
      throw new Error(
        `registry: call site ${declaration.site} declared caller ${JSON.stringify(caller)} — a caller is a module ` +
          "id under `src/` or `scripts/`, relative to `backend/` and without an extension (e.g. `src/api/routes/swarm-admin`).",
      );
    }
  }
  if (new Set(callers).size !== callers.length) {
    throw new Error(`registry: call site ${declaration.site} declared the same caller twice.`);
  }
}

/** The statements a probe may be: DML (TRUNCATE included, which Postgres rolls
 *  back like any other), because the execution test wraps it in a transaction
 *  of its own and rolls that back. A probe that opened, ended or re-roled the
 *  transaction would escape the rollback or run as somebody other than the
 *  declared role. */
const PROBE_STATEMENT = /^\s*(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE|WITH)\b/i;
const PROBE_PARAM_TYPES = new Set(["string", "number", "boolean"]);

function assertValidProbe(declaration: QueryDeclaration): void {
  const probe = declaration.probe as Partial<QueryProbe> | undefined;
  if (probe === undefined) return;
  const refuse = (why: string): never => {
    throw new Error(`registry: call site ${declaration.site} declared an unusable probe — ${why} (spec §7.1).`);
  };
  const statement = probe.statement;
  if (typeof statement !== "string" || !PROBE_STATEMENT.test(statement)) {
    refuse("a probe is one SELECT, INSERT, UPDATE, DELETE, TRUNCATE or WITH statement");
  }
  const text = statement as string;
  if (text.includes(";")) refuse("a probe is ONE statement with no semicolon");
  if (!new RegExp(`\\b${declaration.object.replace(/\$/g, "\\$")}\\b`, "i").test(text)) {
    refuse(`its statement never names the declared object ${declaration.object}`);
  }
  const params = probe.params ?? [];
  if (!Array.isArray(params)) refuse("params must be an array");
  for (const value of params) {
    if (value !== null && !PROBE_PARAM_TYPES.has(typeof value)) {
      refuse(`param ${JSON.stringify(value)} is not a string, number, boolean or null`);
    }
  }
  const highest = Math.max(0, ...[...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
  if (highest !== params.length) {
    refuse(`its statement uses ${highest} placeholder(s) but supplies ${params.length} param(s)`);
  }
}

function freezeDeclaration(declaration: QueryDeclaration): QueryDeclaration {
  const frozen: QueryDeclaration = {
    role: declaration.role,
    object: declaration.object,
    privileges: Object.freeze([...declaration.privileges]),
    site: declaration.site,
    purpose: declaration.purpose,
    callers: Object.freeze([...declaration.callers]),
    ...(declaration.probe
      ? {
          probe: Object.freeze({
            statement: declaration.probe.statement,
            params: Object.freeze([...(declaration.probe.params ?? [])]),
          }),
        }
      : {}),
  };
  return Object.freeze(frozen);
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((entry, index) => entry === b[index]);

function sameDeclaration(a: QueryDeclaration, b: QueryDeclaration): boolean {
  return (
    a.role === b.role &&
    a.object === b.object &&
    a.site === b.site &&
    a.purpose === b.purpose &&
    sameList(a.privileges, b.privileges) &&
    sameList(a.callers, b.callers) &&
    a.probe?.statement === b.probe?.statement &&
    JSON.stringify(a.probe?.params ?? []) === JSON.stringify(b.probe?.params ?? [])
  );
}

function describe(declaration: QueryDeclaration): string {
  return `${declaration.role} ${declaration.privileges.join(",")} ON ${declaration.object}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// THE OBJECT-LESS STATEMENT KIND (D55 (13))
// ─────────────────────────────────────────────────────────────────────────────
//
// Some statements name no relation: a clock read or a session setting. Check 2
// tests privileges per relation, so such a statement has no
// `(role, object, privilege)` to declare. Before D55 (13) it either sat on the
// raw-SQL allowlist or declared a table it never touched, and both weaken the
// registry: the first hides a statement, the second makes check 2 demand a
// privilege nothing uses.
//
// So they get a kind of their own, and it is a CLOSED one. `OBJECTLESS_SHAPES`
// is the whole list of statement shapes the kind admits. A statement takes the
// kind only by equalling one shape exactly (whitespace collapsed, each
// interpolated value read as `$n`), which `onStatement` checks on every call,
// so a statement that names a relation, or merely differs from a listed shape,
// throws before it reaches the database. The list is pinned by equality in
// tests/db-registry.test.ts, so widening it is a visible edit to two places and
// a failing test, never one quiet line.
//
// A declaration still carries a ROLE, a site id, a purpose and its entry
// callers: which program may issue the statement is worth saying even when no
// privilege is at stake. The execution test runs every shape as its declared
// role, so a role that cannot run it is caught there.

/** The closed list of object-less statement shapes, by name. Values are `$n`. */
export const OBJECTLESS_SHAPES = Object.freeze({
  /** The database clock as lossless text (scheduler spec §4.2: one present per transaction). */
  clockText: "SELECT clock_timestamp()::text AS at",
  /** A connection check: does the pool still answer (the api's /health `db` field)? */
  connectionCheck: "SELECT 1",
  /** The server's connection limits the api's boot budget is derived from (db/connection-budget.ts, issue 1034). */
  connectionBudget: "SELECT current_setting('max_connections')::int AS max_connections, current_setting('superuser_reserved_connections')::int AS superuser_reserved, current_setting('reserved_connections')::int AS reserved",
  /** The one lock protocol for every writer of a wallet snapshot date (ops/wallet-snapshot-manifest.ts). */
  walletSnapshotLock: "SELECT pg_advisory_xact_lock(hashtext('wallet-aum-snapshot'), hashtext($1))",
  /** One transaction lock per source key, so competing revisions of one series serialize (analytics source ledger). */
  sourceKeyLock: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
  /** One transaction lock per run, so two appends for the same run never take the same sequence number (analytics run ledger). */
  runEventsLock: "SELECT pg_advisory_xact_lock(hashtextextended('analytics_ledger_run_events:' || $1, 0))",
  /** Serializes issuance of an admin WebAuthn challenge, so two requests never pick the same slot (api/routes/admin-webauthn.ts). */
  webauthnChallengeIssueLock: "SELECT pg_advisory_xact_lock(hashtext('admin-webauthn-challenge'))",
  /** The postmaster's start time: the exact boundary between rows a restored dump carried and rows written since (upgrade rehearsals). */
  postmasterStart: "SELECT pg_postmaster_start_time() AS boot_at",
  /** A transaction-scoped advisory lock keyed on a text the caller builds (a per-entity or per-subsystem serialisation key; the class is baked into the text). */
  advisoryLockByText: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
  /** The snapshot the scheduler's full read takes (scheduler spec §3). */
  snapshotReadOnly: "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
  /** A public analytics read's session (issue 1422): the 5 s statement timeout of §4.8 and UTC text for timestamps, as COPY writes them in a format 1 archive. Transaction-scoped. */
  publicReadSession: "SELECT set_config('statement_timeout', '5000', true), set_config('TimeZone', 'UTC', true)",
  /** Plan each statement of this transaction for its own parameters, never the prepared statement's generic plan (issue 1690). Transaction-scoped. */
  customPlanSession: "SELECT set_config('plan_cache_mode', 'force_custom_plan', true)",
} as const);

export type ObjectlessShape = keyof typeof OBJECTLESS_SHAPES;

// ─────────────────────────────────────────────────────────────────────────────
// THE PROVISIONING SHAPES (D61) — the only statements `doadmin` may issue
// ─────────────────────────────────────────────────────────────────────────────
//
// D61, as it amends spec §3: "`doadmin` is used by one command only." That
// command is `prod-init role-passwords` (scripts/role-passwords.ts, spec §9.1
// step 1). It issues, as `doadmin`: a CATALOG read of `pg_roles` for the four
// §3 roles, `ALTER ROLE rm_owner LOGIN`, and one password ALTER per §3 role.
// None touches a relation in `public`, so none has a `(role, object,
// privilege)` for check 2. They are object-less statements in that sense, with
// one difference from `OBJECTLESS_SHAPES`: they belong to the provisioning role
// and nobody else.
//
// THE PASSWORD SHAPES. A password ALTER carries a password, so it cannot be a
// fixed literal. Postgres takes no bound parameter in a utility statement, so
// it cannot be a `$1` value either. The registry pins each statement's shape,
// one per role with the role name fixed (`ALTER ROLE rm_app WITH PASSWORD $1`),
// and `onStatement` fills its one slot only with a literal
// src/db/scram-verifier.ts vetted: a SCRAM-SHA-256 verifier, never a plaintext,
// checked against the strict verifier format and quoted by that module. Any
// other value in the slot refuses before the database sees anything, and a
// vetted literal in any other shape refuses too (`VERIFIER_SLOT_SHAPES`).
// Only rm_owner's shape adds LOGIN. A runtime role's shape sets the password
// and nothing else, so it never widens the role's attributes.
//
// So they are a second closed list, held apart from the first, and the binding
// is checked at registration in both directions:
//   - a `doadmin` declaration must name a provisioning shape, declare exactly
//     `PROVISIONING_CALLER` as its caller, and carry a site id in that module;
//   - a provisioning shape may be declared by `doadmin` only.
// tests/db-registry.test.ts pins this list by equality and reads the source to
// prove scripts/role-passwords.ts is the only module that declares `doadmin`,
// so widening its reach is an edit to two places and a failing test.
//
// `doadmin` is still not an `RmRole`. tests/db-registry-execution.test.ts runs
// these shapes as a stand-in for the provider's role (a CREATEROLE login
// holding ADMIN on the four roles, which is what the provider's role holds over
// the roles it created), in a transaction it rolls back.

/** The closed list of statements the provisioning role may issue, by name. */
export const PROVISIONING_SHAPES = Object.freeze({
  /** CATALOG: which of the four §3 roles exist, and which may log in (spec §9.1 step 1)? */
  rolesLoginState: "SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname IN ('rm_owner', 'rm_app', 'rm_worker', 'rm_readonly') ORDER BY rolname",
  /** DDL: make `rm_owner` LOGIN. No password clause: the role keeps the password it has. */
  ownerLoginEnable: "ALTER ROLE rm_owner LOGIN",
  /** DDL: rm_owner LOGIN with a new password, in one statement. `$1` is a vetted SCRAM verifier literal, never a plaintext. */
  ownerPasswordSet: "ALTER ROLE rm_owner WITH LOGIN PASSWORD $1",
  /** DDL: rm_app's password and nothing else. `$1` is a vetted SCRAM verifier literal. */
  appPasswordSet: "ALTER ROLE rm_app WITH PASSWORD $1",
  /** DDL: rm_readonly's password and nothing else. `$1` is a vetted SCRAM verifier literal. */
  readonlyPasswordSet: "ALTER ROLE rm_readonly WITH PASSWORD $1",
  /** CATALOG: is pg_stat_statements installed here, and does rm_readonly hold pg_read_all_stats's privileges (issue 1581)? */
  statsState:
    "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS extension, pg_has_role('rm_readonly', 'pg_read_all_stats', 'USAGE') AS readonly_stats",
  /** DDL: install query statistics. Untrusted, so only the provider's admin may (issue 1581). */
  statsExtensionCreate: "CREATE EXTENSION IF NOT EXISTS pg_stat_statements",
  /** DDL: let rm_readonly read every role's statistics. INHERIT TRUE: rm_readonly is NOINHERIT, and a membership it does not inherit grants nothing (issue 1581). */
  readonlyStatsGrant: "GRANT pg_read_all_stats TO rm_readonly WITH INHERIT TRUE",
} as const);

export type ProvisioningShape = keyof typeof PROVISIONING_SHAPES;

/** The password shapes: their one `$1` slot takes only a vetted verifier literal, inlined (scram-verifier.ts). */
export const VERIFIER_SLOT_SHAPES: readonly ProvisioningShape[] = Object.freeze([
  "ownerPasswordSet",
  "appPasswordSet",
  "readonlyPasswordSet",
] as const);

/** The one entry module that may declare a provisioning statement (D61). */
export const PROVISIONING_CALLER = "scripts/role-passwords";

/** Every shape `registerStatement` admits, by name. The two lists share no key. */
const ALL_SHAPES: Readonly<Record<string, string>> = Object.freeze({ ...OBJECTLESS_SHAPES, ...PROVISIONING_SHAPES });

export interface StatementDeclaration {
  /** The role the program issuing this statement authenticates as. `doadmin`
   *  only for a `PROVISIONING_SHAPES` entry declared from `PROVISIONING_CALLER`. */
  readonly role: StatementRole;
  /** A key of `OBJECTLESS_SHAPES` or `PROVISIONING_SHAPES`: the one statement
   *  text this site may issue. */
  readonly shape: ObjectlessShape | ProvisioningShape;
  /** Stable identifier, `<module>:<function>`, unique across queries and statements. */
  readonly site: string;
  /** One sentence on what the statement is for. */
  readonly purpose: string;
  /** Entry modules through which the statement is reached, as for `QueryDeclaration.callers`. */
  readonly callers: readonly string[];
}

/** What `registerStatement` hands back; only `onStatement` can run it. */
export interface RegisteredStatement {
  readonly declaration: StatementDeclaration;
}

const statementOrder: StatementDeclaration[] = [];
const statementBySite = new Map<string, RegisteredStatement>();

const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The text a template issues, each interpolated value read as `$n`. */
function templateText(strings: readonly string[]): string {
  return collapse(strings.reduce((text, part, index) => (index === 0 ? part : `${text}$${index}${part}`), ""));
}

/**
 * Register one object-less call site. Refusals throw at registration, like
 * `registerQuery`'s: an unknown shape, a site id already taken (by a query or
 * a different statement), or callers that are not module ids.
 */
export function registerStatement(declaration: StatementDeclaration): RegisteredStatement {
  if (!Object.hasOwn(ALL_SHAPES, declaration.shape)) {
    throw new Error(
      `registry: statement site ${declaration.site} named shape ${JSON.stringify(declaration.shape)}, which is not on ` +
        "the closed object-less list (D55 (13)) — a statement that names a relation is a query, not a statement.",
    );
  }
  assertValidCallers({ site: declaration.site, callers: declaration.callers });
  assertStatementRole(declaration);
  const frozen: StatementDeclaration = Object.freeze({
    role: declaration.role,
    shape: declaration.shape,
    site: declaration.site,
    purpose: declaration.purpose,
    callers: Object.freeze([...declaration.callers]),
  });
  if (bySite.has(frozen.site)) {
    throw new Error(`registry: site id ${frozen.site} is already registered as a query (D55 (13)).`);
  }
  const existing = statementBySite.get(frozen.site);
  if (existing) {
    const a = existing.declaration;
    if (a.role !== frozen.role || a.shape !== frozen.shape || a.purpose !== frozen.purpose || !sameList(a.callers, frozen.callers)) {
      throw new Error(`registry: site id ${frozen.site} is already registered with a different declaration (D55 (13)).`);
    }
    return existing;
  }
  const registered: RegisteredStatement = Object.freeze({ declaration: frozen });
  statementBySite.set(frozen.site, registered);
  statementOrder.push(frozen);
  return registered;
}

/**
 * The role half of a statement declaration: a §3 role on an object-less shape,
 * or `doadmin` on a provisioning shape from `PROVISIONING_CALLER` alone (D61:
 * "`doadmin` is used by one command only").
 */
function assertStatementRole(declaration: StatementDeclaration): void {
  const provisioning = Object.hasOwn(PROVISIONING_SHAPES, declaration.shape);
  if (declaration.role === "doadmin") {
    const onlyCaller = declaration.callers.length === 1 && declaration.callers[0] === PROVISIONING_CALLER;
    if (!provisioning || !onlyCaller || !declaration.site.startsWith(`${PROVISIONING_CALLER}:`)) {
      throw new Error(
        `registry: statement site ${declaration.site} declared role doadmin — doadmin is used by one command only, ` +
          `\`prod-init role-passwords\` (D61): a provisioning shape, declared in ${PROVISIONING_CALLER} with that ` +
          "module as its only caller.",
      );
    }
    return;
  }
  if (!RM_ROLES.includes(declaration.role)) {
    throw new Error(
      `registry: statement site ${declaration.site} declared role ${JSON.stringify(declaration.role)}, which is not a §3 role.`,
    );
  }
  if (provisioning) {
    throw new Error(
      `registry: statement site ${declaration.site} declared provisioning shape ${declaration.shape} as ` +
        `${declaration.role} — a provisioning shape is doadmin's alone (D61).`,
    );
  }
}

/**
 * Issue a registered object-less statement as a tag:
 *
 *   const [row] = await onStatement(tx, clockText)<{ at: string }>`SELECT clock_timestamp()::text AS at`;
 *
 * The template must equal the site's shape exactly, or nothing runs. This is
 * the runtime half of "a statement matches only when it equals one listed
 * shape exactly": the lint sees a tag that is a call of this function, and this
 * function refuses any text that is not the shape.
 */
export function onStatement(db: RegistryDb, statement: RegisteredStatement) {
  const site = (statement as Partial<RegisteredStatement> | undefined)?.declaration?.site;
  if (typeof site !== "string" || statementBySite.get(site) !== statement) {
    throw new Error(
      `registry: onStatement() was handed an unregistered site (${JSON.stringify(site)}) — ` +
        "only the value registerStatement returned may issue a statement (D55 (13)).",
    );
  }
  const shape = ALL_SHAPES[statement.declaration.shape]!;
  return <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: readonly unknown[]): Promise<RegistryRows<T>> => {
    const text = templateText(strings);
    if (text !== shape) {
      throw new Error(
        `registry: site ${site} issued ${JSON.stringify(text)}, which is not its shape ${JSON.stringify(shape)} ` +
          "— an object-less statement equals a listed shape exactly (D55 (13)).",
      );
    }
    // The password shape (D61): its one slot is a vetted SCRAM verifier
    // literal, inlined as a fragment, because a utility statement takes no
    // bound parameter. Nothing else may fill it, and it fills nothing else.
    let bound: readonly unknown[] = values;
    if ((VERIFIER_SLOT_SHAPES as readonly string[]).includes(statement.declaration.shape)) {
      if (values.length !== 1 || !isVettedVerifierLiteral(values[0])) {
        throw new Error(
          `registry: site ${site} filled the password slot of ${statement.declaration.shape} with a value ` +
            "src/db/scram-verifier.ts did not vet — only passwordVerifierLiteral() may (D61). The value is not printed.",
        );
      }
      bound = [(db as unknown as { unsafe(text: string): unknown }).unsafe(values[0].sql)];
    } else if (values.some(isVettedVerifierLiteral)) {
      throw new Error(`registry: site ${site} passed a verifier literal to ${statement.declaration.shape}, which has no password slot (D61).`);
    }
    siteObserver?.(site);
    return (db as unknown as (s: TemplateStringsArray, ...v: readonly unknown[]) => Promise<RegistryRows<T>>)(strings, ...bound);
  };
}

/** Every object-less declaration registered in this process, in registration order. */
export function registeredStatements(): readonly StatementDeclaration[] {
  return Object.freeze([...statementOrder]);
}

/**
 * Every declaration registered in this process, in registration order.
 *
 * This is the accessor the CI lint reads. It returns the declarations, never
 * the runners, so a test cannot accidentally execute a call site while
 * enumerating it.
 *
 * Output: a frozen array. Completeness is bounded by which modules have been
 * imported — see the module header — and the lint test is responsible for
 * importing the three application entry points first.
 *
 * Serves spec §10 W2 "Registry structurally enforced".
 */
export function registeredSites(): readonly QueryDeclaration[] {
  // A frozen COPY: the array the module appends to must not be reachable from a
  // caller, or the evidence check 2 reads could be edited by the code it judges.
  return Object.freeze([...order]);
}

/**
 * Fold `registeredSites()` into the shape preflight check 2 consumes:
 * role → relation → the union of privileges every call site for that role
 * declares on that relation.
 *
 * Output: nested read-only maps. Empty inner sets are impossible (see
 * `registerQuery`'s empty-privileges refusal), so a relation present in the map
 * always carries at least one privilege to test.
 *
 * This is the "required" half of check 2 only. The denylist half is a fixed set
 * of conditions (spec §7 check 2) and does not come from here — nothing a call
 * site declares can ever add to or subtract from the denylist.
 *
 * Serves spec §10 W2 "Denylist: runtime role with `rm_owner` membership, object
 * ownership, or DELETE on an append-only table fails preflight" by supplying
 * the required-privileges side that failure is reported against.
 */
export function requiredPrivileges(): ReadonlyMap<RmRole, ReadonlyMap<string, ReadonlySet<TablePrivilege>>> {
  const byRole = new Map<RmRole, Map<string, Set<TablePrivilege>>>();
  for (const declaration of order) {
    let byObject = byRole.get(declaration.role);
    if (!byObject) {
      byObject = new Map<string, Set<TablePrivilege>>();
      byRole.set(declaration.role, byObject);
    }
    let privileges = byObject.get(declaration.object);
    if (!privileges) {
      privileges = new Set<TablePrivilege>();
      byObject.set(declaration.object, privileges);
    }
    // A UNION, never last-writer-wins: the site that only reads and the site
    // that writes are both real requirements on the same relation.
    for (const privilege of declaration.privileges) privileges.add(privilege);
  }
  return byRole;
}
