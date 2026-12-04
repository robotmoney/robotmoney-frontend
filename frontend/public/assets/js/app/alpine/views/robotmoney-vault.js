// @ts-check
// /vault: the Robot Money Vault (rmFUND), the one vault on Base since 20 Nov
// 2026. It runs one execution of the model portfolio, tracking it with the
// assets it can hold on chain. View: views/robotmoney-vault.html. Design:
// VaultFinal and VaultFinalStates (RM-224, approved 30 Nov 2026).
//
// SOURCES, and only these (D97 keeps dashboards off browser chain reads, so
// nothing here reads Base; lib/deposit/chain.js is the deposit wallet's):
//   GET /api/public/flow/vault   the fund at the indexed block: net assets,
//                                shares, caps, holdings with their targets,
//                                liveness. 404 {"enabled":false} while the flow
//                                feature is off; every block keeps its frame.
//   GET /api/public/flow/health  how fresh the index is (ok, stale).
//   GET /api/dashboards/allocation  the model portfolio's targets in force.
//   GET /api/swarm/sessions?subject=robotmoney-vault  the swarm block.
//   lib/deposit/manifest.js      the fund and queue addresses, the venues by
//                                adapter, the queue's flow parameters.
// Not served yet, so drawn as empty states and never as sample figures: share
// price history, holdings over time, rebalances and pause history, and each
// holding's price, value and APY.
//
// Holding colours: each holding takes its SLEEVE's hue (bucketHue), so a
// colour means one thing on the page; holdings inside a sleeve read apart by
// name. Cash is not a sleeve and takes the neutral text tone, undeclared.
import { api, ROUTES } from "../../lib/api.js";
import { loadAllocationDto } from "../../lib/allocation-framework.js";
import { adviceCall, analystSeats } from "../../lib/judgements.js";
import { bucketHue, bucketLabel, bucketRank } from "../../lib/session-summary.js";
import { stanceColor, stanceStyle } from "../../lib/stance.js";
import { MANIFEST, DEFAULT_FLOW, VENUES } from "../../lib/deposit/manifest.js";
import { fmtUsdc, fmtPrice, fmtFee, shortAddr, SHARE_SYMBOL } from "../../lib/deposit/format.js";
import { addrHref, copyAddr } from "../../lib/deposit/addr.js";
import { stopOf } from "../../lib/deposit/describe.js";

const SUBJECT_ID = "robotmoney-vault";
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
/** A decimal string in base units as a number. @param {unknown} s @param {number} decimals */
const units = (s, decimals) => {
  const n = Number(s);
  return Number.isFinite(n) ? n / 10 ** decimals : null;
};
const isZero = (/** @type {unknown} */ s) => /^0+$/.test(String(s ?? ""));

