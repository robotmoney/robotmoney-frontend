// Q34a-analytics-load-check (stage only, no production twin; tracking issue 1878): issue 1876's stage proof. During a
// scheduled analytics run on stage, no request to GET /api/analytics/raw-history, GET /api/analytics/committed-inputs
// or POST /api/analytics/vintages took 5 s or more and none answered db_saturated. At the v0.13.0 production cutover
// one vintages freeze ran 18 to 28 s after the api swap (issue 1876); PR 1880's migration 0147 drops the two foreign
// keys and the index that made each member insert read and dirty a cold ledger page. Issue 1876 names this step and the
// soak's R8.u (C17-soak-record, C21-soak-checks) as its release proof.
//
// The decision is v0.13.0's (issue 1829's proof of the same three routes): it reads the receipt the template's
// Q34a-analytics-load wrote in this run's directory and passes only when that window followed a real scheduled run and
// none of the three routes logged a slow request or a db_saturated answer. It is re-exported, not copied, so the two
// releases grade the receipt one way.
export { default, RECEIPT, routeProblems, ROUTES_1829 } from "../v0.13.0/analytics-load-check.ts";
