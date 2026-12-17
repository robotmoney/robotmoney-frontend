// Swarm REST handlers — thin transport over the domain layer. Used by the web
// frontend (reads) and as the sibling to the MCP write tools (the MCP server
// calls these under the hood). Returns {status, body} for the Bun router to send.
import { canonicalizeSubmission, ROUTES } from "@robotmoney/contract";
import * as ic from "../../swarm/domain.ts";
import * as judgements from "../../swarm/judgements.ts";
import { projectBriefResearchSignals } from "../../swarm/projections.ts";
import { handleSwarmAdmin } from "./swarm-admin.ts";
import { isRegistrablePublicKey, isValidEd25519PublicKey, PUBLIC_KEY_REFUSAL } from "../../lib/signing.ts";
import { saveRegimeSnapshots } from "../../analytics/store/regime-store.ts";
import { SERVED_REGIME_LINE, ledgerPublishedRegimeDays } from "../../analytics/cutover/ledger-current.ts";
import { parseSnapshots } from "./analytics.ts";
import { TRACK_RECORD_SUBJECT, TrackRecordUnavailable, getTrackRecord } from "../../analytics/report/track-record.ts";
import { bearer, hasAnalyticsProviderRole, isPrivileged } from "../auth.ts";
import {
  CONTACT_EMAIL_RE,
  isIsoDate,
  parseApply,
  parseRegisterMember,
  parseSigningDraft,
  parseSubmission,
  readJsonObject,
  requiredString,
  validateMemberProfile,
  validateSigningDraft,
  validateSubmission,
} from "../validation.ts";
import { SWARM_ROUTE_EXTENSIONS } from "./swarm/extensions.ts";

// bearer()/isPrivileged()/hasAnalyticsProviderRole() live in
// api/auth.ts (issue #106) so the /api/analytics boundary reuses the exact same
// constant-time credential idioms as this router.

// The swarm endpoint paths come from the shared contract (finding 019 —
// routes.js is the single source of truth for URLs; no literals here). Param
// routes are matched by compiling the contract template into a RegExp with the
// same per-segment strictness the old inline regexes had.
const C = ROUTES.swarm;
// ":param" → one path segment (default [^/]+; override for stricter params).
function templateRe(template: string, paramRe: Record<string, string> = {}): RegExp {
  return new RegExp(`^${template.replace(/:([a-zA-Z_]+)/g, (_, k: string) => paramRe[k] ?? "[^/]+")}$`);
}
const RE_SUBJECT_SNAPSHOTS = templateRe(C.subjectSnapshots); // /api/swarm/subjects/:id/snapshots
const RE_SUBJECT_TRACK_RECORD = templateRe(C.subjectTrackRecord); // /api/swarm/subjects/:id/track-record
const RE_SUBJECT = templateRe(C.subject); // /api/swarm/subjects/:id
const RE_MEMBER_TAKES = templateRe(C.memberTakes); // /api/swarm/members/:id/takes — checked before the plain member-detail route below, same reason as RE_SUBJECT_SNAPSHOTS vs RE_SUBJECT
const RE_MEMBER_JUDGEMENTS = templateRe(C.memberJudgements); // /api/swarm/members/:id/judgements — same ordering reason as RE_MEMBER_TAKES
const RE_MEMBER_PROFILE = templateRe(C.memberProfile); // /api/swarm/members/:id/profile — POST only, so no ordering conflict with the GET member-detail dispatcher below
const RE_MEMBER_AVATAR = templateRe(C.memberAvatar); // /api/swarm/members/:id/avatar (GET) — same ordering reason as RE_MEMBER_TAKES
// /api/swarm/sessions/:date/:subject — `:date` PINNED to a calendar date, not
// the default one-segment wildcard. Without that this two-segment pattern also
// matches every two-segment route under /sessions/, and it is tested before the
// extension handlers at the bottom of this dispatcher: it swallowed
// /api/swarm/sessions/<uuid>/consensus-receipt (issue #754) and answered
// "no session on <uuid> for subject consensus-receipt" instead of letting the
// receipt handler see it. The parameter really is a date in every caller and
// in the contract's own comment, so the pattern says so.
const RE_SESSION = templateRe(C.session, { date: "\\d{4}-\\d{2}-\\d{2}" });
// /api/swarm/sessions/:id — ONE segment, so it cannot overlap the
// two-segment date/subject form above; the order of the two tests below is
// therefore incidental rather than load-bearing.
const RE_SESSION_BY_ID = templateRe(C.sessionById);
// /api/swarm/sessions/:id/judgements — tested AFTER RE_SESSION below, so a
// date-shaped first segment keeps meaning (date, subject) exactly as before;
// the id is screened as a uuid in the domain layer.
const RE_SESSION_JUDGEMENTS = templateRe(C.sessionJudgements);
const RE_JUDGEMENT = templateRe(C.judgement); // /api/swarm/judgements/:id
const RE_MEMO = templateRe(C.memo, { id: "\\d+" }); // /api/swarm/memos/:id (numeric only, as before)
const ADMIN_PREFIX = C.admin.action.replace(":action", ""); // /api/swarm/admin/

