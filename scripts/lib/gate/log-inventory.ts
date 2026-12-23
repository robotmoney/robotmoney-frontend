// The log inventory both gates build and grade (twin:gate, prod:gate).
//
// WHY DEFAULT-DENY. The first twin gate failed only on a fixed list of known-bad
// patterns. On 2026-09-25 production had been logging hundreds of
// "cannot execute UPDATE in a read-only transaction", "No space left on device"
// and "socket connection was closed" lines for a day, and none of them was on the
// list, so nothing would have failed until someone read the logs by hand. Here
// EVERY error-like line is grouped, and every group must match a committed
// classification (log-classifications.json) that says what it is and why it is
// acceptable. A group that matches nothing FAILS: a new failure mode cannot pass
// a gate unnoticed; it can only be added to the file with a written reason.
//
// Pure: no IO. io.ts reads the logs, the gates call these.

export type Level = "ERROR" | "WARN";

/** One raw log line; `ts` is the docker/driver timestamp when there is one. */
export interface RawLine {
  ts: string | null;
  text: string;
}

export interface InventoryGroup {
  source: string;
  level: Level;
  /** The normalised message: ids, numbers and timestamps collapsed. */
  key: string;
  count: number;
  first: string | null;
  last: string | null;
  /** One real line from the group, for a human and for rule matching. */
  sample: string;
}

/**
 * - expected: the system working as designed (a guard probe being refused, a
 *   success line that happens to contain an error word).
 * - external: a third party misbehaving, already degraded around in code.
 * - fragment: a continuation line of a multi-line error (stack frame, postgres
 *   field); the headline line is classified on its own.
 * - known-issue: a real defect, named by issue/decision. Allowed in a BASELINE
 *   (it is what the release fixes); fails after the release unless the rule
 *   says `tolerateAfterRelease` with a reason.
 */
export type RuleClass = "expected" | "external" | "fragment" | "known-issue";

export interface ClassificationRule {
  id: string;
  /** Case-insensitive regex, tried against the raw sample and the normalised key. */
  match: string;
  /** Optional regex on the source name (container or `driver:<file>`). */
  source?: string;
  class: RuleClass;
  reason: string;
  /** Issue, decision or runbook id the known issue is tracked under (never a version). */
  issue?: string;
  /** known-issue only: the release that fixed it, as a plain semver version (e.g. "0.5.2"). */
  fixedIn?: string;
  /** known-issue only: still acceptable after the release, and why. */
  tolerateAfterRelease?: string;
  /**
   * external only (issue 1907): the rule holds only while this source has a
   * succeeded acquisition in the last SOURCE_FETCH_MAX_AGE_HOURS. Without the
   * check a rule on the failure line alone would hide a dead source.
   */
  sourceFetch?: SourceFetchId;
}

/** One source of the acquisition ledger, as `source_acquisitions` names it. */
export interface SourceFetchId {
  provider: string;
  cacheIdentity: string;
}

/** A source's newest succeeded acquisition, as sourceFetchesSql reads it. */
export interface SourceFetchRow {
  provider: string;
  cache_identity: string;
  last_success: string;
  age_hours: number;
}

/** Eight scheduled analytics runs, one every three hours. */
export const SOURCE_FETCH_MAX_AGE_HOURS = 24;

export interface ClassifiedGroup extends InventoryGroup {
  rule: ClassificationRule | null;
}

const ERROR_WORDS =
  /\b(error|errors|exception|fatal|panic|fail|failed|failure|fails|dead|refus(ed|ing)|denied|timeout|timed out|unhealthy|stale|cannot|could not|unable|invalid|rejected|abort(ed)?|crash(ed)?|killed|oom)\b/i;
const WARN_WORDS = /\b(warn|warning|deprecat(ed|ion)|degraded|retry|retrying|throttled|429|fallback)\b/i;

/** ERROR, WARN, or null for a line that is neither. */
export function lineLevel(text: string): Level | null {
  if (ERROR_WORDS.test(text)) return "ERROR";
  if (WARN_WORDS.test(text)) return "WARN";
  return null;
}

