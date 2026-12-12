// @ts-check
// /vault: the Robot Money Vault (rmFUND), the one vault on Base since 20 Nov
// 2026. It runs one execution of the model portfolio, tracking it with the
// assets it can hold on chain. View: views/robotmoney-vault.html. Design:
// VaultFinal and VaultFinalStates (RM-224, approved 30 Nov 2026).
//
// SOURCES, and only these (D97 keeps dashboards off browser chain reads, so
// nothing here reads Base; lib/deposit/chain.js is the deposit wallet's):
//   GET /api/public/flow/vault   the fund at the indexed block: net assets,
//                                shares, caps, holdings with their targets
//                                and each one's value, price and lending
//                                APY (#1790), liveness. 404 {"enabled":false} while the flow
//                                feature is off; every block keeps its frame.
//   GET /api/public/flow/health  how fresh the index is (ok, stale).
//   GET /api/dashboards/allocation  the model portfolio's targets in force.
//   lib/deposit/manifest.js      the fund and queue addresses, the venues by
//                                adapter, the queue's flow parameters.
//   GET /api/public/flow/vault/history  the daily history (#1788), read by
//                                lib/vault-history.js: the share price chart,
//                                the return figures, holdings over time. Not
//                                served yet; while it fails those draw empty.
// Not served yet, so drawn as empty states and never as sample figures:
// rebalances and pause history.
//
// Holding colours: each holding takes its SLEEVE's hue (bucketHue), so a
// colour means one thing on the page; holdings inside a sleeve read apart by
// name. Cash is not a sleeve and takes the neutral text tone, undeclared.
import { api, ROUTES } from "../../lib/api.js";
import { loadAllocationDto } from "../../lib/allocation-framework.js";
import { bucketHue, bucketLabel, bucketRank } from "../../lib/session-summary.js";
import { MANIFEST, DEFAULT_FLOW, VENUES } from "../../lib/deposit/manifest.js";
import { fmtUsdc, fmtPrice, fmtFee, shortAddr, SHARE_SYMBOL } from "../../lib/deposit/format.js";
import { addrHref, copyAddr } from "../../lib/deposit/addr.js";
import { stopOf } from "../../lib/deposit/describe.js";
import { dateTicks, lineChartSvg, nearestSample, stepAt, yScale } from "../../lib/line-chart.js";
import { shareChartSvg } from "../../lib/share-chart.js";
import { bandRuns } from "../../lib/line-chart.js";
import { REGIME } from "../../lib/chart-theme.js";
import { HISTORY_PATH, niceTicks, rangeOf, rangesFor, readHistory, returnsOf, signedPct } from "../../lib/vault-history.js";

const USDC_DECIMALS = MANIFEST.usdcDecimals;
const SHARE_DECIMALS = 24; // rmFUND's decimals() since 0.10.0 (lib/deposit/builder.js)
const RISK_OFF = "conservative_defi_yield";
const CRYPTO = "protocol_tokens";
// The sleeves rmFUND holds on chain: lending (Risk-off assets) and WETH and
// cbBTC (Crypto). The homepage ring links these two to /vault.
export const FUND_SLEEVES = Object.freeze([RISK_OFF, CRYPTO]);
export const FUND_SYMBOL = "rmFUND";
const CASH_HUE = "var(--color-text-soft)";
const DASH = "–";

// The tokens the fund holds in kind, by their canonical Base address: the
// flow API names a holding by its token's address only. Lending holdings are
// USDC with a venue (manifest.js VENUES). An address not listed here prints
// shortened, in no sleeve.
/** @type {Record<string, { symbol: string, decimals: number, sleeve: string }>} */
const TOKENS = {
  "0x4200000000000000000000000000000000000006": { symbol: "WETH", decimals: 18, sleeve: CRYPTO },
  "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf": { symbol: "cbBTC", decimals: 8, sleeve: CRYPTO },
};

const MO = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (/** @type {number} */ n) => String(n).padStart(2, "0");
/** A date label near either end anchors inward, so it is never clipped. @param {{ left: number, cls: string }[]} ticks */
const edgeTicks = (ticks) => ticks.map((t) => ({ ...t, cls: `${t.cls} ${t.left < 4 ? "is-first" : t.left > 96 ? "is-last" : ""}`.trim() }));
/** "Nov 26, 2026". @param {unknown} v */
export function fmtDay(v) {
  const d = new Date(/** @type {any} */ (v));
  return Number.isNaN(d.getTime()) ? DASH : `${MO[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}
/** "Nov 26, 2026, 10:00 UTC". @param {unknown} v */
export function fmtStamp(v) {
  const d = new Date(/** @type {any} */ (v));
  return Number.isNaN(d.getTime()) ? DASH : `${fmtDay(d)}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
}
/** "$3.00". @param {number | null | undefined} n */
export const fmtUsd2 = (n) => (n == null || !Number.isFinite(n) ? DASH : n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 }));
/** "60.0%". @param {number | null | undefined} n a percentage, 0 to 100 */
export const fmtPct1 = (n) => (n == null || !Number.isFinite(n) ? DASH : `${n.toFixed(1)}%`);
/** A token amount, up to six places. @param {number | null | undefined} n */
const fmtQty = (n) => (n == null || !Number.isFinite(n) ? DASH : n === 0 ? "0" : n.toLocaleString("en-US", { maximumFractionDigits: 6 }));
/** A decimal string in base units as a number; null stays null, never 0 (#1790). @param {unknown} s @param {number} decimals */
const units = (s, decimals) => {
  if (s == null) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n / 10 ** decimals : null;
};
const isZero = (/** @type {unknown} */ s) => /^0+$/.test(String(s ?? ""));

