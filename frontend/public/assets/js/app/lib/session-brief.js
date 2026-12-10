// A session's regime reading and the brief it opened with.
//
// The fourth extraction, after session-summary, session-takes and
// allocation-framework. The session page and a subject profile draw the same
// review band from it: the signal (the reading as dots on one percentile
// axis) and what the swarm was handed (the brief, part by part). The session
// page feeds it that session's own reading and brief, a subject profile the
// most recent session's.
//
// A factory, because the reading is state.
import { bucketHue, bucketLabel } from "./session-summary.js";
import { citeTitle, isKnownPage } from "../seo.js";
import { compositeBand } from "./chart-theme.js";
import { subjectLabel } from "./allocation-subject.js";
import { api, ROUTES } from "./api.js";

// `helpers` belongs to the SURFACE, not to this module: regimeColor and
// regimeLabel are spread into both factories that spread this one, and so are
// the brief, subject and subjectNames the handover reads. A cast at the call
// site, and deliberately NOT a `get hx()` on the returned object — object
// spread EVALUATES a getter and copies its value, so `...sessionBrief()` would
// have frozen it to this module's own object, which has none of those on it.
/** @param {any} self */
const surface = (self) => /** @type {any} */ (self);

/** @param {any} v */
// A missing value is null, never 0: Number(null) is 0, which drew an absent
// reading as a dot at the bottom of the scale.
const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

// One shape out of three inputs: the API's camelCase session DTO, the static
// archive's snake_case file, and the brief's own `regime` object. They carry
// the same reading under three spellings, and every call site was picking one.
/** @param {any} raw */
export function normalizeRegime(raw) {
  if (!raw || typeof raw !== "object") return null;
  const pick = (/** @type {string} */ camel, /** @type {string} */ snake) =>
    num(raw[camel] !== undefined ? raw[camel] : raw[snake]);
  // Levels on the track (RM-211): the composite (the 1/n mean of the panel
  // indices) and each panel's index on their own 0 to 1 scale, as the regime
  // page reads them since #1663. `compositeRank` is the composite's rank since
  // inception, the series the label is cut on (v5, issue 1798); an older
  // reading has none, and its composite is the label series. The
  // percentiles a reading may also carry (`composite_percentile`, the panels'
  // `*_percentile`) rank a level against its last three years, and nothing on
  // the site draws them. A session's stored reading carries no panel index
  // today, so its panels come through as labels only.
  const out = {
    composite: pick("composite", "composite"),
    compositeRank: pick("compositeRank", "composite_rank"),
    regime: String(raw.regime || ""),
    macro: pick("macroIndex", "macro_index"),
    onchain: pick("onchainIndex", "onchain_index"),
    factor: pick("factorIndex", "factor_index"),
    macroRegime: String(raw.macroRegime || raw.macro_regime || ""),
    onchainRegime: String(raw.onchainRegime || raw.onchain_regime || ""),
    factorRegime: String(raw.factorRegime || raw.factor_regime || ""),
    history: Array.isArray(raw.history) ? raw.history : [],
    // The reading's own risk cuts, when it carries them. Prod's regime data
    // has bucketThresholds: null today (#964), so the latest review draws no
    // zones rather than hard-coding 0.33 / 0.67 in their place.
    cuts: (() => {
      const c = raw.bucketThresholds || raw.bucket_thresholds;
      return c && num(c.risk_off) !== null && num(c.risk_on) !== null
        ? { riskOff: /** @type {number} */ (num(c.risk_off)), riskOn: /** @type {number} */ (num(c.risk_on)) }
        : null;
    })(),
  };
  return out.composite === null && !out.regime ? null : out;
}

// From v0.10.0 (#1709) the composite averages all three panels, a third each.
// The first session on it opened on 21 Nov 2026; one before averaged macro
// and on-chain only. A session's regime record does not say which.
export const FACTOR_IN_FROM = "2026-11-21";

// Whether a session's reading averages equity factor into its composite, one
// rule for the session and the take pages: a v0 reading always did, a ranked
// (v5) reading always does, and otherwise the session's date decides.
/** @param {{ v0?: boolean, rank?: number | null, date?: unknown }} [reading] */
export function factorIn({ v0 = false, rank = null, date = "" } = {}) {
  return Boolean(v0) || (rank !== null && rank !== undefined) || String(date || "").slice(0, 10) >= FACTOR_IN_FROM;
}