const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const word = (/** @type {number} */ n) => WORDS[n] ?? String(n);
const cap = (/** @type {string} */ s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * @typedef {{ key: string, index: number, sleeve: string | null, name: string, venue: string, zero: boolean,
 *   qty: number | null, targetBps: number, active: boolean, value: number | null, weight: number | null }} Holding
 * @typedef {{ key: string, label: string, hue: string, model: number | null, rank: number, held: boolean | null,
 *   rescaled: number | null, vault: number | null, actual: number | null }} ModelRow
 */

/**
 * The fund as the page reads it, from the flow API's `vault` object.
 * Pure, so the unit tests and the page share it.
 * @param {any} v the flow API's `vault`
 */
export function vaultModel(v) {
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
        // venue owes is a value the API does not serve.
        /** @type {number | null} */
        qty: zero ? 0 : !lending && tok ? units(h?.held, tok.decimals) : null,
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
  const holdings = base.map((h) => ({ ...h, value: h.zero ? 0 : null, weight: h.zero && cashPct != null ? 0 : null }));
  const sleeves = [...new Set(holdings.map((h) => h.sleeve))].map((key) => {
    const own = holdings.filter((h) => h.sleeve === key);
    return {
      key: key ?? "other",
      label: key ? bucketLabel(key) : "Other",
      hue: key ? bucketHue(key) : CASH_HUE,
      targetBps: own.reduce((t, h) => t + h.targetBps, 0),
      /** @type {number | null} */
      value: own.every((h) => h.value != null) ? 0 : null,
      /** @type {number | null} */
      weight: own.every((h) => h.weight != null) ? 0 : null,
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
 * The swarm block from a session list: the newest session that published a
 * recommendation, its stance tally and the judge's call.
 * @param {any[]} sessions newest first
 */
export function swarmSummary(sessions) {
  const s = (sessions || []).find((x) => x?.swarmRecommendation && x.state !== "collecting");
  if (!s) return null;
  const rec = s.swarmRecommendation;
  const stances = Object.entries(rec.stances || {})
    .map(([k, n]) => [k, Number(n) || 0])
    .filter(([, n]) => /** @type {number} */ (n) > 0)
    .sort((a, b) => /** @type {number} */ (b[1]) - /** @type {number} */ (a[1]));
  const filed = Number(rec.quorum?.submitted) || stances.reduce((t, [, n]) => t + /** @type {number} */ (n), 0);
  const seats = analystSeats(rec);
  const top = stances.length ? /** @type {number} */ (stances[0][1]) : 0;
  const lead = stances.filter(([, n]) => n === top).map(([k]) => String(k));
  let tally = "";
  if (stances.length === 1) tally = `${filed === 1 ? "The one view is" : `All ${word(filed)} views are`} ${stances[0][0]}.`;
  else if (stances.length > 1) {
    const rest = stances.slice(1).map(([k, n]) => `${word(/** @type {number} */ (n))} ${k}`);
    const tail = rest.length === 1 ? ` and ${rest[0]}` : `, ${rest.slice(0, -1).join(", ")} and ${rest[rest.length - 1]}`;
    tally = `${cap(word(top))} of the ${word(filed)} views ${top === 1 ? "is" : "are"} ${stances[0][0]}${tail}.`;
  }
  const conf = Number(rec.meanConfidence);
  const confLine = Number.isFinite(conf) ? ` Mean self-rated confidence ${Math.round(conf * 100)}%.` : "";
  return {
    id: s.id,
    date: s.date,
    href: s.id ? `/swarm/sessions/${encodeURIComponent(s.id)}` : `/swarm/subjects/${SUBJECT_ID}`,
    lead,
    filed,
    seats,
    call: adviceCall(rec.release_safety),
    line: `${tally}${confLine}`.trim(),
  };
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
      const c = `<circle cx="21" cy="21" r="15.9155" fill="none" stroke="${p.hue}" stroke-width="4" pathLength="100" stroke-dasharray="${len.toFixed(2)} ${(100 - len).toFixed(2)}" stroke-dashoffset="${(-at).toFixed(2)}"${p.series ? ' data-mark="series"' : ""}></circle>`;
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
    /** @type {ReturnType<typeof swarmSummary>} */
    swarm: null,
    swarmState: "loading",
    chart: "price",
    copied: "",
    manifest: MANIFEST,
    flowParams: DEFAULT_FLOW,
    fmtDay, fmtStamp, fmtUsd2, fmtPct1, fmtQty, fmtUsdc, fmtPrice, shortAddr, addrHref, stanceStyle, stanceColor,
    shareSymbol: SHARE_SYMBOL,
    dash: DASH,

    init() {
      this.loadFlow();
      loadAllocationDto(location.hostname)
        // The shipped June manifest (a local host's fallback) is never the targets in force.
        .then((d) => { this.dto = d && !d.archived ? d : null; this.dtoState = this.dto ? "ok" : "off"; })
        .catch(() => { this.dtoState = "off"; });
      api.get(ROUTES.swarm.sessions, { subject: SUBJECT_ID, limit: "10" })
        .then((r) => { this.swarm = swarmSummary(r?.sessions || []); this.swarmState = this.swarm ? "ok" : "none"; })
        .catch(() => { this.swarmState = "off"; });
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
        this.m = vaultModel(r.vault);
        this.asOf = r.indexedThrough?.time ?? null;
        this.flow = "ok";
        this.stale = health?.status === "stale";
      } catch (e) {
        this.flow = flowDormant(e) ? "dormant" : "off";
      }
    },

    ready() { return this.flow === "ok" && !!this.m; },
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
    rebalanceLine() {
      const own = this.ready() && this.m ? this.m.sleeves.filter((g) => g.targetBps > 0) : [];
      if (!own.length) return "The vault trades toward its own target over risk-off assets and crypto.";
      return `The vault trades toward its target: ${own.map((g) => `${g.label.toLowerCase()} ${fmtPct1(g.targetBps / 100).replace(".0%", "%")}`).join(", ")}.`;
    },
    venueList() { return this.venues().replace(/, ([^,]*)$/, " and $1"); },

    // Holdings.
    ringParts() {
      const m = this.m;
      if (!m) return [];
      const parts = m.holdings.map((h) => ({ hue: h.sleeve ? bucketHue(h.sleeve) : CASH_HUE, pct: h.weight ?? 0, series: !!h.sleeve }));
      parts.push({ hue: CASH_HUE, pct: m.cashPct ?? 0, series: false });
      return parts;
    },
    ringSvg() { return ringSvg(this.ringParts()); },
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
    groupValue(/** @type {any} */ g) { return g.value == null ? DASH : fmtUsd2(g.value); },
    groupWeight(/** @type {any} */ g) { return g.weight == null ? DASH : fmtPct1(g.weight); },

    downloadCsv() {
      const m = this.m;
      if (!m) return;
      const q = (/** @type {unknown} */ v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const lines = [["Sleeve", "Holding", "Venue", "Quantity", "Market value (USD)", "Weight (%)", "Vault target (%)"].map(q).join(",")];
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
    rescaleTip() {
      const rows = this.model().filter((r) => r.rescaled != null);
      if (rows.length < 2) return "The model's target over the sleeves the vault holds, scaled up to 100%.";
      const from = rows.map((r) => fmtPct1(r.model).replace(".0%", "%")).join(" and ");
      const to = rows.map((r) => fmtPct1(r.rescaled)).join(" and ");
      return `The model's on-chain sleeves scaled up to 100%: ${from} become ${to}.`;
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
