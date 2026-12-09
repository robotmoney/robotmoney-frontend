// The public subject page (/swarm/subjects/:id), RM-224: one template for every
// portfolio the swarm reviews (a treasury, an agent's treasury, the vault).
// Profile and wallets, the holdings and how they moved, the latest session
// with each analyst's signed view, and every session after it.
//
// robotmoney-allocation is not drawn here: it has its own view
// (views/subject-allocation.js).
import { partHelpers } from "../../lib/parts.js";
import { sessionWhen } from "../../lib/session-when.js";
import { api, ROUTES, path } from "../../lib/api.js";
import { assetDot } from "./shared.js";
import { SERIES } from "../../lib/chart-theme.js";
import { sessionTakes } from "../../lib/session-takes.js";
import { sessionSummary, bucketHue, RETIRED_BUCKETS } from "../../lib/session-summary.js";
import * as weightChange from "../../lib/weight-change.js";
import { RANGES, inRange, rangeAdds } from "../../lib/timeframe.js";
import { nearestReading, shareChartSvg, shareChartTicks, shareChartXs } from "../../lib/share-chart.js";
import { STANCE_COLORS, stanceColor } from "../../lib/stance.js";
import { ADVICE_TIP, NO_JUDGEMENT_TIP, adviceCall, analystAbsent, analystCount, analystSeats, isJudge, judgeHref, judgeName, loadRoster, seatsToFile } from "../../lib/judgements.js";
import { VAULT_SUBJECT_ID } from "../../lib/allocation-subject.js";
import { SIGNED_VIEWS_SHARE_TIP } from "../../lib/column-tips.js";
import { watchFold } from "../../lib/fold.js";
import { vaultModel, flowReadable } from "./robotmoney-vault.js";
import { HISTORY_PATH, readHistory } from "../../lib/vault-history.js";
import { isLiveState } from "../../lib/session-phase.js";
import { operatorName } from "../../lib/operator.js";
import { timeLeft } from "../../lib/relative-time.js";
import {
  helpers, camelSubject, camelSession, camelTake, withoutFixtureReadings, loadArchiveSubject,
  loadArchiveSession, loadArchiveSnapshot, servesSubjectHistory, loadAllocationFramework,
} from "../static-views.js";

const OTHER_TOKEN = "other";
const OTHER_COLOR = "#4a5268";
// The hues a holding takes when its sleeve's is spoken for or it has none,
// contrast first (David, 5 Dec: Woon's chart was four greens, and two pairs
// of holdings shared one). Greens after, so the largest holdings separate;
// Beacon last, as warm is a point and should not fill a band; never grey,
// which is retired as a data colour.
const ASSET_HUES = [SERIES.violet, SERIES.sand, SERIES.gold, SERIES.emerald, SERIES.mint, SERIES.lime, SERIES.teal, SERIES.beacon];
// Gold tokens moved to the Gold sleeve (hard_assets) after the framework manifest was
// written; the manifest still files it under Real World Assets.
const SLEEVE_OVERRIDES = { GOLD: "hard_assets", PAXG: "hard_assets", XAUT: "hard_assets" };
// Holdings beyond this fold into "Other", in the ring and in the chart.
const TOP_N = 7;
// A reading older than this is not current: the page stops quoting it.
const CURRENT_MS = 2 * 86400000;
const HISTORY_PAGE = 12;
// The order a row of stance dots reads in, positive end first.
const STANCE_ORDER = ["bullish", "constructive", "neutral", "cautious", "bearish"];
// Our own subjects link to their product page instead of a homepage (RM-221).
const PRODUCT_PAGES = {
  "robotmoney-vault": { href: "/vault", label: "Robot Money Vault", lead: "Holdings, performance and deposits" },
  "robotmoney-treasury": { href: "/treasury", label: "Treasury", lead: "Holdings, buybacks and fees" },
};
// Our own subjects, by id. Their homepage field points at an old page.
const isHouseSubject = (/** @type {string} */ id) => /^robotmoney-/.test(String(id || ""));
// A session row with the take count the list serves beside it.
/** @param {any} r */
const rowOf = (r) => {
  const n = r?.takeCount ?? r?.take_count;
  return { ...camelSession(r), takeCount: n != null && Number.isFinite(Number(n)) ? Number(n) : null };
};
/** @param {string} k */
const stanceRank = (k) => (STANCE_ORDER.includes(k) ? STANCE_ORDER.indexOf(k) : STANCE_ORDER.length);