// The day's regime as the regime page serves it (David, 8 Dec 2026). A
// session's brief and its record each kept the method of their day (Dec 2's
// brief read Neutral on v4; its record and /regime read Risk-off), and the
// served history was restated once on v5 (#1792), so the session and take
// pages read the day from the series /regime draws. null when that series
// has no row for the day, or does not answer within `waitMs`: the page then
// falls back to the session's own reading. `since` is the earliest day the
// read must reach back to, when the day itself is not known yet.
/** @type {Map<number, Promise<any>>} */
const servedAsks = new Map();
/** @param {unknown} day @param {{ since?: unknown, waitMs?: number }} [opts] */
export async function servedRegimeOn(day, { since = day, waitMs = 2500 } = {}) {
  const d = String(day || "").slice(0, 10);
  const from = String(since || d).slice(0, 10);
  const ok = (/** @type {string} */ s) => /^\d{4}-\d{2}-\d{2}$/.test(s);
  if (!ok(d) || !ok(from)) return null;
  const days = Math.ceil((Date.now() - Date.parse(`${from}T00:00:00Z`)) / 86400000);
  const range = Math.min(3650, Math.max(2, days + 2));
  let ask = servedAsks.get(range);
  if (!ask) {
    ask = api.get(ROUTES.dashboards.regimeSnapshots, { range: String(range) }).catch(() => null);
    servedAsks.set(range, ask);
  }
  const snap = await Promise.race([ask, new Promise((r) => setTimeout(() => r(null), waitMs))]);
  const rows = Array.isArray(snap?.history) ? snap.history : [];
  return rows.find((/** @type {any} */ r) => String(r?.date || "").slice(0, 10) === d && (r.regime || r.composite != null)) || null;
}