const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const word = (/** @type {number} */ n) => WORDS[n] ?? String(n);

/**
 * @typedef {{ key: string, index: number, sleeve: string | null, name: string, venue: string, zero: boolean,
 *   qty: number | null, targetBps: number, active: boolean, value: number | null, weight: number | null,
 *   served: number | null, price: number | null, apy: number | null, lending: boolean }} Holding
 * @typedef {{ key: string, label: string, hue: string, model: number | null, rank: number, held: boolean | null,
 *   rescaled: number | null, vault: number | null, actual: number | null }} ModelRow
 */

/**
 * The fund as the page reads it, from the flow API's `vault` object.
 * Pure, so the unit tests and the page share it.
 * @param {any} v the flow API's `vault`
 * @param {any} [st] the flow API's `state` (#1789): the fund's deposit pause
 */
export function vaultModel(v, st) {
  const nav = units(v?.navUsdc, USDC_DECIMALS);
  const shares = units(v?.totalShares, SHARE_DECIMALS);
  const idle = units(v?.idleUsdc, USDC_DECIMALS);
  /** @type {any[]} */
  const raw = Array.isArray(v?.holdings) ? v.holdings : [];
  const base = raw
    .map((h) => {
      const lending = String(h?.kind) === "0";
      const tok = TOKENS[String(h?.token || "").toLowerCase()];
      const zero = isZero(h?.held);
      return {
        key: `a${h?.index}`,
        index: Number(h?.index) || 0,
        /** @type {string | null} */
        sleeve: lending ? RISK_OFF : tok?.sleeve ?? null,
        name: lending ? "USDC lending" : tok?.symbol ?? shortAddr(h?.token),
        venue: lending ? VENUES[/** @type {keyof typeof VENUES} */ (String(h?.adapter || "").toLowerCase())] ?? shortAddr(h?.adapter) : "In the vault",
        zero,
        // Units are known for cash and for a listed token; what a lending
        // venue owes is its served valueUsdc, not an amount of units.
        /** @type {number | null} */
        qty: zero ? 0 : !lending && tok ? units(h?.held, tok.decimals) : null,
        // Each holding's value, price and yield as the vault feed serves them
        // (#1790, docs/technical/dapp-flow-api.md): valueUsdc in USDC base
        // units, priceUsdc in USDC per whole token, apyBps for a lending
        // venue. A null field is a read that failed: it stays null here.
        /** @type {number | null} */
        served: zero ? 0 : units(h?.valueUsdc, USDC_DECIMALS),
        /** @type {number | null} */
        price: lending ? null : Number.isFinite(Number(h?.priceUsdc)) && h?.priceUsdc != null ? Number(h.priceUsdc) : null,
        /** @type {number | null} */
        apy: lending && Number.isFinite(Number(h?.apyBps)) && h?.apyBps != null ? Number(h.apyBps) / 100 : null,
        lending,
        targetBps: Number(h?.targetBps) || 0,
        active: h?.active !== false,
      };
    })
    .filter((h) => h.active || !h.zero || h.targetBps > 0)
    .sort((a, b) => bucketRank(a.sleeve) - bucketRank(b.sleeve) || a.index - b.index);
  // Every invested holding at zero: the whole fund is cash, so every weight is
  // known. Otherwise only cash is.
  const allCash = base.every((h) => h.zero);
  const cashPct = nav && nav > 0 && idle != null ? (allCash ? 100 : Math.min(100, (idle / nav) * 100)) : allCash && idle ? 100 : null;
  /** @type {Holding[]} */
  const holdings = base.map((h) => ({
    ...h,
    // A lending venue's value is what it owes; for a token it is the amount
    // at its price when the API serves no value.
    value: h.served != null ? h.served : h.qty != null && h.price != null ? h.qty * h.price : null,
    weight: null,
  })).map((h) => ({ ...h, weight: h.zero && cashPct != null ? 0 : h.value != null && nav && nav > 0 ? (h.value / nav) * 100 : null }));
  const sleeves = [...new Set(holdings.map((h) => h.sleeve))].map((key) => {
    const own = holdings.filter((h) => h.sleeve === key);
    return {
      key: key ?? "other",
      label: key ? bucketLabel(key) : "Other",
      hue: key ? bucketHue(key) : CASH_HUE,
      targetBps: own.reduce((t, h) => t + h.targetBps, 0),
      /** @type {number | null} */
      value: own.every((h) => h.value != null) ? own.reduce((t, h) => t + /** @type {number} */ (h.value), 0) : null,
      /** @type {number | null} */
      weight: own.every((h) => h.weight != null) ? own.reduce((t, h) => t + /** @type {number} */ (h.weight), 0) : null,
      /** @type {number | null} the sleeve's lending yield, weighted by value */
      apy: (() => { const l = own.filter((h) => h.lending && h.apy != null && h.value); const v = l.reduce((t, h) => t + /** @type {number} */ (h.value), 0); return v > 0 ? l.reduce((t, h) => t + /** @type {number} */ (h.apy) * /** @type {number} */ (h.value), 0) / v : null; })(),
      holdings: own,
    };
  });
  return {
    nav,
    shares,
    price: nav != null && shares && shares > 0 ? nav / shares : null,
    navAt: Number(v?.navObservedAt) > 0 ? Number(v.navObservedAt) * 1000 : null,
    idle,
    cashPct,
    allCash,
    sleeves,
    holdings,
    targetBps: holdings.reduce((t, h) => t + h.targetBps, 0),
    tvlCap: units(v?.tvlCapUsdc, USDC_DECIMALS),
    perDeposit: units(v?.perDepositCapUsdc, USDC_DECIMALS),
    room: units(v?.roomAtLastGoodNavUsdc, USDC_DECIMALS),
    exitFeeBps: v?.exitFeeBps == null ? null : Number(v.exitFeeBps),
    depositsStopped: v?.depositsStopped === true,
    depositsPaused: st?.depositsPaused === true,
    depositsPausedSince: st?.depositsPaused === true && typeof st.depositsPausedSince === "string" ? st.depositsPausedSince : null,
    depositsPausedUntil: st?.depositsPaused === true && Number(st.depositsPausedUntil) > 0 ? Number(st.depositsPausedUntil) * 1000 : null,
    queuePaused: v?.queuePaused === true,
    queuePausedUntil: Number(v?.queuePausedUntil) > 0 ? Number(v.queuePausedUntil) * 1000 : null,
    windDown: v?.windDown === true,
    keeperSet: v?.keeperConfigured !== false,
  };
}