// The member a request's bearer authenticates, or null (issue 1921): a still-
// collecting session's take or memo reads in full only for its own author. The
// operator token is no member key, so it resolves to null and reads sealed.
async function viewerMemberId(req: Request): Promise<string | null> {
  const token = bearer(req);
  return token ? ic.memberIdForToken(token) : null;
}

// Returns { status, body }, a raw Response (the avatar route — real image
// bytes, not JSON), or null if the path isn't a swarm route.
export async function handleSwarm(req: Request, url: URL): Promise<{ status: number; body: unknown } | Response | null> {
  const p = url.pathname;
  const m = req.method;

  if (m === "GET" && p === C.members) {
    const [members, roster] = await Promise.all([ic.getMembers(), ic.getRosterCapacity()]);
    return { status: 200, body: { members, ...roster } };
  }
  // Checked BEFORE the single-segment member-detail route below — a bare
  // `.startsWith` there would otherwise swallow `/members/:id/avatar` too
  // (its `.split("/").pop()` would read "avatar" as the member id).
  if (m === "GET" && RE_MEMBER_AVATAR.test(p)) {
    const id = decodeURIComponent(p.split("/")[4] ?? "");
    const avatar = await ic.getMemberAvatarBytes(id);
    if (!avatar) return new Response("not found", { status: 404 });
    // Bytes are immutable once uploaded (a re-upload overwrites the row and
    // the caller mints a fresh ?v= cache-bust token in avatar.path — see
    // admin.ts's uploadMemberAvatarAdmin), so this exact URL's response can
    // be cached hard; long max-age is safe because the query string, not the
    // path, is what changes on a new upload.
    return new Response(new Uint8Array(avatar.bytes), {
      status: 200,
      headers: {
        "Content-Type": avatar.contentType,
        "Content-Length": String(avatar.bytes.byteLength),
        "Cache-Control": "public, max-age=31536000, immutable",
        "Last-Modified": avatar.uploadedAt.toUTCString(),
      },
    });
  }
  // Checked BEFORE the single-segment member-detail route below — a bare
  // `.startsWith` there would otherwise swallow `/members/:id/takes` too (its
  // `.split("/").pop()` would read "takes" as the member id).
  if (m === "GET" && RE_MEMBER_TAKES.test(p)) {
    const id = decodeURIComponent(p.split("/")[4] ?? "");
    const limitRaw = url.searchParams.get("limit");
    try {
      return { status: 200, body: await ic.getMemberTakes(id, limitRaw ? Number(limitRaw) : undefined, await viewerMemberId(req)) };
    } catch (e) {
      return { status: 400, body: { error: e instanceof Error ? e.message : "invalid request" } };
    }
  }
  // Same placement, same reason: before the member-detail catch-all below.
  if (m === "GET" && RE_MEMBER_JUDGEMENTS.test(p)) {
    const id = decodeURIComponent(p.split("/")[4] ?? "");
    const limitRaw = url.searchParams.get("limit");
    try {
      return { status: 200, body: await judgements.getMemberJudgements(id, limitRaw ? Number(limitRaw) : undefined) };
    } catch (e) {
      return { status: 400, body: { error: e instanceof Error ? e.message : "invalid request" } };
    }
  }
  if (m === "GET" && p.startsWith(`${C.members}/`)) {
    // #687: an unresolvable ref is a deliberate 404, not a 200 with a null
    // body — a crawler with the old slug indexed must not be told the page is
    // fine (the mistake #603 made). The 404 is also what makes this request
    // fail api.get() on the frontend, so memberProfile.init() falls through to
    // its archive fallback and, only once THAT misses too, renders the
    // committee roster in place instead of a blank profile.
    const member = await ic.getMember(decodeURIComponent(p.split("/").pop()!));
    return { status: member ? 200 : 404, body: member ?? { error: "not found" } };
  }
  if (m === "GET" && RE_SUBJECT_SNAPSHOTS.test(p)) {
    const id = decodeURIComponent(p.split("/")[4] ?? "");
    // Both opt-in (issue #869c): omitting them returns every snapshot,
    // unchanged from before either param existed.
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw ? Number(limitRaw) : undefined;
    const before = url.searchParams.get("before") ?? undefined;
    return { status: 200, body: { snapshots: await ic.getSubjectSnapshots(id, { limit, before }) } };
  }
  if (m === "GET" && RE_SUBJECT_TRACK_RECORD.test(p)) {
    // Issue 1772: the model portfolio's paper track record, recomputed per read.
    const id = decodeURIComponent(p.split("/")[4] ?? "");
    if (id !== TRACK_RECORD_SUBJECT) return { status: 404, body: { error: `no track record for subject ${id}; only ${TRACK_RECORD_SUBJECT} has one` } };
    try {
      return { status: 200, body: await getTrackRecord() };
    } catch (e) {
      if (e instanceof TrackRecordUnavailable) return { status: 503, body: { error: e.message } };
      throw e;
    }
  }
  if (m === "GET" && RE_SUBJECT.test(p)) {
    const id = decodeURIComponent(p.split("/")[4] ?? "");
    return { status: 200, body: await ic.getSubject(id) };
  }
  if (m === "GET" && p === C.sessions) {
    const state = url.searchParams.get("state") ?? undefined;
    const full = url.searchParams.get("full") === "1";
    const limitRaw = url.searchParams.get("limit");
    const cursor = url.searchParams.get("cursor") ?? undefined;
    const subject = url.searchParams.get("subject") || undefined;
    const search = url.searchParams.get("search") || undefined;
    try {
      return {
        status: 200,
        body: await ic.listSessions({ state, subject, search, full, limit: limitRaw ? Number(limitRaw) : undefined, cursor }),
      };
    } catch (e) {
      return { status: 400, body: { error: e instanceof Error ? e.message : "invalid request" } };
    }
  }
  if (m === "GET" && p === C.openSession) return { status: 200, body: await ic.getOpenSession() };
  if (m === "GET" && p === C.openSessions) return { status: 200, body: { sessions: await ic.getOpenSessions() } };
  if (m === "GET" && RE_SESSION_BY_ID.test(p)) {
    const id = p.split("/").pop() ?? "";
    const r = await ic.getSessionById(decodeURIComponent(id), await viewerMemberId(req));
    return { status: r ? 200 : 404, body: r ?? { error: "not found" } };
  }
  if (m === "GET" && RE_SESSION.test(p)) {
    const [, , , , date, subject] = p.split("/");
    const r = await ic.getSession(decodeURIComponent(date), decodeURIComponent(subject), await viewerMemberId(req));
    return { status: r ? 200 : 404, body: r ?? { error: "not found" } };
  }
  // A judgement is a public record of its own (swarm/judgements.ts states the
  // rule): the session's list, and one judgement by id.
  if (m === "GET" && RE_SESSION_JUDGEMENTS.test(p)) {
    const r = await judgements.getSessionJudgements(decodeURIComponent(p.split("/")[4] ?? ""));
    return { status: r ? 200 : 404, body: r ?? { error: "not found" } };
  }
  if (m === "GET" && RE_JUDGEMENT.test(p)) {
    const r = await judgements.getPublicJudgement(decodeURIComponent(p.split("/")[4] ?? ""));
    return { status: r ? 200 : 404, body: r ?? { error: "not found" } };
  }
  if (m === "GET" && p === C.brief) {
    // `?session=` is the unambiguous handle (migration 0028 keys a brief on its
    // session), and `?date=&subject=` stays supported unchanged for every
    // published member client and doc — it resolves to the LATEST session of
    // that day, matching GET /api/swarm/sessions/:date/:subject.
    //
    // researchSignals is projected to references by default (issue #869): the
    // embed is ~980 KB of a brief a member reasons over in under 3 KB, and
    // this is a READ-time projection so it also shrinks briefs published
    // before this shipped, with no backfill. ?include=researchSignals opts
    // back into the legacy embedded shape.
    const includeResearchSignals = (url.searchParams.get("include") ?? "")
      .split(",").map((s) => s.trim()).includes("researchSignals");
    const session = url.searchParams.get("session");
    if (session) {
      const brief = await ic.getBriefBySession(decodeURIComponent(session));
      const body = brief && projectBriefResearchSignals(brief, includeResearchSignals);
      return { status: body ? 200 : 404, body: body ?? { error: "no brief for that session" } };
    }
    const date = url.searchParams.get("date") ?? "";
    const subject = url.searchParams.get("subject") ?? "";
    // date/subject reach a `date` column cast in ic.getBrief; an invalid date
    // used to raise there and surface as a 500 (issue #868).
    if (!isIsoDate(date) || !subject) {
      return { status: 400, body: { error: "session, or date (YYYY-MM-DD) and subject, required" } };
    }
    const brief = await ic.getBrief(date, subject);
    const body = brief && projectBriefResearchSignals(brief, includeResearchSignals);
    return { status: body ? 200 : 404, body: body ?? { error: "no brief for that day and subject" } };
  }

  // get_signing_payload: return the exact canonical bytes the member must sign.
  if (m === "POST" && p === C.signingPayload) {
    const raw = await readJsonObject(req);
    const res = validateSigningDraft(raw);
    if (!res.ok) return { status: 400, body: { error: res.error } };
    // The same weights rule submit applies (ic.weightsRefusal), so a draft this
    // route signs is not one submit then refuses for its weights.
    const refused = await ic.weightsRefusal(res.data.subjectId, res.data.date, res.data.weights);
    if (refused) return { status: refused.status, body: { error: refused.error } };
    // …and the same view rule (issue 1811), against the session the draft
    // names, or the day's brief when it names none.
    const sessionId = typeof raw?.sessionId === "string" ? raw.sessionId.trim().toLowerCase() : undefined;
    const viewRefused = await ic.viewRefusal({ ...res.data, sessionId });
    if (viewRefused) return { status: viewRefused.status, body: { error: viewRefused.error } };
    return { status: 200, body: { canonical: canonicalizeSubmission(res.data) } };
  }

  // Memo: post (member-authenticated) and get (public read).
  if (m === "POST" && p === C.memos) {
    const token = bearer(req);
    if (!token) return { status: 401, body: { error: "missing bearer token" } };
    const b = await readJsonObject(req);
    const sessionId = b && requiredString(b, "sessionId", 100);
    const body = b && requiredString(b, "body", 50_000);
    if (!b || !sessionId || !body) return { status: 400, body: { error: "sessionId and body required" } };
    const res = await ic.postMemo(token, {
      sessionId,
      title: typeof b.title === "string" ? b.title.slice(0, 300) : undefined,
      body,
    });
    return { status: res.status, body: res };
  }
  if (m === "GET" && RE_MEMO.test(p)) {
    const id = Number(p.split("/").pop());
    const memo = await ic.getMemo(id, await viewerMemberId(req));
    return { status: memo ? 200 : 404, body: memo ?? { error: "not found" } };
  }

  // Self-service profile fill-in (issue #325): apply only ever collects
  // {name, contact, lens?, publicKey} (§11 R6, deliberately minimal — D21), so
  // this is the only path by which an admitted member acquires a
  // tagline/mandate/biases/voiceMd/mode/operator/avatar. Bearer-authenticated,
  // same actor as memos/submit above; the path :id must be the token's OWN
  // member id (checked in the domain layer) — it can never write another
  // member's profile. Partial: only the fields present in the body change.
  if (m === "POST" && RE_MEMBER_PROFILE.test(p)) {
    const token = bearer(req);
    if (!token) return { status: 401, body: { error: "missing bearer token" } };
    const id = decodeURIComponent(p.split("/")[4] ?? "");
    const res = validateMemberProfile(await readJsonObject(req));
    if (!res.ok) return { status: 400, body: { error: res.error } };
    const updated = await ic.updateMemberProfile(token, id, res.data);
    return { status: updated.status, body: updated };
  }

  // Token verification (used by the MCP OAuth token endpoint to validate
  // member credentials). Returns 200 with memberId if the bearer token is
  // valid, 401 otherwise.
  if (m === "GET" && p === C.verifyToken) {
    const token = bearer(req);
    if (!token) return { status: 401, body: { error: "missing bearer token" } };
    const memberId = await ic.memberIdForToken(token);
    if (!memberId) return { status: 401, body: { error: "invalid token" } };
    return { status: 200, body: { memberId } };
  }

  // Member onboarding (`register`) and the admin dispatcher below are ADMIN
  // routes: isPrivileged() — an admin session, the operator's store token or
  // the claimed password — in every env, with no env token and no insecure
  // opt-out (D52 (1)). This closes the unauthenticated identity-takeover /
  // state-drive holes. Role definitions live in api/auth.ts (issue #106).

  // PUBLIC onboarding (§11 R1-R6, setup-gated apply): a prospective member
  // submits {name, contact, lens?, publicKey, signature} — an rmpc signature
  // over the canonical application payload, verified against the submitted
  // key before anything is recorded. The server — never the client — mints
  // the member id and returns it. The member is recorded as 'applied' (NOT
  // active) with an INACTIVE key — it cannot submit until an admin activates
  // it. Re-applying with the SAME key refreshes the pending record; it can
  // NEVER overwrite an already-admitted member's key (that's admin).
  if (m === "POST" && p === C.apply) {
    const b = parseApply(await readJsonObject(req));
    // Say what a valid application IS, not just that this one wasn't. This is
    // the first response an unfamiliar client gets — measured live, every
    // real member-agent in the §11 R8 eval probes this endpoint with `{}`
    // before it builds anything — and `apply` is the one swarm route whose
    // audience is, by design, a program that has never seen our source.
    // §11.3 E7: the eval reports on our instructions, and an API's own errors
    // are part of them.
    if (!b) {
      return {
        status: 400,
        body: {
          error: "valid name, contact, publicKey, and signature required",
          expects: { name: "string", contact: "string", lens: "string (optional)", publicKey: "base64 ed25519 public key", signature: "base64 ed25519 signature" },
          signatureCovers:
            "the canonical application payload: JSON.stringify of {name, contact, lens?, publicKey} " +
            "with the keys in EXACTLY that order, `lens` omitted entirely when absent, no whitespace and no trailing newline",
        },
      };
    }
    // Shared with validateMemberAdminPatch (issue #567) so apply and the admin
    // edit route can never disagree about what an address is.
    if (!CONTACT_EMAIL_RE.test(b.contact)) {
      // No notification rides on this address (D50: there is no activation
      // email). It is the operator's way to reach an applicant, nothing more.
      return { status: 400, body: { error: "valid contact email required" } };
    }
    if (!await isValidEd25519PublicKey(b.publicKey)) {
      // Also the refusal for the 14 low-order point encodings (issue #789):
      // WebCrypto imports them, but one public constant then verifies as a
      // signature over any message, so such a key may never be registered.
      // Same sentence as the three admin/privileged writing paths — they are
      // refusing the same thing.
      return { status: 400, body: { error: PUBLIC_KEY_REFUSAL } };
    }
    const res = await ic.applyMember(b);
    return { status: res.status, body: res };
  }

  // Role-gated regime write: ONLY the analytics-provider may persist the
  // regime — and it is a genuine SUBMISSION gate (issue #361 Phase 4, docs/
  // decisions.md D25, §9.6): the provider COMPUTES on its own infrastructure
  // and submits finished snapshots here; this API validates and persists,
  // and never recomputes server-side (the previous shape — a trigger that ran
  // the classifier inside the API process — made the "independent producer"
  // an execution alias rather than an actor). Payload shape and validation
  // are exactly the ones a terminal run package's `regimeSnapshots` carries
  // ({ snapshots: RegimeSnapshotRow[] }, one shared parseSnapshots);
  // persistence is the same idempotent upsert on (date). This door predates
  // issue #978's snapshot layer and still writes the current view with no run
  // behind it, unlike POST /api/analytics/run-packages. So it refuses, with no
  // write, any day a frozen run already published (issue 1182, D83, folded-in
  // issue 999), selected from the ledger exactly as the regime endpoint
  // selects it: the served line (issue 1791), the line of
  // CURRENT_REGIME_VERSION. A row it replaced there would put numbers in the
  // brief that the report the brief binds to does not contain.
  if (m === "POST" && p === C.regime) {
    if (!(await hasAnalyticsProviderRole(req))) return { status: 403, body: { error: "analytics-provider role required" } };
    const parsed = parseSnapshots(await readJsonObject(req));
    if (!Array.isArray(parsed)) return { status: 400, body: { error: parsed.error } };
    const published = new Set(await ledgerPublishedRegimeDays(undefined, SERVED_REGIME_LINE));
    const owned = parsed.filter((s) => published.has(s.date)).map((s) => s.date);
    if (owned.length > 0) {
      return {
        status: 409,
        body: { error: "a frozen regime run already published these days; a published day is never rewritten (D83)", dates: owned.slice(0, 10) },
      };
    }
    await saveRegimeSnapshots(parsed);
    return { status: 200, body: { ok: true, saved: parsed.length } };
  }

  // Onboarding (privileged alias): register a member's public key and mint a
  // bearer token in one shot (apply + activate combined). Kept for the smoke/E2E
  // harness. Privileged because it can rotate/replace an existing member's key.
  if (m === "POST" && p === C.register) {
    if (!(await isPrivileged(req))) return { status: 403, body: { error: "onboarding requires admin authorization" } };
    const b = parseRegisterMember(await readJsonObject(req));
    if (!b) return { status: 400, body: { error: "valid memberId, name, and publicKey required" } };
    // Issue #789 — the SAME gate the public apply route applies, not the old
    // `length >= 16` plausibility check. This route INSERTs into
    // swarm_member_keys (domain.ts registerMember), so §11 R3's "can never be
    // registered" has to be enforced here too; being privileged makes a
    // low-order key an operator/harness accident rather than an attack, and an
    // accident that silently seats an unverifiable member is exactly the case
    // worth a named 400.
    if (!isRegistrablePublicKey(b.publicKey)) return { status: 400, body: { error: PUBLIC_KEY_REFUSAL } };
    // registerMember now enforces SWARM_ROSTER_CAP; a refused over-cap
    // admission returns { ok:false, status, error } (rolled back, member NOT
    // added) — surface that status instead of a misleading 201, mirroring the
    // admin activate route below.
    const registered = await ic.registerMember(b);
    if ("ok" in registered) return { status: registered.status, body: registered };
    return { status: 201, body: registered };
  }

  // Admin surface (issue #152): topics/members/roster/lifecycle/audit — owns
  // its own sub-resource paths (subjects/members/applications/sessions/audit)
  // under the SAME admin prefix, checked first so it never falls into the
  // single-segment dispatcher below. Returns null (falls through) for any
  // path it doesn't own.
  if (p.startsWith(ADMIN_PREFIX)) {
    const adminSurface = await handleSwarmAdmin(req, url);
    if (adminSurface) return adminSurface;
  }

  // Admin lifecycle. Drives a session for smokes/E2E.
  if (m === "POST" && p.startsWith(ADMIN_PREFIX)) {
    if (!(await isPrivileged(req))) return { status: 403, body: { error: "admin authorization required" } };
    const action = p.split("/").pop();
    const b = await readJsonObject(req) ?? {};
    switch (action) {
      case "activate": {
        const memberId = requiredString(b, "memberId", 100);
        if (!memberId) return { status: 400, body: { error: "memberId required" } };
        const res = await ic.activateMember(memberId);
        return { status: res.status, body: res };
      }
      // The former `reset` action — a TRUNCATE of swarm_sessions,
      // swarm_briefs and swarm_recommendations (with memos following by
      // CASCADE) — is REMOVED. It existed so a smoke could re-run "today's"
      // session on a throwaway database, and it destroyed real published
      // history the moment a stack was pointed at a persistent one. An
      // ephemeral database is deleted or inspected as a whole; no endpoint
      // wipes rows.
      // The former `regime` action — the ADMIN_TOKEN classifier path that ran
      // runAnalytics inside the API process — is REMOVED (issue #361 Phase 4):
      // docs/architecture.md's authz model says admin credentials never
      // substitute for the analytics role, and regime data now only ever
      // arrives as a provider SUBMISSION (POST /api/swarm/regime above, or
      // the typed /api/analytics ingestion routes). The independent producer
      // owns its own cadence; neither this dispatcher nor `enqueue-job` can
      // create a consumer-worker analytics job. An old caller reaching for the
      // removed action falls through to the 404 default — loud, not silent.
      // THE SUBJECT AND SESSION DOORS THAT BYPASSED THE EPOCH MODEL ARE GONE
      // (issue #1026, scheduler spec §2.3, §4 and §6.2). Each wrote state the
      // scheduler waits on without the event that tells it so:
      //
      //   subject    upserted an ACTIVE subject with no `subject.changed`, so
      //              the clock never heard of it until its next rebuild.
      //   open       inserted a `scheduled` session — a state §4.1 abolishes.
      //   brief      moved a session to `collecting` on a window the API chose
      //              off this process's clock, not the subject's grid (§2.2).
      //   close      closed a window with no epoch binding and no captured
      //   aggregate  judge mode or judging duration (§4.3, §4.4), which is the
      //   publish    NULL-mode source the judge-server work traced; and
      //              published with no judging outcome at all.
      //
      // The replacements are the admin subject routes (create, update,
      // deactivate — each publishing `subject.changed` in its own transaction)
      // and the five `epochs/*` transitions. 410, not 404: the verbs were real
      // and their absence is deliberate, so a stale client is told where to go
      // rather than that it mistyped a URL.
      case "subject":
        return {
          status: 410,
          body: {
            error: "the subject action is gone: create a subject with POST /api/swarm/admin/subjects, which publishes " +
              "subject.changed so the scheduler opens its first epoch (system-scheduler-spec.md §3, §6.2)",
          },
        };
      case "open":
      case "brief":
      case "close":
      case "aggregate":
      case "publish":
        return {
          status: 410,
          body: {
            error: `the ${action} action is gone: sessions open, close and settle only through the epoch transitions ` +
              "(POST /api/swarm/admin/epochs/{open,turnover,aggregate,request-judging,finalize}), which system-scheduler " +
              "drives on the subject's grid (system-scheduler-spec.md §4)",
          },
        };
      // Seed the reference-shaped smoke fixtures (subject snapshot the
      // portfolio donut reads + trailing regime history for the sparkline) so the
      // LIVE session path renders the same charts as the committed archive.
      // Idempotent.
      //
      // FIXTURES ONLY, NEVER A SUBJECT. `ensureSmokeSubjectFixtures` upserts the
      // subject row, and on a missing subject that upsert is an INSERT of an
      // active subject with no `subject.changed` — the same bypass the
      // `subject` action above was removed for. So an unknown subject is
      // refused here: it must be created through the admin subject route first.
      case "subject_fixtures": {
        const id = requiredString(b, "id", 100);
        const name = requiredString(b, "name", 200);
        const date = typeof b.date === "string" ? b.date.slice(0, 10) : undefined;
        if (!id || !name) return { status: 400, body: { error: "id and name required" } };
        if (!(await ic.getSubject(id))) {
          return {
            status: 404,
            body: { error: "subject not found: create it with POST /api/swarm/admin/subjects before seeding its fixtures" },
          };
        }
        return { status: 200, body: await ic.ensureSmokeSubjectFixtures(id, name, date) };
      }
      case "enqueue-job": {
        // GONE WITH THE QUEUE IT FED (issue #1026 W4). This endpoint inserted a
        // `swarm.%` row for one of six lifecycle actions. No handler for any of
        // them is registered any more (worker/handlers/index.ts) and no lane
        // claims them (worker/lanes.ts), so an insert here would be a row that
        // sits pending forever while the caller waits on a state it can never
        // reach — worse than a refusal.
        //
        // Per system-scheduler-spec.md §4.4 settlement is "not scheduled — a
        // chain the scheduler drives through the API, each step as soon as the
        // previous one returns", so the replacement is the epoch routes driven
        // by `system-scheduler`, not a queued job. 410, not 404: the action was
        // real and its absence is deliberate.
        return {
          status: 410,
          body: {
            error: "enqueue-job is gone: session lifecycle steps are no longer queue jobs — " +
              "system-scheduler drives them through the epoch routes (system-scheduler-spec.md §4.4)",
          },
        };
      }
      default: return { status: 404, body: { error: "unknown admin action" } };
    }
  }

  // submit (scoped + signed)
  if (m === "POST" && p === C.submit) {
    const token = bearer(req);
    if (!token) return { status: 401, body: { error: "missing bearer token" } };
    const res = validateSubmission(await readJsonObject(req));
    if (!res.ok) return { status: 400, body: { error: res.error } };
    const subRes = await ic.submitRecommendation(token, res.data);
    return { status: subRes.status, body: subRes };
  }

  // Submit dry run (RM-178): the body submit takes, every check submit runs,
  // nothing written. A credential is refused as submit refuses it (401/403);
  // past that the verdict is the 200 body, so a body submit would refuse before
  // any check runs comes back as a failed `fields` check, not a 400.
  if (m === "POST" && p === C.submitDryRun) {
    const token = bearer(req);
    if (!token) return { status: 401, body: { error: "missing bearer token" } };
    if (!(await ic.memberIdForToken(token))) return { status: 401, body: { error: "unknown member token" } };
    const res = validateSubmission(await readJsonObject(req));
    if (!res.ok) return { status: 200, body: ic.dryRunFieldsRefusal(res.error) };
    const verdict = await ic.dryRunSubmission(token, res.data);
    const credential = verdict.checks.find((c) => c.check === "token" && !c.ok);
    if (credential) return { status: credential.status!, body: { error: credential.error } };
    return { status: 200, body: verdict };
  }

  // Pre-registered, concern-owned extension points keep the onboarding routes
  // (#205) and public receipt routes (#207) in disjoint modules. Both handlers
  // are no-ops until their owning issues implement the documented contracts.
  for (const handleExtension of SWARM_ROUTE_EXTENSIONS) {
    const result = await handleExtension(req, url);
    if (result) return result;
  }

  return null;
}