/** @param {unknown} v */
const ms = (v) => {
  const s = String(v ?? "");
  const t = Date.parse(s.includes("T") ? s : `${s.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(t) ? t : NaN;
};
/** @param {any} p */
const valueOf = (p) => {
  const n = Number(p?.value_usd ?? p?.valueUsd);
  return Number.isFinite(n) ? n : null;
};
/** @param {any} p */
const amountOf = (p) => {
  const n = Number(p?.balance ?? p?.amount);
  return p?.balance == null && p?.amount == null ? null : Number.isFinite(n) ? n : null;
};
/** @param {any} p */
const priceOf = (p) => {
  const n = Number(p?.price_usd ?? p?.priceUsd);
  return Number.isFinite(n) && n > 0 ? n : null;
};

async function fetchJson(/** @type {string} */ url) {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`${url} (${res.status})`);
  return res.json();
}

// A round axis top for a stacked value chart: 1, 2, 2.5 or 5 times a power of ten.
/** @param {number} v */
export function niceCeil(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

// Each holding on a reading, priced or not. A missing price is never a price
// of zero: the row keeps its amount and leaves the ring and the total. A
// holding with neither an amount nor a value is not held.
/** @param {any} snap */
export function holdingsOf(snap) {
  const rows = [];
  for (const p of snap?.positions || []) {
    const token = String(p?.token || p?.symbol || "").trim();
    if (!token) continue;
    const value = valueOf(p);
    const amount = amountOf(p);
    const price = priceOf(p);
    const priced = value != null && value > 0;
    if (!priced && !(amount != null && amount > 0)) continue;
    rows.push({ token, name: p?.name || "", chain: p?.chain || "", amount, price: priced ? price : null, value: priced ? value : null, priced });
  }
  return rows;
}

export function registerSubjectPage(/** @type {any} */ Alpine) {
  Alpine.data("subjectPage", () => ({
    ...helpers,
    ...sessionSummary,
    ...sessionTakes(),
    loading: true,
    error: "",
    missingPart() {
      const nf = !this.subject;
      return {
        crumbs: [{ label: "Swarm", href: "/swarm" }, { label: "Subject" }],
        title: nf ? "Subject not found" : `${this.subject.name} unavailable`,
        line: nf ? "No subject the swarm reviews is recorded at this address." : "Its sessions could not be loaded. Try again in a moment.",
        retry: () => this.retry(),
        acts: [{ label: "See the swarm", href: "/swarm" }],
      };
    },
    subject: /** @type {any} */ (null),
    // Genuine readings of the book, oldest first.
    snapshots: /** @type {any[]} */ ([]),
    // The public roster: names, lenses and who judged.
    members: /** @type {any[]} */ ([]),
    // Published sessions on screen, newest first. sessions[0] is the latest.
    sessions: /** @type {any[]} */ ([]),
    historyMode: "server",
    historyNext: /** @type {string | null} */ (null),
    historyAll: /** @type {any[]} */ ([]),
    historyDone: false,
    historyBusy: false,
    historyError: "",
    // The newest session when it is still collecting.
    collecting: /** @type {any} */ (null),
    nextSessionAt: /** @type {string | null} */ (null),
    // The latest published session's takes.
    latestTakes: /** @type {any[]} */ ([]),
    // The signed views filed so far in the session collecting, if one is.
    liveTakes: /** @type {any[]} */ ([]),
    // The history opens on the last month (David, 4 Dec); the chips widen it.
    range: "1m",
    focusTok: /** @type {string | null} */ (null),
    chartAt: /** @type {number | null} */ (null),
    copied: "",
    // The session row open in the history, and the one folding shut.
    openId: /** @type {string | null} */ (null),
    folding: /** @type {string | null} */ (null),
    // Set for one switch between open rows: the row left shuts without folding.
    skipFold: false,
    // The framework's token lists, for each asset's sleeve.
    framework: /** @type {any} */ (null),

    async init() {
      watchFold(this, "openId");
      this.loading = true;
      this.error = "";
      const id = decodeURIComponent(location.pathname.split("/").filter(Boolean).pop() || "");
      const routeAtEntry = location.pathname;
      try {
        // The route answers 200 with a null body for an unknown id, so the
        // checked-in manifest is read whenever the API has no subject.
        const fromApi = await api.get(path(ROUTES.swarm.subject, { id })).then(camelSubject).catch(() => null);
        this.subject = fromApi || await loadArchiveSubject(id).catch(() => null);
        if (!this.subject) throw new Error("not found");
        if (this.subject.name && location.pathname === routeAtEntry) {
          document.title = `${this.subject.name}: Robot Money Investment Swarm`;
        }
        const [snaps, roster, fw] = await Promise.all([
          this.isFramework() ? [] : this.loadBook(id),
          loadRoster().catch(() => []),
          loadAllocationFramework().catch(() => null),
          this.loadHistory(id),
          this.loadCollecting(id),
        ]);
        this.framework = fw;
        this.snapshots = snaps;
        this.members = roster;
        const [latestTakes, liveTakes] = await Promise.all([
          this.sessions[0] ? this.loadTakes(this.sessions[0]) : [],
          this.collecting ? this.loadTakes(this.collecting) : [],
        ]);
        this.latestTakes = latestTakes;
        this.liveTakes = liveTakes;
      } catch (_) {
        this.error = this.subject ? `${this.subject.name} could not be loaded.` : "Subject not found.";
      } finally {
        this.loading = false;
      }
    },
    retry() { this.subject = null; this.sessions = []; this.historyAll = []; this.init(); },

    // ── the book ───────────────────────────────────────────────────────────
    // The recorded readings, without the smoke fixture's baskets, or the
    // static archive's; then, where every declared wallet is one the site
    // values live, that valuation instead.
    async loadBook(/** @type {string} */ id) {
      // The shipped archive answers only when the API does not: an empty
      // answer is a subject with no reading yet.
      let list = null;
      try {
        const res = await api.get(path(ROUTES.swarm.subjectSnapshots, { id }));
        list = (Array.isArray(res) ? res : res?.snapshots || []).filter(Boolean);
      } catch (_) { /* the archive below */ }
      list = list ? withoutFixtureReadings(list) : await this.archiveSnapshots(id);
      list = list.slice().sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
      const live = this.isVault() ? await this.loadVaultBook() : await this.loadLiveWalletBook();
      return live || list;
    },
    // The vault's book from its own feed, the one /vault reads (David, 4 Dec:
    // one subject template, the vault's holdings as current as its product
    // page). Positions by token: the lending venues and the idle cash are
    // USDC. Null while the feed is off, and the contract readings stand.
    async loadVaultBook() {
      try {
        const health = await api.get(ROUTES.flow.health).catch(() => null);
        if (health?.enabled === false) return null;
        const r = await api.get(ROUTES.flow.vault);
        if (!flowReadable(r)) return null;
        const m = vaultModel(r.vault);
        if (m.nav == null) return null;
        const tokenOf = (/** @type {any} */ h) => (h.lending ? "USDC" : h.name);
        const wallets = this.subject.wallets;
        /** @param {Record<string, number>} byToken */
        const positions = (byToken) => Object.entries(byToken).filter(([, v]) => v > 0).map(([token, v]) => ({ token, chain: "base", value_usd: v }));
        // Today with amounts and prices: USDC at one dollar, a token at the
        // price the feed serves.
        /** @type {Record<string, { value: number, amount: number | null, price: number | null }>} */
        const now = {};
        const add = (/** @type {string} */ t, /** @type {number} */ value, /** @type {number | null} */ amount, /** @type {number | null} */ price) => {
          const o = now[t] || (now[t] = { value: 0, amount: 0, price });
          o.value += value;
          o.amount = o.amount != null && amount != null ? o.amount + amount : null;
        };
        for (const h of m.holdings) if (h.value != null) add(tokenOf(h), h.value, h.lending ? h.value : h.qty, h.lending ? 1 : h.price);
        if (m.idle) add("USDC", m.idle, m.idle, 1);
        const asOf = r.indexedThrough?.time || new Date().toISOString();
        const today = {
          date: String(asOf).slice(0, 10), at: asOf, totalValueUsd: m.nav, wallets,
          positions: Object.entries(now).filter(([, o]) => o.value > 0)
            .map(([token, o]) => ({ token, chain: "base", balance: o.amount, price_usd: o.price, value_usd: o.value })),
        };
        /** @type {Record<string, string>} */
        const byIndex = Object.fromEntries(m.holdings.map((h) => [String(h.index), tokenOf(h)]));
        const days = readHistory(await api.get(HISTORY_PATH).catch(() => null))
          .filter((d) => d.nav != null && d.weights && d.date !== today.date)
          .map((d) => {
            /** @type {Record<string, number>} */
            const by = {};
            for (const [k, bps] of Object.entries(/** @type {Record<string, number>} */ (d.weights))) {
              const t = k === "idle" ? "USDC" : byIndex[k];
              if (t) by[t] = (by[t] || 0) + (/** @type {number} */ (d.nav) * bps) / 10_000;
            }
            return { date: d.date, totalValueUsd: d.nav, positions: positions(by), wallets };
          });
        return [...days, today];
      } catch (_) {
        return null;
      }
    },
    async archiveSnapshots(/** @type {string} */ id) {
      try {
        const index = await fetchJson("/data/swarm/sessions/index.json");
        const dates = (index.sessions || []).filter((s) => (s.subjectId ?? s.subject_id) === id).map((s) => s.date).filter(Boolean);
        const snaps = await Promise.all([...new Set(dates)].map((d) => loadArchiveSnapshot(id, d)));
        return snaps.filter(Boolean);
      } catch (_) {
        return [];
      }
    },
    async loadLiveWalletBook() {
      const declared = (this.subject?.wallets || []).map((w) => String(w?.address || "").toLowerCase()).filter(Boolean);
      if (!declared.length) return null;
      try {
        const sleeves = await api.get(ROUTES.dashboards.walletSleeves);
        const valued = new Set((sleeves?.wallets || []).map((w) => String(w?.address || "").toLowerCase()));
        if (!declared.every((a) => valued.has(a))) return null;
        const wb = await api.get(ROUTES.dashboards.walletBalances);
        const total = Number(wb?.totalUsd);
        const asOf = String(wb?.asOf ?? "");
        if (!Number.isFinite(total) || !asOf) return null;
        const day = asOf.slice(0, 10);
        const wallets = this.subject.wallets;
        const days = (Array.isArray(wb.history) ? wb.history : [])
          .filter((r) => r?.date && Number.isFinite(Number(r?.totalUsd)) && String(r.date).slice(0, 10) !== day)
          .map((r) => ({
            date: String(r.date).slice(0, 10),
            totalValueUsd: Number(r.totalUsd),
            positions: Object.entries(r.byAsset || {}).filter(([, v]) => Number(v) > 0).map(([token, v]) => ({ token, chain: "base", value_usd: Number(v) })),
            wallets,
          }));
        const today = {
          date: day,
          at: asOf,
          totalValueUsd: total,
          positions: (Array.isArray(wb.holdings) ? wb.holdings : []).map((h) => ({
            token: h.symbol, chain: h.chain || "base", balance: h.amount, price_usd: h.priceUsd, value_usd: h.valueUsd,
          })),
          wallets,
        };
        return [...days, today].sort((a, b) => a.date.localeCompare(b.date));
      } catch (_) {
        return null;
      }
    },
    lastReading() { return this.snapshots[this.snapshots.length - 1] || null; },
    // A reading at most two days old. An older one is history, not holdings.
    holdingsCurrent() {
      const t = ms(this.lastReading()?.at || this.lastReading()?.date);
      return Number.isFinite(t) && Date.now() - t <= CURRENT_MS;
    },
    // A reading to show: today's, or the last one, dated (David, 4 Dec: the
    // portfolio as last read beats an empty frame).
    holdingsShown() { const s = this.holdingsState(); return s === "current" || s === "stale"; },
    // Which of the Holdings states the section draws.
    holdingsState() {
      if (!this.walletRows().length && !this.snapshots.length) return "nowallets";
      if (!this.snapshots.length) return "none";
      return this.holdingsCurrent() ? "current" : "stale";
    },
    holdingsFact() {
      const w = this.walletWord().toLowerCase();
      const st = this.holdingsState();
      if (st === "stale") return `The ${w}s were last read on ${this.lastReadLabel()}; these are the holdings then.`;
      if (st === "none") return `The ${w}s have not been read yet.`;
      if (st === "nowallets") return this.operatorDisplay() ? `${this.operatorDisplay()} has listed no ${w} for ${this.subject?.name}.` : `No ${w} is listed for ${this.subject?.name}.`;
      return "";
    },
    lastReadLabel() { return this.fmtDay(this.lastReading()?.date); },
    asOfLabel() {
      const r = this.lastReading();
      if (!r) return "";
      return r.at ? this.fmtStamp(r.at) : this.fmtDay(r.date);
    },
    holdingRows() {
      const rows = holdingsOf(this.lastReading());
      const total = rows.reduce((n, r) => n + (r.value || 0), 0);
      const colors = this.palette();
      return rows
        .map((r) => ({ ...r, share: r.priced && total > 0 ? /** @type {number} */ (r.value) / total : null, color: colors[r.token] || assetDot(r.token) }))
        .sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
    },
    unpriced() { return this.holdingRows().filter((r) => !r.priced); },
    pricedTotal() { return this.holdingRows().reduce((n, r) => n + (r.value || 0), 0); },
    // The live sleeve an asset belongs to, or null: the framework's token
    // lists, retired sleeves left out.
    sleeveOf(/** @type {string} */ token) {
      const t = String(token || "").toUpperCase();
      if (/** @type {Record<string, string>} */ (SLEEVE_OVERRIDES)[t]) return /** @type {Record<string, string>} */ (SLEEVE_OVERRIDES)[t];
      for (const b of this.framework?.buckets || []) {
        if (RETIRED_BUCKETS.includes(b.id)) continue;
        if ((b.tokens || []).includes(t)) return b.id;
      }
      return null;
    },
    // One hue per holding across the ring, the table and the chart, and no
    // two holdings share one. The largest asset in a sleeve wears the
    // sleeve's hue; the rest take, in order of size, the first hue nobody
    // wears and no sleeve here claims.
    palette() {
      // Ranked by each holding's largest value in any reading, the latest
      // included, so a band that fills the chart gets an early hue even when
      // it is small today, and a hue never changes with the chart's range.
      /** @type {Map<string, number>} */
      const peak = new Map();
      for (const snap of [...this.snapshots, this.lastReading()]) {
        for (const r of holdingsOf(snap)) peak.set(r.token, Math.max(peak.get(r.token) ?? 0, r.priced ? Number(r.value) || 0 : 0));
      }
      const tokens = [...peak.keys()].sort((a, b) => /** @type {number} */ (peak.get(b)) - /** @type {number} */ (peak.get(a)));
      /** @type {Record<string, string>} */
      const out = {};
      const used = new Set();
      const claimed = new Set(tokens.map((t) => this.sleeveOf(t)).filter(Boolean).map((b) => bucketHue(/** @type {string} */ (b))));
      for (const t of tokens) {
        const sleeve = this.sleeveOf(t);
        const own = sleeve ? bucketHue(sleeve) : "";
        const hue = own && !used.has(own) ? own
          : ASSET_HUES.find((h) => !used.has(h) && !claimed.has(h)) || ASSET_HUES.find((h) => !used.has(h)) || ASSET_HUES[used.size % ASSET_HUES.length];
        used.add(hue);
        out[t] = hue;
      }
      return out;
    },
    // The ring: the largest priced holdings, each at least 1% of the book; the
    // rest as Other. The table lists every holding.
    ringRows() {
      const priced = this.holdingRows().filter((r) => r.priced);
      const head = priced.filter((r, i) => i < TOP_N && (r.share || 0) >= 0.01);
      const tail = priced.filter((r) => !head.includes(r));
      const rows = head.map((r) => ({ token: r.token, label: r.token, share: r.share || 0, value: r.value, color: r.color }));
      if (tail.length) {
        const value = tail.reduce((n, r) => n + (r.value || 0), 0);
        rows.push({ token: OTHER_TOKEN, label: "Other", share: tail.reduce((n, r) => n + (r.share || 0), 0), value, color: OTHER_COLOR });
      }
      return rows;
    },
    ringSvg() {
      let at = 0;
      const arcs = this.ringRows().filter((r) => r.share > 0).map((r) => {
        const len = Math.max(0, r.share * 100);
        const arc = `<circle cx="21" cy="21" r="15.9155" fill="none" stroke="${r.color}" stroke-width="4" pathLength="100"`
          + ` stroke-dasharray="${len.toFixed(2)} ${(100 - len).toFixed(2)}" stroke-dashoffset="${(-at).toFixed(2)}" data-mark="series" data-token="${this.escapeHtml(r.token)}"/>`;
        at += len;
        return arc;
      }).join("");
      return `<svg class="sv__wdonut" viewBox="0 0 42 42" aria-hidden="true" focusable="false"><g transform="rotate(-90 21 21)">`
        + `<circle cx="21" cy="21" r="15.9155" fill="none" stroke="var(--color-border)" stroke-width="4"/>${arcs}</g></svg>`;
    },
    ringLabel() {
      const rows = this.ringRows().map((r) => `${r.label} ${this.fmtPct1(r.share)}`).join(", ");
      return `${this.subject?.name || ""} by holding: ${rows}`;
    },
    ringCenter() {
      const f = this.focusTok && this.ringRows().find((r) => r.token === this.focusTok);
      if (f) return { value: this.fmtPct1(f.share), label: f.label };
      return { value: this.fmtUsd(this.pricedTotal()), label: this.unpriced().length ? "Priced holdings" : this.valueWord() };
    },
    // The ring's arcs follow the holding in focus.
    syncRing(/** @type {HTMLElement} */ host) {
      for (const el of host.querySelectorAll("[data-token]")) {
        el.classList.toggle("is-muted", this.focusTok !== null && el.getAttribute("data-token") !== this.focusTok);
      }
    },
    ringOver(/** @type {any} */ ev) {
      const tok = ev?.target?.getAttribute?.("data-token");
      if (tok) this.focusTok = tok;
    },
    // A table row or legend entry for a folded holding focuses Other.
    focusOf(/** @type {string} */ token) {
      return this.ringRows().some((r) => r.token === token) ? token : OTHER_TOKEN;
    },
    isMuted(/** @type {string} */ token) { return this.focusTok !== null && this.focusOf(token) !== this.focusTok; },

    // ── the book over time ─────────────────────────────────────────────────
    // Each reading's priced value by holding, stacked to its total, in dollars.
    chartRows() { return inRange(this.snapshots.filter((s) => s?.date), this.range); },
    rangeChips() {
      const all = this.snapshots;
      if (all.length < 2) return [];
      const first = all[0].date;
      const end = all[all.length - 1].date;
      return RANGES.filter((r) => rangeAdds(r.key, end, first)).map((r) => ({ ...r, label: r.key === "all" ? "Since first reading" : r.label }));
    },
    setRange(/** @type {string} */ key) { this.range = key; this.chartAt = null; },
    totalOf(/** @type {any} */ snap) {
      const n = Number(snap?.totalValueUsd ?? snap?.total_value_usd);
      if (Number.isFinite(n) && n > 0) return n;
      return holdingsOf(snap).reduce((s, r) => s + (r.value || 0), 0);
    },
    // The tokens the chart gives a band, by value on the latest reading of the
    // range, any holding that never reaches 1% of a reading left in Other.
    chartTokensRaw() {
      const rows = inRange(this.snapshots.filter((s) => s?.date), this.range);
      if (rows.length < 2) return [];
      const last = holdingsOf(rows[rows.length - 1]).filter((r) => r.priced).sort((a, b) => (b.value || 0) - (a.value || 0)).map((r) => r.token);
      const seen = new Set(last);
      for (const snap of rows) for (const r of holdingsOf(snap)) if (r.priced && !seen.has(r.token)) { seen.add(r.token); last.push(r.token); }
      const share = (/** @type {any} */ snap, /** @type {string} */ t) => {
        const total = this.totalOf(snap);
        const hit = holdingsOf(snap).find((r) => r.token === t);
        return total > 0 && hit?.value ? hit.value / total : 0;
      };
      return last.filter((t) => rows.some((r) => share(r, t) >= 0.01)).slice(0, TOP_N);
    },
    chartModel() {
      const rows = this.chartRows();
      if (rows.length < 2) return null;
      const tokens = this.chartTokensRaw();
      const totals = rows.map((r) => this.totalOf(r));
      const max = niceCeil(Math.max(...totals, 0));
      if (!(Math.max(...totals) > 0)) return null;
      const colors = this.palette();
      const valuesBy = rows.map((snap) => {
        /** @type {Record<string, number>} */
        const out = {};
        for (const h of holdingsOf(snap)) if (h.priced) out[h.token] = (out[h.token] || 0) + /** @type {number} */ (h.value);
        return out;
      });
      const series = tokens.map((token) => ({
        token, label: token, color: colors[token] || assetDot(token), mark: "series",
        values: valuesBy.map((v) => v[token] || 0),
      }));
      const other = rows.map((_, i) => Math.max(0, totals[i] - series.reduce((n, b) => n + b.values[i], 0)));
      if (other.some((v, i) => v > totals[i] * 0.005)) series.push({ token: OTHER_TOKEN, label: "Other", color: OTHER_COLOR, mark: "", values: other });
      return {
        rows, totals, max, series,
        xs: shareChartXs(rows.map((r) => r.date)),
      };
    },
    chartSvg() {
      const m = this.chartModel();
      if (!m) return "";
      return shareChartSvg({ xs: m.xs, series: m.series.map((b) => ({ ...b, mark: b.mark || undefined, shares: b.values.map((v) => v / m.max) })) });
    },
    chartYTicks() {
      const m = this.chartModel();
      if (!m) return [];
      return [1, 0.5, 0].map((f) => ({ key: f, top: (1 - f) * 100, label: f === 0 ? "$0" : this.fmtUsdShort(m.max * f) }));
    },
    chartXTicks() {
      const m = this.chartModel();
      if (!m) return [];
      return shareChartTicks(m.rows.map((r) => r.date), m.xs, (d) => this.fmtDayShort(d));
    },
    chartEnds() {
      const m = this.chartModel();
      if (!m) return null;
      const a = m.totals[0];
      const b = m.totals[m.totals.length - 1];
      const pct = a > 0 ? Math.round(((b - a) / a) * 1000) / 10 : null;
      return {
        first: this.fmtDay(m.rows[0].date), firstValue: this.fmtUsd(a),
        last: this.fmtDay(m.rows[m.rows.length - 1].date), lastValue: this.fmtUsd(b),
        change: pct == null ? "–" : `${pct > 0 ? "+" : pct < 0 ? "−" : ""}${Math.abs(pct).toFixed(1)}%`, cls: pct == null ? "" : this.changeClass(pct),
      };
    },
    chartLabel() {
      const m = this.chartModel();
      if (!m) return "";
      return `${this.subject?.name || ""}'s holdings over time, stacked by holding, from ${this.fmtDay(m.rows[0].date)} to ${this.fmtDay(m.rows[m.rows.length - 1].date)}. Use the arrow keys to step through the readings.`;
    },
    chartLegend() { return (this.chartModel()?.series || []).map((b) => ({ token: b.token, label: b.label, color: b.color, mark: b.mark })); },
    chartPoint(/** @type {number | null} */ i) {
      const m = this.chartModel();
      if (!m || i == null || !m.rows[i]) return null;
      return {
        left: m.xs[i] / 10,
        date: this.fmtDay(m.rows[i].date),
        total: this.fmtUsd(m.totals[i]),
        items: m.series.filter((b) => b.values[i] > 0).map((b) => ({ token: b.token, label: b.label, color: b.color, mark: b.mark, value: this.fmtUsd(b.values[i]) })).reverse(),
      };
    },
    chartMove(/** @type {any} */ ev) {
      const m = this.chartModel();
      if (m) this.chartAt = nearestReading(m.xs, ev);
    },
    chartKey(/** @type {KeyboardEvent} */ ev) {
      const m = this.chartModel();
      if (!m) return;
      const last = m.rows.length - 1;
      if (ev.key === "ArrowRight" || ev.key === "ArrowLeft") {
        ev.preventDefault();
        const from = this.chartAt ?? (ev.key === "ArrowRight" ? -1 : last + 1);
        this.chartAt = Math.max(0, Math.min(last, from + (ev.key === "ArrowRight" ? 1 : -1)));
      } else if (ev.key === "Home") { ev.preventDefault(); this.chartAt = 0; }
      else if (ev.key === "End") { ev.preventDefault(); this.chartAt = last; }
      else if (ev.key === "Escape") { this.chartAt = null; }
    },
    syncBands(/** @type {HTMLElement} */ host) {
      const focus = this.focusTok;
      for (const el of host.querySelectorAll("[data-token]")) {
        el.classList.toggle("is-muted", focus !== null && el.getAttribute("data-token") !== focus);
      }
    },
    chartEmpty() {
      const s = this.holdingsState();
      if (s === "stale") return { h: "No data available", t: `Last reading ${this.lastReadLabel()}` };
      if (s === "none" || s === "nowallets") return { h: "No data yet", t: s === "none" ? "No reading of these wallets yet." : "" };
      // One reading needs no fact under the title.
      return { h: "Not enough data yet", t: "" };
    },

    // ── the subject ────────────────────────────────────────────────────────
    isFramework() { return this.subject?.source?.type === "framework"; },
    isVault() { return this.subject?.id === VAULT_SUBJECT_ID || this.subject?.source?.type === "vault_tvl"; },
    isHouse() { return isHouseSubject(this.subject?.id); },
    product() { return /** @type {Record<string, any>} */ (PRODUCT_PAGES)[this.subject?.id] || null; },
    valueWord() { return this.isVault() ? "Net assets" : "Value"; },
    walletWord() { return this.isVault() ? "Contract" : "Wallet"; },
    // The operator by the name it goes by: our own is RM Protocol Labs
    // (David, 30 Nov 2026), through the one helper every page uses.
    operatorDisplay() {
      return operatorName(this.subject?.operator) || "";
    },
    kindLabel() {
      const t = this.subject?.source?.type;
      if (this.isVault()) return "Vault";
      if (t === "framework") return "Model portfolio";
      return this.subject?.linkedMemberId && !this.isHouse() ? "Agent treasury" : "Treasury";
    },
    // Every subject on this page is a portfolio the swarm reviews (David,
    // 4 Dec); its operator is a fact in the strip under the title.
    eyebrow() { return this.isFramework() ? "Model portfolio" : "Portfolio"; },
    // The subject's own words. The vault's blurb is agent-facing session
    // context with weights in it, and its product page says what it is.
    lede() {
      if (this.isVault()) return "";
      return String(this.subject?.thesisBlurb || "");
    },
    // An outside subject's homepage, its text the address it opens.
    homepage() {
      if (this.isHouse()) return null;
      const url = String(this.subject?.homepage || "");
      if (!/^https?:\/\//i.test(url)) return null;
      try {
        const u = new URL(url);
        const label = `${u.host.replace(/^www\./, "")}${u.pathname.replace(/\/$/, "")}`;
        return { href: url, label };
      } catch (_) { return null; }
    },
    xLink() {
      const h = String(this.subject?.xHandle || "").replace(/^@/, "").trim();
      return h ? { href: `https://x.com/${encodeURIComponent(h)}`, label: `@${h}` } : null;
    },
    // The member that speaks for this subject in the swarm, when it is one.
    linkedMember() {
      const id = this.subject?.linkedMemberId;
      if (!id) return null;
      const m = this.memberById(id);
      return m ? { name: m.name, href: this.memberHref(id), role: isJudge(m) ? "judge" : "analyst" } : null;
    },
    // The wallets (or contracts) the book is read from, and the NFT contracts
    // declared beside them, which are not valued.
    walletRows() {
      const seen = new Set();
      const rows = [];
      const push = (/** @type {any} */ w, /** @type {string} */ kind) => {
        const address = String(w?.address || w?.addr || "");
        const key = `${w?.chain}:${address}`.toLowerCase();
        if (!address || seen.has(key)) return;
        seen.add(key);
        rows.push({ key, kind, label: this.walletLabel(w, kind), chain: String(w?.chain || ""), address, href: this.explorerHref(w?.chain, address) });
      };
      for (const w of this.subject?.wallets || []) push(w, "wallet");
      for (const n of this.subject?.nftContracts || []) push(n, "nft");
      return rows;
    },
    walletLabel(/** @type {any} */ w, /** @type {string} */ kind) {
      const raw = String(w?.label || w?.name || "").replace(/[_-]+/g, " ").trim();
      const name = raw ? raw[0].toUpperCase() + raw.slice(1) : this.walletWord();
      return kind === "nft" ? `${name}, NFT contract` : name;
    },
    hasNft() { return this.walletRows().some((w) => w.kind === "nft"); },
    // "2 on Base, 1 on peaq": the wallets by network, in the order listed.
    walletSummary() {
      const rows = this.walletRows().filter((w) => w.kind === "wallet");
      if (!rows.length) return "None on record";
      /** @type {Map<string, number>} */
      const by = new Map();
      for (const w of rows) by.set(w.chain, (by.get(w.chain) || 0) + 1);
      return [...by.entries()].map(([c, n]) => `${n} on ${this.chainLabel(c) || "an unnamed network"}`).join(", ");
    },
    // Base addresses open on BaseScan, peaq's on Subscan. Any other network
    // prints the address without a link.
    explorerHref(/** @type {unknown} */ chain, /** @type {string} */ address) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(address || ""))) return "";
      const c = String(chain || "").toLowerCase();
      if (c === "base") return `https://basescan.org/address/${address}`;
      if (c === "peaq") return `https://peaq.subscan.io/account/${address}`;
      return "";
    },
    explorerTip() {
      const chains = new Set(this.walletRows().map((w) => String(w.chain).toLowerCase()));
      if (chains.has("peaq") && chains.has("base")) return "Opens the address on its network’s explorer: Subscan for peaq, BaseScan for Base.";
      if (chains.has("peaq")) return "Opens the address on Subscan, the explorer for the peaq network.";
      return "Opens the address on BaseScan, the public record of the Base network.";
    },
    truncAddress(/** @type {string} */ a) {
      const s = String(a || "");
      return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
    },
    async copy(/** @type {string} */ text) {
      try { await navigator.clipboard.writeText(text); } catch (_) { return; }
      this.copied = text;
      setTimeout(() => { if (this.copied === text) this.copied = ""; }, 2000);
    },

    // ── sessions ───────────────────────────────────────────────────────────
    // The history's first page. The API pages one subject's published
    // sessions; a source that ignores `subject` (the preview's goldens, a
    // backend before #1007) is read whole and paged here, with the shipped
    // archive behind it.
    async loadHistory(/** @type {string} */ id) {
      let res = null;
      try {
        res = await api.get(ROUTES.swarm.sessions, { subject: id, state: "published", limit: String(HISTORY_PAGE) });
      } catch (_) { /* the archive below */ }
      const rows = Array.isArray(res?.sessions) ? res.sessions : [];
      if (res && typeof res.nextSessionAt === "string") this.nextSessionAt = res.nextSessionAt;
      if (res && servesSubjectHistory(rows, id)) {
        this.historyMode = "server";
        this.sessions = rows.map(rowOf);
        this.historyNext = typeof res.nextCursor === "string" && res.nextCursor ? res.nextCursor : null;
        this.historyDone = !this.historyNext;
        return;
      }
      this.historyMode = "index";
      let all = rows.filter((s) => (s?.subjectId ?? s?.subject_id) === id && s?.state === "published");
      if (!res) {
        try {
          const index = await fetchJson("/data/swarm/sessions/index.json");
          all = (index.sessions || []).filter((s) => (s.subjectId ?? s.subject_id) === id)
            .map((s) => ({ ...s, id: s.id ?? `${s.date}-${id}`, subjectId: id, state: "published" }));
        } catch (_) { all = []; }
      }
      this.historyAll = all.map(rowOf)
        .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || String(b.publishedAt || "").localeCompare(String(a.publishedAt || "")));
      this.sessions = this.historyAll.slice(0, HISTORY_PAGE);
      this.historyDone = this.sessions.length >= this.historyAll.length;
    },
    async showEarlier() {
      if (this.historyBusy || this.historyDone) return;
      this.historyError = "";
      if (this.historyMode === "index") {
        this.sessions = this.historyAll.slice(0, this.sessions.length + HISTORY_PAGE);
        this.historyDone = this.sessions.length >= this.historyAll.length;
        return;
      }
      this.historyBusy = true;
      try {
        const res = await api.get(ROUTES.swarm.sessions, { subject: this.subject.id, state: "published", limit: String(HISTORY_PAGE), cursor: this.historyNext });
        const rows = (Array.isArray(res?.sessions) ? res.sessions : []).filter((s) => (s?.subjectId ?? s?.subject_id) === this.subject.id);
        this.sessions = [...this.sessions, ...rows.map(rowOf)];
        this.historyNext = typeof res?.nextCursor === "string" && res.nextCursor ? res.nextCursor : null;
        this.historyDone = !this.historyNext;
      } catch (_) {
        this.historyError = "Earlier sessions could not be loaded.";
      } finally {
        this.historyBusy = false;
      }
    },
    historyCount() {
      if (this.historyMode === "index") return `1–${this.sessions.length} of ${this.historyAll.length}`;
      return this.historyDone ? `1–${this.sessions.length} of ${this.sessions.length}` : `1–${this.sessions.length}`;
    },
    // How many sessions there have been, once the whole record is in hand.
    historyAside() {
      const n = this.historyMode === "index" ? this.historyAll.length : this.historyDone ? this.sessions.length : null;
      const list = this.historyMode === "index" ? this.historyAll : this.sessions;
      // The day the first session opened, not the day its row was created (issue 1081).
      const first = sessionWhen(list[list.length - 1]);
      if (n == null || !n || !first) return "";
      return `${n} ${n === 1 ? "session" : "sessions"} since ${this.fmtDay(first)}`;
    },
    // The newest session, when it is still collecting signed views.
    async loadCollecting(/** @type {string} */ id) {
      try {
        const res = await api.get(ROUTES.swarm.sessions, { subject: id, limit: "1" });
        const row = (Array.isArray(res?.sessions) ? res.sessions : []).find((s) => (s?.subjectId ?? s?.subject_id) === id);
        // Collecting, or closed and not yet published.
        if (row && isLiveState(row.state)) this.collecting = rowOf(row);
      } catch (_) { /* no collecting line */ }
    },
    async loadTakes(/** @type {any} */ s) {
      try {
        const d = await this.fetchSessionDetail(s);
        return (d?.takes || []).map(camelTake);
      } catch (_) {
        if (String(s?.id) === `${s?.date}-${s?.subjectId}`) {
          try { return (await loadArchiveSession(s.date, s.subjectId)).takes; } catch (_) { /* none */ }
        }
        return [];
      }
    },
    latest() { return this.sessions[0] || null; },
    // The strip, as the facts part draws it on every page (views/_parts.html).
    stripFacts() {
      const self = /** @type {any} */ (this);
      /** @type {any[]} */
      const out = [];
      if (self.operatorDisplay()) out.push({ k: "Operator", v: self.operatorDisplay() });
      const state = self.holdingsState();
      out.push({ k: self.valueWord(), v: self.holdingsShown() ? self.fmtUsd(self.pricedTotal()) : "No reading yet" });
      if (state === "current") out.push({ k: "As of", v: self.fmtDay(self.lastReading()?.date) });
      if (state === "stale") out.push({ k: "Last read", v: self.lastReadLabel() });
      const l = this.latest();
      const reg = self.regimeOf(l);
      if (reg) out.push({ k: "Regime", dot: partHelpers.regimeColor(l.regimeSummary.regime), v: reg });
      if (reg && l?.regimeSummary?.composite != null) out.push({ k: "Composite", v: Number(l.regimeSummary.composite).toFixed(3) });
      return out;
    },
    rec(/** @type {any} */ s) { return s?.swarmRecommendation || null; },
    rsOf(/** @type {any} */ s) { return this.rec(s)?.release_safety || this.rec(s)?.releaseSafety || null; },
    // Update or Hold, or null when the judge filed no judgement.
    advice(/** @type {any} */ s) { return adviceCall(this.rsOf(s)); },
    isWeights() { return this.subject?.recommendationType === "bucket_weights"; },
    // One sentence on every subject (RM-225): lib/judgements.js ADVICE_TIP.
    adviceTip() { return ADVICE_TIP; },
    adviceHeadTip() { return ADVICE_TIP; },
    noJudgementTip() { return NO_JUDGEMENT_TIP; },
    // The sessions table's Signed views column, as every page words it.
    signedViewsTip: SIGNED_VIEWS_SHARE_TIP,
    // The judge's concerns, exactly as recorded.
    concerns(/** @type {any} */ s) {
      const raw = this.rsOf(s)?.concerns;
      return (Array.isArray(raw) ? raw : []).map((c) => String(c ?? "").trim()).filter(Boolean);
    },
    disagreements(/** @type {any} */ s) {
      const raw = this.rec(s)?.disagreements;
      return (Array.isArray(raw) ? raw : []).map((d) => String(d?.topic ?? "").trim()).filter(Boolean);
    },
    judgeOf(/** @type {any} */ s) {
      const j = this.rec(s)?.judge;
      if (!j) return null;
      const name = judgeName(j, this.members);
      const id = j.judgement_id ?? j.judgementId;
      return { name, href: judgeHref(j, this.members), judgementHref: id != null ? `/swarm/judgements/${encodeURIComponent(id)}` : "" };
    },
    // Stance counts, from the session's tally or its takes.
    stanceCounts(/** @type {any} */ s, /** @type {any[]} */ takes = []) {
      /** @type {Record<string, number>} */
      const out = {};
      const st = this.rec(s)?.stances;
      if (st && typeof st === "object" && Object.keys(st).length) {
        for (const [k, v] of Object.entries(st)) if (Number(v) > 0) out[k] = Number(v);
      } else {
        for (const t of takes) if (t?.stance) out[t.stance] = (out[t.stance] || 0) + 1;
      }
      return out;
    },
    stanceDots(/** @type {any} */ s, /** @type {any[]} */ takes = []) {
      const counts = this.stanceCounts(s, takes);
      const keys = Object.keys(counts).sort((a, b) => stanceRank(a) - stanceRank(b));
      const dots = [];
      for (const k of keys) for (let i = 0; i < counts[k]; i++) dots.push({ key: `${k}-${i}`, color: /** @type {Record<string, string>} */ (STANCE_COLORS)[k] || STANCE_COLORS.neutral });
      const words = keys.map((k) => `${counts[k]} ${k}`).join(", ");
      const n = keys.reduce((t, k) => t + counts[k], 0);
      return { dots, words, n };
    },
    // The stance most analysts filed: a count, not an average. Two stances
    // tied read as Split, never as whichever the record lists first.
    topStances(/** @type {any} */ s, /** @type {any[]} */ takes = []) {
      const counts = this.stanceCounts(s, takes);
      const top = Math.max(0, ...Object.values(counts));
      return top ? Object.keys(counts).filter((k) => counts[k] === top).sort((a, b) => stanceRank(a) - stanceRank(b)) : [];
    },
    swarmView(/** @type {any} */ s, /** @type {any[]} */ takes = []) {
      const top = this.topStances(s, takes);
      if (!top.length) return "";
      return top.length > 1 ? "Split" : top[0][0].toUpperCase() + top[0].slice(1);
    },
    regimeOf(/** @type {any} */ s) {
      const r = s?.regimeSummary?.regime;
      if (!r) return "";
      const label = this.regimeLabel(r);
      return label[0].toUpperCase() + label.slice(1);
    },
    // Signed views against the seats a take could have filled.
    seats(/** @type {any} */ s) {
      return analystSeats(this.rec(s), this.members) ?? (analystCount(this.members) || null);
    },
    signedLabel(/** @type {any} */ s, /** @type {number} */ n) {
      const seats = this.seats(s);
      return seats ? `${n}/${Math.max(seats, n)}` : String(n);
    },
    // ── the recommendation on a portfolio ─────────────────────────────────
    // Analysts file a stance and prose on a portfolio, never weights, so the
    // swarm's recommendation is words (David, 4 Dec). The judge's rationale
    // opens with its read of the portfolio and goes on to audit the takes;
    // the read is its first sentence, the rest is on the judgement's page.
    recLead(/** @type {any} */ s) {
      const raw = String(this.rec(s)?.rationale ?? "").trim().replace(/^recommend (release|hold)\s*:\s*/i, "");
      if (!raw) return "";
      const m = raw.match(/^([\s\S]+?[.!?])(?=\s+[A-Z(“"']|$)/);
      const first = (m ? m[1] : raw).trim();
      return first[0].toUpperCase() + first.slice(1);
    },
    // The questions the analysts split on, as the judge recorded them.
    openQuestions(/** @type {any} */ s) { return this.disagreements(s); },
    // A recommendation is advice: whoever runs the portfolio decides, and trades.
    adviceOnly() {
      if (this.isVault()) return "The vault's signers decide whether to act, and rebalance accordingly.";
      return `${this.operatorDisplay() || "Its operator"} decides whether to act, and makes any trade itself.`;
    },
    // The seats of the session collecting: one dot each, a filed view in its
    // stance, bearish to bullish, then the seats still to file.
    seatDots() {
      const order = [...STANCE_ORDER].reverse();
      const filed = this.liveTakes.slice().sort((x, y) => order.indexOf(String(x.stance || "").toLowerCase()) - order.indexOf(String(y.stance || "").toLowerCase()))
        .map((tk, i) => ({ key: `f${i}`, filed: true, color: stanceColor(tk.stance) }));
      // Views counted but not read yet are filed dots with no stance.
      const n = Math.max(filed.length, Number(this.collecting?.takeCount) || 0);
      for (let i = filed.length; i < n; i++) filed.push({ key: `f${i}`, filed: true, color: "var(--color-text-soft)" });
      const seats = Math.max(this.seats(this.collecting) || 0, filed.length);
      return [...filed, ...Array.from({ length: seats - filed.length }, (_, i) => ({ key: `o${i}`, filed: false, color: "" }))];
    },
    // A session's stances, bearish to bullish, each with its count and hue.
    stanceTally(/** @type {any} */ s, /** @type {any[]} */ takes = []) {
      const counts = this.stanceCounts(s, takes);
      return [...STANCE_ORDER].reverse().filter((k) => counts[k] > 0).map((k) => ({ key: k, n: counts[k], color: stanceColor(k) }));
    },
    // One dot per filed view, in its stance, in the tally's order.
    tallyDots(/** @type {any} */ s) {
      return this.stanceTally(s).flatMap((t) => Array.from({ length: t.n }, (_, i) => ({ key: `${t.key}${i}`, color: t.color })));
    },
    // How much of the session's window has run, 0 to 100.
    windowPct(/** @type {any} */ s) {
      const from = ms(s?.openedAt ?? s?.generatedAt), to = ms(s?.windowClosesAt);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 0;
      return Math.round(Math.min(1, Math.max(0, (Date.now() - from) / (to - from))) * 100);
    },
    // A session's mean confidence, as the judge recorded it.
    confOf(/** @type {any} */ s) {
      const m = Number(this.rec(s)?.meanConfidence);
      return Number.isFinite(m) && m > 0 ? this.fmtPct(m) : "";
    },
    // When the judge's call went out: the session's publication.
    judgedAt(/** @type {any} */ s) { return s?.publishedAt || this.rec(s)?.judge?.draw?.drawn_at || ""; },

    // ── the roster: every seat of the session leading ────────────────────
    // Signed views against the seats: "7/9".
    rosterCount() {
      const s = this.leadRow();
      const n = this.collecting ? this.seatDots().filter((d) => d.filed).length : Number(s?.takeCount ?? this.stanceDots(s, this.latestTakes).n) || 0;
      const seats = this.seats(s);
      return { n, of: seats ? Math.max(seats, n) : 0 };
    },
    // One segment per seat: a filed view in its stance, bearish to bullish,
    // then the seats with none.
    meterSegs() {
      if (this.collecting) return this.seatDots().map((d) => ({ key: d.key, color: d.filed ? d.color : "" }));
      const { n, of } = this.rosterCount();
      const segs = this.stanceTally(this.latest(), this.latestTakes)
        .flatMap((t) => Array.from({ length: t.n }, (_, i) => ({ key: `${t.key}${i}`, color: t.color })));
      for (let i = segs.length; i < n; i++) segs.push({ key: `f${i}`, color: "var(--color-text-soft)" });
      for (let i = segs.length; i < of; i++) segs.push({ key: `o${i}`, color: "" });
      return segs;
    },
    // The stances filed so far, with the mean confidence.
    rosterTally() {
      const s = this.leadRow();
      const takes = this.leadTakes();
      const items = this.stanceTally(s, takes);
      let conf = this.collecting ? "" : this.confOf(s);
      if (!conf) {
        const c = takes.map((t) => Number(t.confidence)).filter((v) => Number.isFinite(v) && v > 0);
        conf = c.length ? this.fmtPct(c.reduce((a, b) => a + b, 0) / c.length) : "";
      }
      return { items, conf };
    },
    // Every seat: the views in the order they were filed, then, while the
    // session collects, one row counting the seats still to file; once
    // published, each analyst the record names as filing none.
    rosterRows() {
      const s = this.leadRow();
      if (!s) return [];
      const day = (/** @type {unknown} */ v) => { const t = ms(v); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : ""; };
      const opened = day(s.openedAt ?? s.generatedAt ?? s.date);
      const at = (/** @type {unknown} */ v) => {
        const t = ms(v);
        if (!Number.isFinite(t)) return "";
        const d = new Date(t);
        const hm = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
        return day(v) === opened ? hm : `${this.fmtDayShort(v)}, ${hm}`;
      };
      const filed = this.leadTakes().slice()
        .sort((a, b) => (ms(a.receivedAt) || 0) - (ms(b.receivedAt) || 0))
        .map((t) => {
          const m = this.memberById(t.memberId) || this.memberById(t.memberHandle);
          const name = t.memberName || m?.name || t.memberHandle || t.memberId;
          const st = String(t.stance || "");
          return {
            key: t.id, filed: true, name,
            href: this.memberHref(t.memberHandle || t.memberId),
            color: stanceColor(t.stance),
            meta: [st ? st[0].toUpperCase() + st.slice(1) : "", at(t.receivedAt)].filter(Boolean).join(" · "),
            conf: this.fmtPct(t.confidence),
            read: this.takeHref(t),
            readLabel: `Read ${name}'s signed view in the session of ${this.fmtDay(this.whenOf(s))}`,
          };
        });
      if (this.collecting) {
        const { n, of } = this.rosterCount();
        const name = seatsToFile(of - n, !!this.windowLeft(this.collecting));
        return name ? [...filed, { key: "o-seats", filed: false, name, href: "", color: "", meta: "", conf: "", read: "", readLabel: "" }] : filed;
      }
      const open = this.absentRows()
        .map((m) => ({ key: `o-${m.id}`, filed: false, name: m.name, href: m.href, color: "", meta: "No view", conf: "–", read: "", readLabel: "" }));
      return [...filed, ...open];
    },
    /** @param {any} s @param {Event} [ev] */
    openRow(s, ev) {
      const was = this.openId;
      if (was == null || was === s.id) { this.openId = was === s.id ? null : s.id; return; }
      // Another row is open: it shuts at once rather than folding, and the
      // page scrolls by what it took away, so the row clicked stays put.
      const body = /** @type {HTMLElement | null} */ (ev?.currentTarget instanceof Element ? ev.currentTarget.closest("tbody") : null);
      const before = body?.getBoundingClientRect().top;
      this.skipFold = true;
      this.openId = s.id;
      // Before the next paint, after Alpine has swapped the rows ($nextTick
      // waits on a timer, which let one frame show the jump).
      requestAnimationFrame(() => {
        const after = body?.getBoundingClientRect().top;
        if (before != null && after != null && Math.abs(after - before) > 1) scrollBy({ top: after - before, behavior: "instant" });
      });
    },
    // "5/8": the analysts who filed the stance most filed, of those who filed.
    leanCount(/** @type {any} */ s) {
      const counts = this.stanceCounts(s);
      const n = Object.values(counts).reduce((a, b) => a + b, 0);
      const top = Math.max(0, ...Object.values(counts));
      return n ? `${top}/${n}` : "";
    },

    // ── the lead: the session collecting, else the latest published ───────
    // As the model portfolio's swarm page (David, 4 Dec): one section, the
    // live strip over it while a session collects, the judge's call pending.
    leadRow() { return this.collecting || this.latest(); },
    leadTakes() { return this.collecting ? this.liveTakes : this.latestTakes; },
    windowLeft(/** @type {any} */ s) { return timeLeft(s?.windowClosesAt); },
    // Signed views as a count of the seats and its share: "8/9", "89%".
    // Stance dots stop reading past a dozen analysts (David, 4 Dec).
    participation(/** @type {any} */ s, /** @type {number} */ n) {
      const seats = this.seats(s);
      if (!seats) return { text: String(n), share: "" };
      const of = Math.max(seats, n);
      return { text: `${n}/${of}`, share: `${Math.round((n / of) * 100)}%` };
    },
    absentRows() {
      return analystAbsent(this.rec(this.latest()), this.members).map((id) => ({ id, name: this.memberById(id)?.name || id, href: this.memberHref(id) }));
    },

    // ── words ──────────────────────────────────────────────────────────────
    fmtDay(/** @type {unknown} */ v) {
      const t = ms(v);
      if (!Number.isFinite(t)) return "–";
      return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    },
    fmtDayShort(/** @type {unknown} */ v) {
      const t = ms(v);
      if (!Number.isFinite(t)) return "";
      return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    },
    // "Nov 26, 07:07 UTC"
    fmtStampShort(/** @type {unknown} */ v) {
      const t = ms(v);
      if (!Number.isFinite(t)) return "–";
      const d = new Date(t);
      return `${this.fmtDayShort(v)}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
    },
    // "26 Nov 2026, 07:07 UTC"
    fmtStamp(/** @type {unknown} */ v) {
      const t = ms(v);
      if (!Number.isFinite(t)) return "–";
      const d = new Date(t);
      return `${this.fmtDay(v)}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
    },
    fmtUsdShort(/** @type {number} */ v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return "–";
      if (n >= 1e6) return `$${+(n / 1e6).toFixed(1)}M`;
      if (n >= 1e3) return `$${+(n / 1e3).toFixed(1)}K`;
      return `$${Math.round(n)}`;
    },
    changeLabel(/** @type {number} */ d) { return weightChange.changeLabel(d); },
    changeClass(/** @type {number} */ d) { return weightChange.changeClass(d); },
  }));
}