/**
 * The model table: every sleeve of the model portfolio, its target, the
 * target rescaled over the sleeves the vault holds, and the vault's own.
 * @param {any} dto the allocation API's answer, or null
 * @param {ReturnType<typeof vaultModel> | null} m
 */
export function modelRows(dto, m) {
  /** @type {any[]} */
  const strategy = Array.isArray(dto?.strategy) ? dto.strategy : [];
  const rows = strategy
    .map((s) => ({ key: String(s.label), label: bucketLabel(s.label), hue: bucketHue(s.label), model: Number.isFinite(Number(s.targetPct)) ? Number(s.targetPct) : null, rank: bucketRank(s.label) }))
    .sort((a, b) => a.rank - b.rank);
  const held = new Set((m?.sleeves || []).filter((s) => s.targetBps > 0).map((s) => s.label));
  const heldModel = rows.filter((r) => held.has(r.label)).reduce((t, r) => t + (r.model ?? 0), 0);
  /** @type {ModelRow[]} */
  const out = rows.map((r) => {
    const own = m?.sleeves.find((s) => s.label === r.label) || null;
    const isHeld = held.has(r.label);
    return {
      ...r,
      held: m ? isHeld : null,
      rescaled: m && isHeld && heldModel > 0 && r.model != null ? (r.model / heldModel) * 100 : null,
      vault: own ? own.targetBps / 100 : null,
      actual: own ? own.weight : null,
    };
  });
  return out;
}

/**
 * Whether a failed read is the flow feature switched off (404 with
 * `enabled: false`), which is a state of the site, not a failure.
 * @param {any} err an ApiError from lib/api.js
 */
export function flowDormant(err) {
  return err?.status === 404 && /"enabled"\s*:\s*false/.test(String(err?.detail ?? ""));
}

/** A flow API answer the page can read: the fund's figures and its holdings. @param {any} r */
export function flowReadable(r) {
  const v = r?.vault;
  return !!v && Array.isArray(v.holdings) && /^\d+$/.test(String(v.navUsdc ?? "")) && /^\d+$/.test(String(v.totalShares ?? ""));
}

/** The donut's arcs: [{ hue, pct, series }], in order. @param {any[]} parts */
function ringSvg(parts) {
  let at = 0;
  const arcs = parts
    .filter((p) => p.pct > 0)
    .map((p) => {
      const gap = parts.filter((x) => x.pct > 0).length > 1 ? 0.6 : 0;
      const len = Math.max(0, p.pct - gap);
      const c = `<circle cx="21" cy="21" r="15.9155" fill="none" stroke="${p.hue}" stroke-width="4" pathLength="100" stroke-dasharray="${len.toFixed(2)} ${(100 - len).toFixed(2)}" stroke-dashoffset="${(-at).toFixed(2)}" data-sleeve="${p.key}"${p.series ? ' data-mark="series"' : ""}></circle>`;
      at += p.pct;
      return c;
    })
    .join("");
  return `<svg class="sv__wdonut" viewBox="0 0 42 42" aria-hidden="true" focusable="false"><g transform="rotate(-90 21 21)"><circle cx="21" cy="21" r="15.9155" fill="none" stroke="var(--color-border)" stroke-width="4"></circle>${arcs}</g></svg>`;
}

