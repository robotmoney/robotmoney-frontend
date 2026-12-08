// The optimizer under the home page's market regime (David, 4 Dec 2026): the
// regime sets the risk-on share, and each of the six optimizers splits it
// across crypto, US equities and gold. One row a method, the same 100% bar
// each, by money or by risk (each asset's share of the split's volatility,
// the API's risk contributions over the last year), with the method's
// backtest return a year. The figures are /optimizers' own (one API, one
// set of names, lib/optimizer-engines.js), so the two pages never disagree.
// One read, made as the section nears the viewport, as the regime's is.
import { api, ROUTES } from "../../lib/api.js";
import { ASSET_SLEEVE, ENGINE_LABEL } from "../../lib/optimizer-engines.js";
import { bucketHue, bucketLabel } from "../../lib/session-summary.js";

const NEAR_VIEWPORT = "800px 0px";
const WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Dec 1". @param {string} iso */
const monthDay = (iso) => { const [, m, d] = String(iso).slice(0, 10).split("-").map(Number); return m && d ? `${MONTHS[m - 1]} ${d}` : ""; };
/** "Jun 2018". @param {string} iso */
const monthYear = (iso) => { const [y, m] = String(iso).slice(0, 10).split("-").map(Number); return y && m ? `${MONTHS[m - 1]} ${y}` : ""; };
/** @param {number} v a share, 0 to 1 @param {number} dp */
const pct = (v, dp = 0) => `${(v * 100).toFixed(dp)}%`;

/** @param {import("alpinejs").Alpine} Alpine */
export function registerHomeOptimizers(Alpine) {
  Alpine.data("homeOptimizers", () => {
    /** @type {IntersectionObserver | null} */ let near = null;
    return {
      /** @type {null | { share: number, rebalance: string, start: string, costBps: number | null, assets: string[], rows: { key: string, label: string, money: Record<string, number>, risk: Record<string, number>, cagr: number | null }[] }} */
      opt: null,
      optLoaded: false,
      optFailed: false,
      /** "money" | "risk" */
      split: "money",
      init() {
        if (!("IntersectionObserver" in globalThis)) { this.loadOpt(); return; }
        near = new IntersectionObserver((entries) => {
          if (!entries.some((e) => e.isIntersecting)) return;
          near?.disconnect();
          this.loadOpt();
        }, { rootMargin: NEAR_VIEWPORT });
        near.observe(this.$el);
      },
      destroy() { near?.disconnect(); },
      async loadOpt() {
        this.optFailed = false;
        try {
          const l = (await api.get(ROUTES.dashboards.optimizers))?.latest;
          const engines = Array.isArray(l?.engines) ? l.engines : [];
          const state = String(l?.regime_model?.state || "");
          const share = l?.label_share?.[state];
          if (!engines.length || !Number.isFinite(share)) throw new Error("no optimizers");
          this.opt = {
            share: Math.round(share * 100),
            rebalance: String(l.rebalance_date || ""),
            start: String(engines[0]?.stats?.start_date || ""),
            costBps: Number.isFinite(l.cost_bps) ? l.cost_bps : null,
            assets: (Array.isArray(l.assets) ? l.assets : Object.keys(ASSET_SLEEVE)).filter((a) => ASSET_SLEEVE[a]),
            rows: engines.map((/** @type {any} */ e) => ({
              key: String(e.key),
              label: ENGINE_LABEL[e.key] ?? String(e.key),
              money: e.money || {},
              risk: e.risk || {},
              cagr: Number.isFinite(e.stats?.cagr) ? e.stats.cagr : null,
            })),
          };
        } catch {
          this.optFailed = true;
        }
        this.optLoaded = true;
      },

      // ── words ─────────────────────────────────────────────────────────────
      optHead() { const n = this.opt?.rows.length ?? 0; return `${WORDS[n] ?? n} splits`; },
      optShare() { return this.opt ? `${this.opt.share}%` : ""; },
      optCap() {
        const on = monthDay(this.opt?.rebalance ?? "");
        const base = this.split === "risk" ? "Where each split's risk comes from" : "How each splits the risk-on share";
        return on ? `${base}, ${on}` : base;
      },
      optNote() {
        return this.split === "risk" ? "Each asset's share of the split's volatility, over the last year." : "Each asset's share of the money.";
      },
      optReturnTip() {
        const o = this.opt;
        if (!o) return "";
        const cost = o.costBps != null ? `, at ${(o.costBps / 100).toFixed(1)}% a trade` : "";
        return `Hypothetical: each method's rules on prices since ${monthYear(o.start)}${cost}. Past results do not predict future ones.`;
      },
      // The assets as the key reads them, each in its sleeve's hue.
      optKey() { return (this.opt?.assets ?? Object.keys(ASSET_SLEEVE)).map((a) => ({ key: a, label: bucketLabel(ASSET_SLEEVE[a]), hue: bucketHue(ASSET_SLEEVE[a]) })); },
      setSplit(/** @type {string} */ s) { this.split = s === "risk" ? "risk" : "money"; },

      // ── one row a method ──────────────────────────────────────────────────
      /** @param {any} r */
      segs(r) {
        const w = this.split === "risk" ? r.risk : r.money;
        return this.optKey()
          .map((a) => ({ ...a, v: Number(w[a.key]) || 0 }))
          .filter((s) => s.v > 0.0005)
          // A figure only where the segment can hold it.
          .map((s) => ({ ...s, text: s.v >= 0.1 ? pct(s.v) : "" }));
      },
      /** @param {any} r */
      barLabel(r) {
        const w = this.split === "risk" ? r.risk : r.money;
        return `${r.label}, ${this.split === "risk" ? "risk" : "money"}: ${this.optKey().map((a) => `${a.label} ${pct(Number(w[a.key]) || 0, 1)}`).join(", ")}`;
      },
      /** @param {any} r */
      cagrText(r) { return r.cagr == null ? "–" : pct(r.cagr, 1); },
    };
  });
}
