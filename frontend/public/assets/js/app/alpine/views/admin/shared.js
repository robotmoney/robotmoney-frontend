// @ts-nocheck — browser-facing plain JS predating the root tsconfig's checkJs
// coverage, the same pragma and the same reason as lib/api.js. This module
// entered the root TS program only when admin-api-error-text.test.ts began
// importing apiErrorText; it was never typechecked before that, so the pragma
// preserves the status quo rather than JSDoc-typing a 179-line view helper in
// passing. Typing it is the same follow-up api.js's header names.
// Shared admin-surface plumbing (issue #159): the login/token/403 contract every
// /admin/swarm/* and /admin/audit page follows, plus small formatting
// helpers. NOT an Alpine.data factory itself — each page's factory spreads
// `adminAuthState()` into its returned object literal and calls the shared
// methods from its own init()/load(). This mirrors the existing
// admin-jobs.js pattern (AC: "Admin login stores rm_admin_token in
// sessionStorage, sends X-Admin-Token on every admin request, and a mocked 403
// clears the token, stops polling, clears sensitive state, and renders the
// session-expired message.") without forcing every page through one giant
// Alpine component.
import { ROUTES } from "../../../lib/api.js";
import { startAuthentication } from "../../../lib/webauthn-client.js";

export const ADMIN_TOKEN_KEY = "rm_admin_token";

export function getStoredAdminToken() {
  return sessionStorage.getItem(ADMIN_TOKEN_KEY) || "";
}

/**
 * Common auth/session fields + methods for an admin page component. The
 * caller's `load()` (or equivalent) should call `this._token()` for the
 * header value and route any thrown ApiError through `this._handle403(e)`.
 */
export function adminAuthState() {
  return {
    authed: false,
    password: getStoredAdminToken(),
    loginError: null,
    passkeyLoading: false,
    sessionExpired: false,

    _token() {
      return sessionStorage.getItem(ADMIN_TOKEN_KEY) || this.password.trim();
    },

    // Validate the entered password against POST /api/admin/auth (same call
    // the queue dashboard's login makes); on ok, persist it and let the caller
    // load its own data.
    async loginAndLoad(loadFn) {
      this.loginError = null;
      this.sessionExpired = false;
      const token = this.password.trim();
      if (!token) { this.loginError = "Enter the admin password."; return; }
      const { api } = await import("../../../lib/api.js");
      try {
        await api.adminPost(ROUTES.admin.auth, token);
        sessionStorage.setItem(ADMIN_TOKEN_KEY, token);
        this.authed = true;
        await loadFn();
      } catch (e) {
        this.loginError = e.status === 403 ? "Incorrect admin password." : e.message;
      }
    },

    async loginWithPasskeyAndLoad(loadFn) {
      this.loginError = null;
      this.sessionExpired = false;
      this.passkeyLoading = true;
      const { api } = await import("../../../lib/api.js");
      try {
        const options = await api.adminGet(ROUTES.admin.webauthnAuthOptions);
        const asseResp = await startAuthentication({ optionsJSON: options });
        const verifyRes = await api.adminPost(ROUTES.admin.webauthnAuthVerify, null, asseResp);
        if (verifyRes.verified && verifyRes.token) {
          sessionStorage.setItem(ADMIN_TOKEN_KEY, verifyRes.token);
          this.authed = true;
          await loadFn();
        } else {
          this.loginError = "Passkey verification failed.";
        }
      } catch (e) {
        this.loginError = e.name === "NotAllowedError" ? "Passkey interaction cancelled." : e.message;
      } finally {
        this.passkeyLoading = false;
      }
    },

    // A stored token from a prior login in this tab → try to load straight
    // into the page; a 403 drops back to the login gate.
    async bootWithStoredToken(loadFn) {
      if (!this.password) return;
      try {
        this.authed = true;
        await loadFn();
      } catch (e) {
        if (e?.status === 403) this._handle403();
      }
    },

    // Fail-closed on any 403: clear the token, stop polling, clear sensitive
    // state, and surface "Session expired — sign in again."
    _handle403(stopPolling) {
      sessionStorage.removeItem(ADMIN_TOKEN_KEY);
      this.authed = false;
      this.sessionExpired = true;
      this.password = "";
      if (typeof stopPolling === "function") stopPolling();
      else if (typeof this.stopPolling === "function") this.stopPolling();
    },

    logout() {
      sessionStorage.removeItem(ADMIN_TOKEN_KEY);
      this.authed = false;
      this.password = "";
      this.sessionExpired = false;
      if (typeof this.stopPolling === "function") this.stopPolling();
    },
  };
}

// ── Formatting helpers shared across admin views ────────────────────────────

/**
 * The operator-facing sentence inside an ApiError.
 *
 * `ApiError` is built as `API <status>: <response body>` (lib/api.js), and
 * every admin route answers with a JSON envelope, so rendering `e.message`
 * puts `API 400: {"ok":false,"status":400,"error":"contactEmail must be a
 * valid email address"}` in front of an operator. The sentence is in there;
 * this pulls it out. A body that is not the envelope (a proxy's HTML 502, say)
 * falls back to the whole message, status prefix included, since nothing
 * better exists.
 */
export function apiErrorText(e) {
  // lib/api.js unwraps the API's `{ error }` envelope itself now (issue #968),
  // so the token is on the error rather than embedded in its message. Callers
  // COMPARE this value (`=== "stale_version"`), so the token has to come back
  // bare — with the prefixed message instead, every such branch silently took
  // its else arm. Pinned in scripts/tests/unit/admin-api-error-text.test.ts.
  if (typeof e?.reason === "string" && e.reason) return e.reason;
  const raw = String(e?.message ?? "");
  try {
    // Older shape, kept for any thrower that still embeds the envelope.
    const parsed = JSON.parse(raw.replace(/^API \d+:\s*/, ""));
    if (parsed && typeof parsed.error === "string" && parsed.error) return parsed.error;
  } catch (_) { /* not the JSON envelope */ }
  return raw;
}

export function fmtUtc(iso) {
  if (!iso) return "—";
  try {
    return new Date(iso).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
  } catch (_) {
    return String(iso);
  }
}

// Issue 1913: one seat's activity on the admin members list (AdminSeatActivity).
// `seat` is null for a seat the list has no activity for.
export function seatModelText(seat) {
  return seat?.model || "—";
}

export function seatLastSessionText(seat) {
  if (!seat || !seat.lastOutcome) return "—";
  const tokens = seat.lastSessionTokens == null ? "" : ` · ${Number(seat.lastSessionTokens).toLocaleString("en-US")} tokens`;
  return `${seat.lastOutcome}${tokens}`;
}

export function seatAbsencesText(seat) {
  return seat ? String(seat.absences) : "—";
}

export function fmtLocal(iso) {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString(undefined, {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    });
  } catch (_) {
    return String(iso);
  }
}

export function prettyJson(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch (_) { return String(value); }
}

/** Redact a raw JSON payload for display: drop keys that must never render. */
const REDACTED_KEYS = /token|authorization|header|cookie|secret|password|signature/i;
export function redactForDisplay(value) {
  if (Array.isArray(value)) return value.map(redactForDisplay);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = REDACTED_KEYS.test(k) ? "[redacted]" : redactForDisplay(v);
    }
    return out;
  }
  return value;
}