/** @param {any} Alpine */
export function registerRobotmoneyVaultView(Alpine) {
  Alpine.data("robotmoneyVaultView", () => ({
    // The fund read: "loading", "ok", "dormant" (the flow feature is off: a
    // state of the site, shown calmly) or "off" (a read that failed).
    flow: "loading",
    /** @type {ReturnType<typeof vaultModel> | null} */
    m: null,
    /** @type {string | null} the indexed block's time */
    asOf: null,
    stale: false,
    /** @type {any} */
    dto: null,
    dtoState: "loading",
    chart: "price",
    /** @type {import("../../lib/vault-history.js").Reading[]} the daily history, oldest first */
    hist: [],
    perfRange: "all",
    holdRange: "all",
    /** @type {number | null} */
    perfAt: null,
    /** @type {number | null} */
    holdAt: null,
    copied: "",
    manifest: MANIFEST,
    flowParams: DEFAULT_FLOW,
    fmtDay, fmtStamp, fmtUsd2, fmtPct1, fmtQty, fmtUsdc, fmtPrice, shortAddr, addrHref,
    shareSymbol: SHARE_SYMBOL,
    dash: DASH,

    init() {
      this.loadFlow();
      loadAllocationDto(location.hostname)
        // The shipped June manifest (a local host's fallback) is never the targets in force.
        .then((d) => { this.dto = d && !d.archived ? d : null; this.dtoState = this.dto ? "ok" : "off"; })
        .catch(() => { this.dtoState = "off"; });
    },

    async loadFlow() {
      this.flow = "loading";
      // Health first: while the flow feature is off it says so (enabled:
      // false), and the page never asks for the fund.
      const health = await api.get(ROUTES.flow.health).catch(() => null);
      if (health?.enabled === false) {
        this.flow = "dormant";
        this.stale = false;
        return;
      }
      try {
        const r = await api.get(ROUTES.flow.vault);
        if (!flowReadable(r)) {
          this.flow = "off";
          return;
        }
        this.m = vaultModel(r.vault, r.state);
        this.asOf = r.indexedThrough?.time ?? null;
        this.flow = "ok";
        this.loadHistory();
        this.loadRebalances();
        this.stale = health?.status === "stale";
      } catch (e) {
        this.flow = flowDormant(e) ? "dormant" : "off";
      }
    },

    ready() { return this.flow === "ok" && !!this.m; },

    // ── the daily history (lib/vault-history.js) ──────────────────────────
    async loadHistory() {
      try { this.hist = readHistory(await api.get(HISTORY_PATH)); } catch { this.hist = []; }
      if (this.hist.length < 2) return;
      // The regime on each day of the history, for the lane over Holdings over time.
      try {
        const data = await api.get(ROUTES.dashboards.regimeSnapshots, { range: String(this.hist.length + 7) });
        /** @type {Record<string, string>} */
        const by = {};
        for (const r of Array.isArray(data?.history) ? data.history : []) if (r?.date && r?.regime) by[String(r.date).slice(0, 10)] = String(r.regime).replace(/-/g, "_");
        this.regimeByDay = by;
      } catch { this.regimeByDay = {}; }
    },
    /** @type {Record<string, string>} the regime by day, for the lane */
    regimeByDay: {},
    /** @type {{ id: string, n: number, openedAt: string, tradesDone: number, tradesTotal: number, open: boolean, reason: string, txs: string[] }[]} */
    rebalances: [],
    rbShown: 5,
    // The vault's rebalances (#1789, docs/technical/dapp-flow-api.md), newest
    // first: { rebalances: [{ id: "0x<tx>:<log index>", openedAt, closedAt,
    // status: "open" | "settled", totalMovedUsdc, tradesDone, tradesTotal,
    // legs, txs: ["0x…"] }] }. No `reason` is served yet, so none shows.
    // Each is numbered from the oldest, since the served id is a log id.
    async loadRebalances() {
      try {
        const r = await api.get(ROUTES.flow.vaultRebalances);
        /** @type {any[]} */
        const raw = Array.isArray(r?.rebalances) ? r.rebalances : [];
        this.rebalances = raw
          .filter((/** @type {any} */ x) => x && x.id != null && x.openedAt)
          .map((/** @type {any} */ x) => ({
            id: String(x.id),
            openedAt: String(x.openedAt),
            tradesDone: Number(x.tradesDone) || 0,
            tradesTotal: Number(x.tradesTotal) || 0,
            open: x.status === "open",
            reason: typeof x.reason === "string" ? x.reason : "",
            txs: (Array.isArray(x.txs) ? x.txs : []).filter((/** @type {unknown} */ h) => /^0x[0-9a-fA-F]{64}$/.test(String(h))),
          }))
          .sort((/** @type {any} */ a, /** @type {any} */ b) => (a.openedAt < b.openedAt ? 1 : -1))
          .map((/** @type {any} */ x, /** @type {number} */ i, /** @type {any[]} */ all) => ({ ...x, n: all.length - i }));
      } catch { this.rebalances = []; }
    },
    txHref(/** @type {string} */ h) { return `${MANIFEST.explorer}/tx/${h}`; },
    hasPrice() { return this.hist.filter((d) => d.price != null).length >= 2; },
    hasWeights() { return this.hist.filter((d) => d.weights).length >= 2; },
    histRanges() { return rangesFor(this.hist); },
    /** The Performance chart: the share price, or the return since the range's first day, by day. */
    perfModel() {
      const days = rangeOf(this.hist, this.perfRange);
      const base = days.find((d) => d.price != null)?.price ?? null;
      const ret = this.chart === "return";
      const values = days.map((d) => (d.price == null || !base ? null : ret ? d.price / base - 1 : d.price));
      const seen = /** @type {number[]} */ (values.filter((v) => v != null));
      let min = Math.min(...seen), max = Math.max(...seen);
      if (ret) { min = Math.min(min, 0); max = Math.max(max, 0); }
      const pad = (max - min || Math.abs(max) || 1) * 0.12;
      min -= pad; max += pad;
      const y = yScale({ min, max });
      const ticks = niceTicks(min, max);
      const dp = ret ? Math.max(0, -Math.floor(Math.log10((ticks[1] - ticks[0] || 0.01) * 100) + 1e-9)) : Math.max(2, -Math.floor(Math.log10(ticks[1] - ticks[0] || 0.01) + 1e-9));
      const axis = (/** @type {number} */ v) => (ret ? (Math.abs(v) < 1e-9 ? "0%" : `${v > 0 ? "+" : "−"}${(Math.abs(v) * 100).toFixed(dp)}%`) : v.toFixed(dp));
      const fmt = (/** @type {number} */ v) => (ret ? signedPct(v) : v.toFixed(4));
      const series = ret
        ? [{ token: "return", color: "#edeff1", width: 1.5, area: { base: 0, above: { line: "#10b981", fill: "rgba(16,185,129,0.12)" }, below: { line: "#ff6644", fill: "rgba(255,102,68,0.12)" } }, points: values.map((v, i) => ({ i, v })) }]
        : [{ token: "price", color: "#edeff1", width: 1.5, points: values.map((v, i) => ({ i, v })) }];
      return {
        days, values, n: days.length, fmt, y,
        svg: lineChartSvg({ n: days.length, y, grid: ticks.map(y), series }),
        yTicks: ticks.map((v) => ({ key: v, top: (1 - y(v)) * 100, label: axis(v) })),
        xTicks: edgeTicks(dateTicks(days.map((d) => d.date))),
      };
    },
    perfMove(/** @type {PointerEvent} */ ev) { const m = this.perfModel(); this.perfAt = nearestSample(m.days.map((_, i) => i), m.n, ev); },
    perfKey(/** @type {KeyboardEvent} */ ev) { this.perfAt = stepAt(ev, this.perfAt, this.perfModel().n); },
    perfPoint() {
      if (this.perfAt == null) return null;
      const m = this.perfModel();
      const i = Math.min(this.perfAt, m.n - 1);
      const v = m.values[i];
      const ret = this.chart === "return";
      return {
        left: (i / Math.max(1, m.n - 1)) * 100,
        // The hovered reading, as a point on the line in its own colour.
        top: v == null ? null : (1 - Math.max(0, Math.min(1, m.y(v)))) * 100,
        color: !ret ? "#edeff1" : v != null && v < 0 ? "#ff6644" : "#10b981",
        date: fmtDay(m.days[i].date), label: ret ? "Return" : "Share price", value: v == null ? DASH : m.fmt(v),
      };
    },
    perfLabel() {
      const m = this.perfModel();
      const last = m.values[m.n - 1];
      return `${this.chart === "return" ? "Return" : "Share price in USDC"}, ${fmtDay(m.days[0].date)} to ${fmtDay(m.days[m.n - 1].date)}. Latest: ${last == null ? DASH : m.fmt(last)}. Use the arrow keys to step through the days.`;
    },
    /** The figures under the chart, from the whole record. */
    perfFigs() { return returnsOf(this.hist); },
    signedPct,
    signedClass(/** @type {number | null} */ v) { return v == null || Math.abs(v) < 0.0005 ? "" : v > 0 ? "is-up" : "is-down"; },
    /** Holdings over time: each sleeve's share of net assets, stacked to 100%, in the sleeves' order and hues, as the table reads closed. */
    holdModel() {
      const days = rangeOf(this.hist, this.holdRange);
      const holds = this.m ? this.m.holdings : [];
      /** @type {{ key: string, label: string, hue: string, members: string[] }[]} */
      const keys = [];
      for (const h of holds) {
        const k = h.sleeve ?? "other";
        let g = keys.find((x) => x.key === k);
        if (!g) { g = { key: k, label: h.sleeve ? bucketLabel(h.sleeve) : "Other", hue: h.sleeve ? bucketHue(h.sleeve) : CASH_HUE, members: [] }; keys.push(g); }
        g.members.push(String(h.index));
      }
      keys.push({ key: "idle", label: "Cash (USDC)", hue: "#c2c9d8", members: ["idle"] });
      const share = (/** @type {Record<string, number> | null} */ w, /** @type {string[]} */ ms) => (w ? ms.reduce((t, k) => t + (w[k] ?? 0), 0) / 10_000 : 0);
      // Stepped: a day holds its weights across its own width, so a missing
      // day is an empty band, never a slope bridging it.
      const n = days.length;
      /** @type {number[]} */ const xs = [];
      /** @type {number[]} */ const at = [];
      days.forEach((_, i) => { xs.push((1000 * i) / n, (1000 * (i + 1)) / n); at.push(i, i); });
      const series = keys.map((k) => ({ token: k.key, color: k.hue, mark: "series", gaps: true, shares: at.map((i) => share(days[i].weights, k.members)) }));
      const lane = bandRuns(days.map((d) => this.regimeByDay[d.date] || null)).map((b) => ({ ...b, left: (b.from / n) * 100, width: ((b.to - b.from + 1) / n) * 100, color: REGIME[/** @type {keyof typeof REGIME} */ (b.state)] || "transparent" }));
      return { days, keys, n, share, lane, svg: shareChartSvg({ xs, series, fillOpacity: 0.85, edges: false, seams: false }), xTicks: edgeTicks(dateTicks(days.map((d) => d.date))) };
    },
    regimeLegend() {
      const on = new Set(this.holdModel().lane.map((b) => b.state));
      return [["risk_off", "Risk-off"], ["neutral", "Neutral"], ["risk_on", "Risk-on"]].filter(([k]) => on.has(k)).map(([k, label]) => ({ key: k, label, color: REGIME[/** @type {keyof typeof REGIME} */ (k)] }));
    },
    holdMove(/** @type {PointerEvent} */ ev) {
      const n = this.holdModel().n;
      const r = /** @type {HTMLElement} */ (ev.currentTarget).getBoundingClientRect();
      this.holdAt = Math.max(0, Math.min(n - 1, Math.floor(((ev.clientX - r.left) / Math.max(1, r.width)) * n)));
    },
    holdKey(/** @type {KeyboardEvent} */ ev) { this.holdAt = stepAt(ev, this.holdAt, this.holdModel().n); },
    holdPoint() {
      if (this.holdAt == null) return null;
      const m = this.holdModel();
      const i = Math.min(this.holdAt, m.n - 1);
      const w = m.days[i].weights;
      const reg = this.regimeByDay[m.days[i].date];
      return {
        left: ((i + 0.5) / m.n) * 100,
        // The hovered day's own column, lit across the bands.
        colLeft: (i / m.n) * 100,
        colWidth: 100 / m.n,
        date: fmtDay(m.days[i].date),
        regime: reg ? ({ risk_off: "Risk-off", neutral: "Neutral", risk_on: "Risk-on" })[/** @type {"risk_off"} */ (reg)] ?? "" : "",
        regimeColor: reg ? REGIME[/** @type {keyof typeof REGIME} */ (reg)] : "",
        rows: w ? m.keys.map((k) => ({ ...k, v: m.share(w, k.members) })).filter((k) => k.v > 0).map((k) => ({ ...k, pct: fmtPct1(k.v * 100) })) : [],
      };
    },
    holdLabel() {
      const m = this.holdModel();
      return `Each sleeve's share of net assets, stacked to 100%, ${fmtDay(m.days[0].date)} to ${fmtDay(m.days[m.n - 1].date)}, under the regime of each day. Use the arrow keys to step through the days.`;
    },
    /** A meta figure, or the dash while the fund cannot be read. @param {string} which */
    meta(which) {
      const m = this.m;
      if (!this.ready() || !m) return DASH;
      if (which === "price") return fmtPrice(m.price);
      if (which === "nav") return fmtUsd2(m.nav);
      if (which === "room") return fmtUsdc(m.room);
      return DASH;
    },
    full() { return this.ready() && this.m?.room === 0 && !this.m?.windDown; },
    // What the vault's state is called in the meta row: a stop names itself,
    // and with none the vault reads as the pilot its caps make it.
    status() {
      const m = this.m;
      if (!this.ready() || !m) return DASH;
      if (m.windDown) return "Winding down";
      if (m.queuePaused) return "Queue paused";
      if (m.depositsStopped) return "Deposits stopped";
      if (m.depositsPaused) return "Deposits paused";
      if (this.full()) return "Vault full";
      return "Pilot";
    },
    stopped() { const s = this.status(); return s !== "Pilot" && s !== DASH; },
    // The stop's sentence, the same words the deposit page gives (describe.js
    // stopOf), except a stop of deposits whose cause the API does not name.
    stop() {
      const m = this.m;
      if (!this.ready() || !m) return null;
      if (m.windDown || m.queuePaused || !m.keeperSet) {
        const s = stopOf({ ...m, keeperSet: m.keeperSet, settleBlocked: "" });
        // Exit in kind is not on this page until its terms are confirmed.
        return s ? { title: s.title, body: s.body.replace(/: withdraw them under Your position\./, " to their owners.").replace(/ Holders can exit in kind[^.]*\./, "") } : null;
      }
      if (m.depositsStopped) return { title: "Deposits are stopped", body: "New deposits cannot join a batch. Deposits already in the queue wait, and can be cancelled while this lasts. Redemptions still work." };
      if (m.depositsPaused) {
        const since = m.depositsPausedSince ? ` since ${fmtStamp(m.depositsPausedSince)}` : "";
        const until = m.depositsPausedUntil ? `, until ${fmtStamp(m.depositsPausedUntil)} at the latest` : "";
        return { title: "Deposits are paused", body: `The vault's signers have paused new deposits${since}${until}. Deposits already in the queue wait, and can be cancelled while this lasts.` };
      }
      if (this.full()) return { title: "Vault full", body: `The vault is at its ${fmtUsdc(m.tvlCap)} cap, so new deposits wait for room. Redemptions still work.` };
      return null;
    },
    pilotLine() {
      const m = this.m;
      return m ? `Deposits are capped at ${fmtUsdc(m.perDeposit)} each and ${fmtUsdc(m.tvlCap)} in all. The contracts have automated scans and no outside audit yet.` : "";
    },
    // Not current: a read that failed, or an index gone stale. The flow
    // feature switched off is neither (dormantLine).
    notCurrent() { return this.flow === "off" || (this.ready() && this.stale); },
    notCurrentLine() {
      return this.flow === "off" ? "The vault's figures could not be read." : `The figures are from ${fmtStamp(this.asOf)}.`;
    },
    updated() { return this.ready() && this.asOf ? `Last updated ${fmtStamp(this.asOf)}` : ""; },

    // An empty block's heading, by the read's state.
    nodata() {
      return { loading: "Loading", dormant: "No data yet", off: "No data available" }[this.flow] || "Not enough data yet";
    },
    // Performance: the share price is read once, now. No history is served.
    priceEmpty() {
      if (this.flow === "dormant") return { h: this.nodata(), d: "Shares are priced in USDC at each hourly batch." };
      if (this.flow === "off") return { h: this.nodata(), d: "The share price could not be read." };
      if (!this.ready()) return { h: this.nodata(), d: "" };
      return { h: this.nodata(), d: `Latest reading: ${fmtPrice(this.m?.price)} on ${fmtStamp(this.m?.navAt ?? this.asOf)}.` };
    },
    historyEmpty() {
      if (this.flow === "dormant") return { h: this.nodata(), d: "Deposits and redemptions move net assets at each hourly batch." };
      if (!this.ready()) return { h: this.nodata(), d: "" };
      return { h: this.nodata(), d: `Net assets today: ${fmtUsd2(this.m?.nav)}.` };
    },
    // The holdings' one line while the fund is not read: what it holds, or
    // that the read failed.
    holdingsLine() {
      if (this.flow === "dormant") return `Risk-off assets are lent on ${this.venueList()}; crypto is held as ${Object.values(TOKENS).map((t) => t.symbol).join(" and ")}.`;
      if (this.flow === "off") return "The vault's holdings could not be read.";
      return "";
    },
    venueList() { return this.venues().replace(/, ([^,]*)$/, " and $1"); },

    // Holdings.
    ringParts() {
      const m = this.m;
      if (!m) return [];
      const parts = m.holdings.map((h) => ({ key: h.key, hue: h.sleeve ? bucketHue(h.sleeve) : CASH_HUE, pct: h.weight ?? 0, series: !!h.sleeve }));
      parts.push({ key: "cash", hue: CASH_HUE, pct: m.cashPct ?? 0, series: false });
      return parts;
    },
    ringSvg() { return ringSvg(this.ringParts()); },
    // The ring, the legend and the table as one explorer, as the model
    // portfolio's ring (David, 4 Dec): what is under the pointer, on any of
    // the three, keeps its colour while the rest recede, and the ring's centre
    // names it. `hot` is a holding's key, "cash", or "s:" and a sleeve's key
    // for a sleeve row of the table. The ring is drawn once; focus is a class
    // on its arcs (syncArcs), so they fade rather than redraw.
    /** @type {string | null} */
    hot: null,
    /** Whether a holding (or "cash") is in focus. @param {string} key */
    inFocus(key) {
      const hot = this.hot;
      if (!hot || hot === key) return true;
      if (!hot.startsWith("s:")) return false;
      return this.m?.holdings.some((h) => h.key === key && (h.sleeve ?? "other") === hot.slice(2)) ?? false;
    },
    /** Whether a sleeve is in focus: itself, or one of its holdings. @param {any} g */
    sleeveInFocus(g) {
      const hot = this.hot;
      if (!hot) return true;
      return hot === `s:${g.key}` || g.holdings.some((/** @type {any} */ h) => h.key === hot);
    },
    /** @param {HTMLElement} host */
    syncArcs(host) {
      for (const arc of host.querySelectorAll("[data-sleeve]")) arc.classList.toggle("is-muted", !this.inFocus(arc.getAttribute("data-sleeve") || ""));
    },
    /** @param {PointerEvent} ev */
    overRing(ev) {
      const key = /** @type {Element} */ (ev.target)?.closest?.("[data-sleeve]")?.getAttribute("data-sleeve");
      if (key) this.hot = key;
    },
    // The ring's centre: what is in focus, else net assets.
    centre() {
      const m = this.m;
      const hot = this.hot;
      if (!m || !hot) return null;
      if (hot.startsWith("s:")) {
        const g = m.sleeves.find((x) => x.key === hot.slice(2));
        return g ? { pct: g.weight == null ? DASH : fmtPct1(g.weight), label: g.label } : null;
      }
      const l = this.legend().find((x) => x.key === hot);
      return l ? { pct: l.pct, label: hot === "cash" ? "Cash" : l.label.split(",")[0] } : null;
    },
    ringLabel() {
      const m = this.m;
      if (!m) return "Holdings: not available";
      const bits = this.legend().map((l) => `${l.label} ${l.pct}`);
      return `Holdings: ${bits.join(", ")}`;
    },
    legend() {
      const m = this.m;
      if (!m) return [];
      const rows = m.holdings.map((h) => ({
        key: h.key,
        label: h.sleeve === RISK_OFF ? `${h.name}, ${h.venue}` : h.name,
        hue: h.sleeve ? bucketHue(h.sleeve) : CASH_HUE,
        series: !!h.sleeve,
        pct: fmtPct1(h.weight),
        zero: h.weight === 0,
        value: "",
      }));
      return [{ key: "cash", label: "Cash (USDC)", hue: CASH_HUE, series: false, pct: fmtPct1(m.cashPct), zero: m.cashPct === 0, value: fmtUsd2(m.idle) }, ...rows];
    },
    hueStyle(/** @type {string} */ hue) { return `background:${hue}`; },
    // A lending venue's amount is in USDC, one for one with its value.
    amountOf(/** @type {any} */ h) { return h.qty != null ? h.qty : h.lending ? h.value : null; },
    // An amount in its own terms: USDC to the cent, a token to four places.
    fmtAmount(/** @type {any} */ h) {
      const v = this.amountOf(h);
      if (v == null) return DASH;
      return v.toLocaleString("en-US", { minimumFractionDigits: h.lending ? 2 : 4, maximumFractionDigits: h.lending ? 2 : 4 });
    },
    priceOf(/** @type {any} */ h) { return h.lending ? (h.value != null ? 1 : null) : h.price; },
    fmtUnitPrice(/** @type {number} */ v) { return v >= 1000 ? fmtUsd2(v) : v.toFixed(2); },
    /** Weight minus target, in percentage points, signed. @param {number | null} w @param {number} bps */
    driftText(w, bps) { return w == null ? DASH : signedPct((w - bps / 100) / 100); },
    driftClass(/** @type {number | null} */ w) { return w == null ? "is-empty" : ""; },
    // The ring's centre: net assets, compact, so it fits the ring; the strip above has it whole.
    navShort() {
      const v = this.m?.nav;
      if (v == null || !Number.isFinite(v)) return DASH;
      if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
      if (v >= 1e4) return `$${(v / 1e3).toFixed(1)}K`;
      return fmtUsd2(v);
    },
    // The holdings table opens a sleeve to its holdings; every sleeve starts closed.
    /** @type {Record<string, boolean>} */
    openSleeves: {},
    isOpen(/** @type {string} */ key) { return !!this.openSleeves[key]; },
    toggleSleeve(/** @type {string} */ key) { this.openSleeves = { ...this.openSleeves, [key]: !this.openSleeves[key] }; },
    // What a closed sleeve holds, in its Venue cell: the lending venues, or the tokens.
    inside(/** @type {any} */ g) {
      const names = g.holdings.map((/** @type {any} */ h) => (h.venue && h.venue !== "In the vault" ? h.venue : h.name));
      return [...new Set(names)].join(", ");
    },
    groupValue(/** @type {any} */ g) { return g.value == null ? DASH : fmtUsd2(g.value); },
    groupWeight(/** @type {any} */ g) { return g.weight == null ? DASH : fmtPct1(g.weight); },

    downloadCsv() {
      const m = this.m;
      if (!m) return;
      const q = (/** @type {unknown} */ v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const lines = [["Sleeve", "Holding", "Venue", "Amount", "Value (USD)", "Weight (%)", "Target (%)"].map(q).join(",")];
      for (const h of m.holdings) {
        lines.push([h.sleeve ? bucketLabel(h.sleeve) : "Other", h.name, h.venue, h.qty ?? "", h.value ?? "", h.weight ?? "", (h.targetBps / 100).toFixed(1)].map(q).join(","));
      }
      lines.push(["Not invested", "Cash (USDC)", "In the vault", m.idle ?? "", m.idle ?? "", m.cashPct ?? "", ""].map(q).join(","));
      const blob = new Blob([lines.join("\n") + "\n"], { type: "text/csv" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `robotmoney-vault-holdings-${String(this.asOf || "").slice(0, 10) || "latest"}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    },

    // Against the model portfolio.
    model() { return modelRows(this.dto, this.ready() ? this.m : null); },
    modelSince() { return this.dto?.asOf ? fmtDay(this.dto.asOf) : null; },
    modelCell(/** @type {any} */ r, /** @type {string} */ col) {
      if (col === "model") return fmtPct1(r.model);
      if (r.held === false) return "Not held";
      return fmtPct1(r[col]);
    },
    modelTotal(/** @type {string} */ col) {
      const rows = this.model();
      if (!rows.length && col !== "vault" && col !== "actual") return DASH;
      const m = this.m;
      if (col === "model") return fmtPct1(rows.reduce((s, r) => s + (r.model ?? 0), 0));
      if (col === "rescaled") return rows.some((r) => r.rescaled != null) ? fmtPct1(rows.reduce((s, r) => s + (r.rescaled ?? 0), 0)) : DASH;
      if (!this.ready() || !m) return DASH;
      if (col === "vault") return fmtPct1(m.targetBps / 100);
      if (col === "actual") return m.cashPct != null && m.allCash ? fmtPct1(100) : DASH;
      return DASH;
    },
    modelLede() {
      const m = this.m;
      if (!this.ready() || !m) return "";
      const own = m.sleeves.filter((s) => s.targetBps > 0);
      if (!own.length) return "";
      const names = own.map((s) => s.label.toLowerCase());
      const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
      const split = own.map((s) => (s.targetBps / 100).toLocaleString("en-US", { maximumFractionDigits: 1 })).join(" / ");
      return `The vault holds the model's ${word(own.length)} on-chain ${own.length === 1 ? "sleeve" : "sleeves"}, ${list}, at its own ${split} target.`;
    },

    // Fact sheet.
    vaultTargets() {
      const m = this.m;
      if (!this.ready() || !m) return [];
      return m.holdings.filter((h) => h.targetBps > 0).map((h) => ({ key: h.key, label: `${h.sleeve ? bucketLabel(h.sleeve) : "Other"}: ${h.sleeve === RISK_OFF ? `${h.name}, ${h.venue}` : h.name}`, pct: fmtPct1(h.targetBps / 100) }));
    },
    exitFee() { return this.ready() && this.m ? fmtFee(this.m.exitFeeBps) : DASH; },
    venues() { return [...new Set(Object.values(VENUES))].sort().join(", "); },
    every(/** @type {number} */ s) { return s === 3600 ? "Hourly" : `Every ${Math.round(s / 60)} minutes`; },
    span(/** @type {number} */ s) { return s % 3600 === 0 ? `${s / 3600} ${s === 3600 ? "hour" : "hours"}` : `${Math.round(s / 60)} minutes`; },
    async copy(/** @type {string} */ which, /** @type {string} */ addr, /** @type {HTMLElement} */ el) {
      await copyAddr(addr, el);
      this.copied = which;
      setTimeout(() => { if (this.copied === which) this.copied = ""; }, 2000);
    },
  }));
}