export function sessionBrief() {
  return {
    /** @type {any} */
    backdrop: null,
    backdropDate: "",
    // True when this reading's composite averages equity factor too. A
    // snapshot says so in its own `panels`; a session's record does not, so
    // factorIn() decides: v0, a rank, or the date (FACTOR_IN_FROM).
    backdropFactorIn: false,

    /** @param {any} summary @param {{date?: string, v0?: boolean, panels?: string[] | null}} opts */
    setBackdrop(summary, opts = {}) {
      this.backdrop = normalizeRegime(summary);
      this.backdropDate = opts.date || "";
      this.backdropFactorIn = Array.isArray(opts.panels) && opts.panels.length
        ? opts.panels.includes("factor")
        : factorIn({ v0: opts.v0, rank: this.backdrop?.compositeRank ?? null, date: opts.date });
      return this.backdrop;
    },

    // ── the latest review's signal (RM-121, RM-211) ──────────────────────
    // Dots on one 0 to 1 scale: the composite first, then each panel's index.
    // `v` is the level; a panel the reading has a label for but no level is a
    // row with `v` null, which a surface draws as its label alone.
    // Factor is drawn apart as context on a reading whose composite left it
    // out (a session before 21 Nov 2026), and as an input otherwise.
    // `regime` is the row's label; `dot` is the regime whose colour its dot
    // takes. A v5 reading (one with compositeRank) cuts its label on the rank,
    // so the composite's dot takes the band its own level sits in instead
    // (issue 1785, owner 2026-12-01). An older reading's label is cut on the
    // composite, so the two agree. A panel's dot is its own label.
    signalRows() {
      const b = this.backdrop;
      if (!b) return [];
      const at = (/** @type {number} */ v) => `${(Math.max(0, Math.min(1, v)) * 100).toFixed(1)}%`;
      const rows = [];
      if (b.composite !== null) {
        const dot = b.compositeRank !== null
          ? compositeBand(b.composite, b.cuts?.riskOff, b.cuts?.riskOn)
          : b.regime;
        rows.push({ key: "composite", label: "Composite", v: b.composite, regime: b.regime, dot, kind: "lead", at: at(b.composite),
          href: "/regime#composite",
          about: `${this.backdropFactorIn ? "Macro, on-chain and equity factor averaged." : "Macro and on-chain averaged."} ${b.compositeRank !== null ? "Its rank since 2018, cut at the regime's thresholds, sets the regime." : "Its cuts set the regime."}` });
      }
      /** @type {Record<string, string>} */
      const about = {
        macro: "Eight macro indicators: rates, credit spreads, the dollar, volatility.",
        onchain: "Ten on-chain indicators: DeFi TVL, stablecoins, activity, new DEX pools.",
        factor: this.backdropFactorIn
          ? "Eight equity factor signals, averaged into the composite."
          : "Eight equity factor signals, left out of this reading's composite.",
      };
      for (const [key, label] of [["macro", "Macro"], ["onchain", "On-chain"], ["factor", "Equity factor"]]) {
        const v = b[key];
        const regime = b[`${key}Regime`];
        if (v === null && !regime) continue;
        const kind = key === "factor" && !this.backdropFactorIn ? "context" : "input";
        rows.push({ key, label, v, regime, dot: regime, kind, at: v === null ? "" : at(v), href: `/regime#panel-${key}`, about: about[key] });
      }
      return rows;
    },
    // Zones only from the reading's own cuts; none today. A reading with a
    // rank is cut on the rank, not on the composite this track draws, so it
    // gets no zones.
    signalZones() {
      const c = this.backdrop?.compositeRank === null ? this.backdrop?.cuts : null;
      if (!c) return [];
      const at = (/** @type {number} */ p) => `${(p * 100).toFixed(1)}%`;
      return [
        { key: "risk_off", label: "risk-off", from: 0, to: c.riskOff },
        { key: "neutral", label: "neutral", from: c.riskOff, to: c.riskOn },
        { key: "risk_on", label: "risk-on", from: c.riskOn, to: 1 },
      ].map((z) => ({ ...z, left: at(z.from), width: at(z.to - z.from) }));
    },
    signalCuts() {
      const c = this.backdrop?.compositeRank === null ? this.backdrop?.cuts : null;
      return c ? [`${(c.riskOff * 100).toFixed(1)}%`, `${(c.riskOn * 100).toFixed(1)}%`] : [];
    },

    // ── what the swarm was handed ────────────────────────────────────────
    // The session's brief, part by part. A part renders only if the brief
    // contains it: the live brief and the v0 archive brief have different
    // shapes. The subject page feeds it the latest session's brief, the session
    // page its own, and both draw it with the same markup.
    handoverParts() {
      const self = surface(this);
      const b = self.brief?.body || self.brief;
      if (!b || typeof b !== "object") return [];
      const txt = (/** @type {unknown} */ v) => (typeof v === "string" ? v.trim() : "");
      // A pill is text, or text with an href when the site has a page there.
      const pills = (/** @type {string} */ key, /** @type {Array<string | {text: string, href?: string}>} */ list) =>
        list
          .map((x) => (typeof x === "string" ? { text: x, href: "" } : { text: x.text, href: x.href || "" }))
          .filter((x) => x.text)
          .map((x, i) => ({ key: `${key}-${i}`, text: x.text, href: x.href && isKnownPage(x.href) ? x.href : "" }));
      const day = (/** @type {unknown} */ v) => {
        const d = new Date(`${String(v || "").slice(0, 10)}T00:00:00Z`);
        // "Nov 28", the site's one date form, month first (David, 4 Dec).
        // Spelled here, not by a locale, so every page writes it alike.
        const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        return Number.isNaN(d.getTime()) ? "" : `${mon[d.getUTCMonth()]} ${d.getUTCDate()}`;
      };
      const human = (/** @type {unknown} */ k) => {
        const t = String(k || "").replace(/[_-]+/g, " ").trim();
        return t ? t[0].toUpperCase() + t.slice(1) : "";
      };
      const parts = [];
      const inst = txt(b.prompt?.user);
      if (inst) parts.push({ key: "instruction", label: "Instruction", quote: inst });
      // No regime part: the session page states the reading once, in its facts
      // row and its market context, and this list sits in the same page.
      // The weights in force when the session opened, drawn as the targets
      // card draws the weights in force now, each sleeve in its published hue.
      const buckets = b.allocation?.buckets;
      if (Array.isArray(buckets) && buckets.length) {
        const bars = buckets.map((/** @type {any} */ x, /** @type {number} */ i) => {
          const w = Number(x?.target_weight ?? x?.targetWeight);
          if (!x?.name || !Number.isFinite(w)) return null;
          return { key: `targets-${i}`, label: bucketLabel(x.name || x.id), pct: Math.round(w * 100), hue: bucketHue(x.id || x.name, i) };
        }).filter(Boolean);
        // "Model portfolio targets", not "Targets": every v0 brief carried the
        // allocation framework's weights, and on Woon's or the treasury's page a
        // bare "Targets" read as that subject's own.
        if (bars.length) parts.push({ key: "targets", label: "Model portfolio targets", bars });
      }
      const signals = b.researchSignals || b.research_signals;
      const articles = b.research?.articles;
      if (Array.isArray(signals) && signals.length) {
        // Each signal has a reader page at /research/<key> when the site
        // publishes one; the brief's own href is the JSON route, not a page.
        parts.push({ key: "research", label: "Research signals", links: pills("research", signals.map((/** @type {any} */ x) => {
          const k = String(x?.signalKey || x?.signal_key || "");
          const href = k ? `/research/${encodeURIComponent(k)}` : "";
          // The page's own name when there is a page ("Late-Cycle Signals"),
          // the key humanised when there is not.
          const title = href ? citeTitle(href) : "";
          return { text: title || human(k), href };
        })) });
      } else if (Array.isArray(articles) && articles.length) {
        // v0's articles went into one member's prompt, not the swarm's: the
        // brief's own note says "research is Athena's context".
        // Which member's prompt the articles went into is an internal routing
        // detail, so the part is "Research" either way.
        parts.push({ key: "research", label: "Research", links: pills("research", articles.map((/** @type {any} */ x) => ({ text: txt(x?.title), href: txt(x?.slug) }))) });
      }
      const recent = b.recentSessions || b.recent_sessions;
      if (Array.isArray(recent) && recent.length) {
        // Each ref links to its session by the dated address, which resolves
        // for live sessions and archived ones alike. The live brief names the
        // subject on every ref (they span subjects); the archive brief's refs
        // are this subject's own and carry no subject at all.
        const own = b.subject_id || b.subjectId || self.subject?.id || "";
        /** @type {Record<string, string>} */
        const names = self.subjectNames || {};
        // Two sessions on one subject and day read identically and reach the
        // same dated address (the day's latest), so the second pill adds
        // nothing until refs carry their own ids (#965).
        const seen = new Set();
        const refs = recent.map((/** @type {any} */ x) => {
          const sid = x?.subject_id || x?.subjectId;
          const d = day(x?.date);
          const date = String(x?.date || "").slice(0, 10);
          const href = d && (sid || own) ? `/swarm/${date}/${encodeURIComponent(sid || own)}` : "";
          // A ref to this session's own subject is its date alone; another
          // subject's names it.
          return { text: sid && sid !== own ? `${d} · ${subjectLabel(sid, names[sid])}` : d, href };
        }).filter((r) => {
          const k = `${r.text}|${r.href}`;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
        parts.push({ key: "recent", label: "Recent sessions", pills: pills("recent", refs) });
      }
      const rawNotes = b.subject?.structuralNotes ?? b.subject?.structural_notes;
      const notes = (Array.isArray(rawNotes) ? rawNotes : rawNotes ? [rawNotes] : []).map(txt).filter(Boolean);
      if (notes.length) parts.push({ key: "notes", label: "Operator notes", list: notes.map((text, i) => ({ key: `n-${i}`, text })) });
      const schema = b.takeSchema && typeof b.takeSchema === "object" ? Object.keys(b.takeSchema) : [];
      if (schema.length) {
        /** @type {Record<string, string>} */
        const said = { body: "written view", stance: "stance", confidence: "confidence", weights: "target weights", cites: "cites" };
        // An optional field is asked for as optional: every live schema marks
        // weights optional, on subjects whose sessions publish none.
        const optional = (/** @type {string} */ k) => Boolean(b.takeSchema[k] && typeof b.takeSchema[k] === "object" && b.takeSchema[k].optional);
        parts.push({ key: "returns", label: "Asked to return", pills: pills("returns", schema.map((k) => `${said[k] || human(k)}${optional(k) ? " (optional)" : ""}`)) });
      }
      return parts;
    },
  };
}