/** Collapse ids, numbers and timestamps so repeats of one message count as one. */
export function normalizeLogLine(line: string, max = 240): string {
  return line
    .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?/g, "<ts>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/0x[0-9a-f]{6,}/gi, "<hex>")
    .replace(/\d+(\.\d+)?/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * PURE. A Caddy JSON access line (website-server, issue 1627) reduced to the fields a rule reads:
 * level, ts, logger, msg, the request's method, host and uri, and the status. Its status sits
 * after the client's headers, past the 400-character sample, so without this a rule could not
 * tell a 503 from a 502 (issue 1754). JSON.stringify escapes every client value, so a client's
 * words cannot supply a field. `status` joins the group key after normalisation, which turns every
 * number into <n>, so a 502 never shares a 503's group. Any other line is null.
 */
export function caddyAccessProjection(text: string): { text: string; status: string } | null {
  const t = text.trim();
  if (!t.startsWith('{"level":') || !t.includes('"msg":"handled request"')) return null;
  let d: { level?: unknown; ts?: unknown; logger?: unknown; msg?: unknown; status?: unknown; request?: { method?: unknown; host?: unknown; uri?: unknown } };
  try { d = JSON.parse(t); } catch { return null; }
  if (typeof d.logger !== "string" || !d.logger.startsWith("http.log.access") || d.msg !== "handled request") return null;
  const r = d.request ?? {};
  return { text: JSON.stringify({ level: d.level, ts: d.ts, logger: d.logger, msg: d.msg, request: { method: r.method, host: r.host, uri: r.uri }, status: d.status }), status: String(d.status) };
}

/**
 * PURE. Caddy's `aborting with incomplete response` line (issue 1890) reduced to level, ts, logger,
 * msg, the request's method, host and uri, and the error. In the raw line the uri sits past the
 * 240-character group key and the error past the 400-character sample. `id` joins the group key
 * raw, so lines with a different uri or error never share a group. Any other line is null.
 */
export function caddyAbortProjection(text: string): { text: string; id: string } | null {
  const t = text.trim();
  if (!t.startsWith('{"level":') || !t.includes('"msg":"aborting with incomplete response"')) return null;
  let d: { level?: unknown; ts?: unknown; logger?: unknown; msg?: unknown; error?: unknown; request?: { method?: unknown; host?: unknown; uri?: unknown } };
  try { d = JSON.parse(t); } catch { return null; }
  if (d.logger !== "http.handlers.reverse_proxy" || d.msg !== "aborting with incomplete response") return null;
  const r = d.request ?? {};
  return {
    text: JSON.stringify({ level: d.level, ts: d.ts, logger: d.logger, msg: d.msg, request: { method: r.method, host: r.host, uri: r.uri }, error: d.error }),
    id: JSON.stringify([r.method, r.host, r.uri, d.error]),
  };
}

/** A judge refusal's HTTP status, which normalisation turns into <n>: a 503 must not share a 429's group (issue 1890). */
const JUDGE_REFUSAL_STATUS = /^\[judge:[^\]]+\] \{"kind":"refused",.*?"reason":"model_unavailable:(\d+)"/;

/**
 * A request-pool refusal (issue 1907). The `held by <route> x<n>, …;` after the gate says who held the pool, not what
 * failed, so it is dropped before a rule reads the line. A route holds no space, so the list ends at its last `x<n>;`.
 */
const POOL_REFUSAL = /^(api error \(\d+ \S+\) db_saturated gate=request:)(?: held by \S+ x\d+(?:, \S+ x\d+)*;(?=\s|$))?/;

/** A participant's give-up counts, which normalisation turns into <n>: five failed attempts must not share a gate refusal's group (issue 1976). */
const GAVE_UP = /^\[(?:agent|judge):[^\]]+\] gave up on \S+ after (\d+ [^:]*):/;

/**
 * An api error line up to the end of its error code (issue 1971): `api error (<status> <path>)`, then the code
 * backend/src/api/db-failure.ts prints, when it prints one. This part goes into the group key uncut and as logged: a path
 * holds no space, and two paths or two codes are never one group, however long the path is.
 */
const API_ERROR = /^api error \(\d+ \S+\)(?: db_saturated gate=\S+:(?=\s|$)| \w+:(?=\s|$)|:(?=\s|$))?/;

/** PURE. The text a line is graded on, and its group key. */
function graded(raw: string): { text: string; key: string } {
  const access = caddyAccessProjection(raw);
  if (access) return { text: access.text, key: `${normalizeLogLine(access.text)} [status ${access.status}]` };
  const abort = caddyAbortProjection(raw);
  if (abort) return { text: abort.text, key: `${normalizeLogLine(abort.text)} ${abort.id}` };
  const refusal = POOL_REFUSAL.exec(raw.trim());
  if (refusal) {
    const rest = raw.trim().slice(refusal[0].length);
    // The path stays as logged: normalising or cutting it could put two paths in one group.
    return { text: refusal[1] + rest, key: `${refusal[1]} ${normalizeLogLine(rest)}` };
  }
  const gaveUp = GAVE_UP.exec(raw.trim())?.[1];
  if (gaveUp) return { text: raw, key: `${normalizeLogLine(raw)} [after ${gaveUp}]` };
  const apiError = API_ERROR.exec(raw.trim())?.[0];
  if (apiError) return { text: raw, key: `${apiError} ${normalizeLogLine(raw.trim().slice(apiError.length))}`.trimEnd() };
  const status = JUDGE_REFUSAL_STATUS.exec(raw.trim())?.[1];
  // The whole refusal: a long judge name would push the end of the provider's message past the cut.
  return { text: raw, key: status ? `${normalizeLogLine(raw, Infinity)} [status ${status}]` : normalizeLogLine(raw) };
}

/** PURE. A key cut for a report. A long api error keeps its code: the path loses its middle, not the line its end. */
function shownKey(key: string, max: number): string {
  if (key.length <= max) return key;
  return key.replace(/^(api error \(\d+ )(\S{60})\S+(\S{20}\)(?=\s|:|$))/, "$1$2…$3").slice(0, max);
}

/** PURE. Group one source's error- and warning-like lines. */
export function inventory(source: string, lines: readonly RawLine[]): InventoryGroup[] {
  const groups = new Map<string, InventoryGroup>();
  for (const { ts, text: raw } of lines) {
    const level = lineLevel(raw);
    if (!level) continue;
    const { text, key } = graded(raw);
    const id = `${level}\u0001${key}`;
    const g = groups.get(id);
    if (g) {
      g.count++;
      if (ts) g.last = ts;
    } else {
      groups.set(id, { source, level, key, count: 1, first: ts, last: ts, sample: text.trim().slice(0, 400) });
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

const CLASSES: readonly RuleClass[] = ["expected", "external", "fragment", "known-issue"];
const SEMVER = /^\d+\.\d+\.\d+$/;

/** Validate a parsed classification file; throws naming the first bad rule. */
export function validateRules(raw: unknown): ClassificationRule[] {
  if (!Array.isArray(raw)) throw new Error("log classifications must be a JSON array of rules");
  const seen = new Set<string>();
  return raw.map((r, i) => {
    const rule = r as ClassificationRule;
    const where = `rule #${i + 1}${rule?.id ? ` (${rule.id})` : ""}`;
    if (!rule || typeof rule.id !== "string" || !rule.id) throw new Error(`${where}: missing id`);
    if (seen.has(rule.id)) throw new Error(`${where}: duplicate id`);
    seen.add(rule.id);
    if (typeof rule.match !== "string" || !rule.match) throw new Error(`${where}: missing match`);
    new RegExp(rule.match, "i");
    if (rule.source !== undefined) new RegExp(rule.source, "i");
    if (!CLASSES.includes(rule.class)) throw new Error(`${where}: class must be one of ${CLASSES.join(", ")}`);
    if (typeof rule.reason !== "string" || rule.reason.trim().length < 10) throw new Error(`${where}: a reason of at least 10 characters is required`);
    if (rule.class === "known-issue" && !rule.issue) throw new Error(`${where}: a known-issue must name its issue`);
    if (rule.fixedIn !== undefined && !SEMVER.test(rule.fixedIn)) throw new Error(`${where}: fixedIn must be a plain semver version like "0.5.2", got "${rule.fixedIn}"`);
    if (rule.issue !== undefined && /^v?\d+\.\d+\.\d+/.test(rule.issue)) throw new Error(`${where}: issue names the issue, not a version; put the version in fixedIn`);
    if (rule.sourceFetch !== undefined) {
      if (rule.class !== "external") throw new Error(`${where}: sourceFetch is for an external rule`);
      if (!rule.sourceFetch?.provider || !rule.sourceFetch.cacheIdentity) throw new Error(`${where}: sourceFetch needs a provider and a cacheIdentity`);
    }
    return rule;
  });
}

/** PURE. Attach the first matching rule to each group (or null). */
export function classify(groups: readonly InventoryGroup[], rules: readonly ClassificationRule[]): ClassifiedGroup[] {
  const compiled = rules.map((r) => ({ r, m: new RegExp(r.match, "i"), s: r.source ? new RegExp(r.source, "i") : null }));
  return groups.map((g) => {
    const hit = compiled.find(({ m, s }) => (!s || s.test(g.source)) && (m.test(g.sample) || m.test(g.key)));
    return { ...g, rule: hit ? hit.r : null };
  });
}

/**
 * PURE. The newest succeeded acquisition of each source, and its age by the
 * database's clock. A newer failed acquisition does not count; a source that
 * never succeeded has no row.
 */
export function sourceFetchesSql(sources: readonly SourceFetchId[]): string {
  const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
  return `SELECT a.provider, a.cache_identity, max(e.knowledge_time)::text AS last_success,
            (extract(epoch FROM now() - max(e.knowledge_time)) / 3600)::float8 AS age_hours
       FROM source_acquisitions a
       JOIN source_acquisition_events e ON e.acquisition_id = a.id AND e.event_type = 'succeeded'
      WHERE (a.provider, a.cache_identity) IN (${sources.map((s) => `(${lit(s.provider)}, ${lit(s.cacheIdentity)})`).join(", ")})
      GROUP BY a.provider, a.cache_identity`;
}

/** The acquisitions the groups' rules depend on, read through `query`; no query when no such line was logged. */
export function readSourceFetches(groups: readonly ClassifiedGroup[], query: (sql: string) => SourceFetchRow[]): SourceFetchRow[] {
  const sources = groups.flatMap((g) => (g.rule?.sourceFetch ? [g.rule.sourceFetch] : []));
  return sources.length ? query(sourceFetchesSql(sources)) : [];
}

/** PURE. Why a rule's source is not proven alive, or null when it fetched recently enough. */
function sourceFetchProblem(source: SourceFetchId, fetches: readonly SourceFetchRow[]): string | null {
  const name = `${source.provider} ${source.cacheIdentity}`;
  const row = fetches.find((f) => f.provider === source.provider && f.cache_identity === source.cacheIdentity);
  if (!row) return `source ${name} has no successful fetch on record`;
  if (row.age_hours <= SOURCE_FETCH_MAX_AGE_HOURS) return null;
  return `source ${name} last fetched successfully at ${row.last_success}, ${row.age_hours.toFixed(1)} h ago (limit ${SOURCE_FETCH_MAX_AGE_HOURS} h)`;
}

export type InventoryMode = "baseline" | "post-release";

export interface InventoryVerdict {
  failures: string[];
  warnings: string[];
  unclassifiedErrors: number;
}

/**
 * PURE. Grade a classified inventory.
 *
 * - An unclassified ERROR group fails, in every mode.
 * - An unclassified WARN group is a warning: listed, never silently dropped.
 * - A known-issue group is a warning in a baseline (the release is what fixes
 *   it) and a failure after the release, unless its rule tolerates it with a
 *   written reason.
 * - An external group whose rule names a source (`sourceFetch`) fails, in every
 *   mode, unless that source fetched successfully in the last 24 hours.
 */
export function inventoryVerdict(
  groups: readonly ClassifiedGroup[],
  mode: InventoryMode,
  /**
   * The release being graded, as its semver version or tag ("0.5.2" or
   * "v0.5.2"). When given, a known issue fails after the release only if its
   * rule's `fixedIn` is this release or an earlier one. A known issue no release
   * has fixed is reported as a warning. Without it, every known issue fails after
   * the release (the twin gate's behaviour).
   */
  releaseTag?: string,
  /** The rows readSourceFetches read. A rule that needs a source missing here fails. */
  sourceFetches: readonly SourceFetchRow[] = [],
): InventoryVerdict {
  const failures: string[] = [];
  const warnings: string[] = [];
  let unclassifiedErrors = 0;
  for (const g of groups) {
    const where = `${g.source}: ×${g.count} "${shownKey(g.key, 160)}"`;
    if (!g.rule) {
      if (g.level === "ERROR") {
        unclassifiedErrors++;
        failures.push(`unclassified error — ${where}`);
      } else warnings.push(`unclassified warning — ${where}`);
      continue;
    }
    if (g.rule.sourceFetch) {
      const problem = sourceFetchProblem(g.rule.sourceFetch, sourceFetches);
      if (problem) failures.push(`${problem} (${g.rule.id}) — ${where}`);
    }
    if (g.rule.class !== "known-issue") continue;
    const label = `known issue ${g.rule.id} (${g.rule.issue}${g.rule.fixedIn ? `, fixed in ${g.rule.fixedIn}` : ""})`;
    const fixedByThisRelease = releaseTag === undefined || (g.rule.fixedIn !== undefined && fixedInOrBefore(g.rule.fixedIn, releaseTag));
    if (mode === "baseline" || g.rule.tolerateAfterRelease) warnings.push(`${label} — ${where}`);
    else if (!fixedByThisRelease) warnings.push(`${label}, not fixed by ${releaseTag} or earlier — ${where}`);
    else failures.push(`${label} still present after the release that fixes it — ${where}`);
  }
  return { failures, warnings, unclassifiedErrors };
}

/** PURE. True when semver `fixedIn` ("0.5.1") is not later than the release ("0.5.2" or "v0.5.2"). */
export function fixedInOrBefore(fixedIn: string, release: string): boolean {
  const v = (x: string) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(x)?.slice(1, 4).map(Number) ?? null;
  const fixed = v(fixedIn);
  const rel = v(release);
  if (!fixed || !rel) return false;
  for (let i = 0; i < 3; i++) if (fixed[i] !== rel[i]) return fixed[i]! < rel[i]!;
  return true;
}

/** Markdown lines: the full inventory table, one row per group, every source. */
export function renderInventory(groups: readonly ClassifiedGroup[]): string[] {
  const out: string[] = [];
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/`/g, "'");
  const bySource = new Map<string, ClassifiedGroup[]>();
  for (const g of groups) bySource.set(g.source, [...(bySource.get(g.source) ?? []), g]);
  out.push(
    `${groups.length} distinct error/warning message(s) across ${bySource.size} source(s). ` +
      "Every ERROR group must match a committed classification (scripts/lib/gate/log-classifications.json) or the gate fails.",
    "",
    "| Source | Level | Count | First | Last | Classification | Message |",
    "|---|---|---|---|---|---|---|",
  );
  for (const [source, gs] of bySource) {
    for (const g of gs) {
      const cls = g.rule ? `${g.rule.class}: \`${g.rule.id}\`${g.rule.issue ? ` (${g.rule.issue})` : ""}` : "**UNCLASSIFIED**";
      out.push(`| \`${esc(source)}\` | ${g.level} | ${g.count} | ${g.first ?? "—"} | ${g.last ?? "—"} | ${cls} | \`${esc(shownKey(g.key, 180))}\` |`);
    }
  }
  return out;
}
