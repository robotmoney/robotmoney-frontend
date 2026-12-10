// The swarm subject id of the allocation itself, in one place.
//
// `robotmoney-allocation` is a slug, not a uuid: it is the primary key of the
// framework subject in `swarm_subjects`, it appears in the session feed as
// `subjectId`, and it is the reader-facing URL of the subject's own page. Two
// surfaces need to agree about it — /allocation's link out to the sessions
// that review these weights, and the session filter — so it is a shared
// constant rather than a string typed out twice.
//
// It is matched by ID and never by `source.type === "framework"`: the type
// test needs every subject record fetched first, which is a request per
// subject before either page can draw a single row.
export const ALLOCATION_SUBJECT_ID = "robotmoney-allocation";

// The vault is a BOOK of holdings and keeps its own portfolio page (RM-114's
// rule). /allocation's Vault section links to it for the vault's own session
// record rather than reprinting it.
export const VAULT_SUBJECT_ID = "robotmoney-vault";

/** @param {{ subjectId?: string, state?: string } | null | undefined} s */
export function isPublishedAllocationSession(s) {
  return !!s && s.state === "published" && s.subjectId === ALLOCATION_SUBJECT_ID;
}

// The subjects the site lists. Since 7 Dec 2026 the swarm's public pages
// cover the Model Portfolio alone (David, with Lex): the vault, the RM
// Protocol Labs Treasury and Woon still convene, and their subject and
// session URLs still resolve for old links, but no list, nav or hub shows
// them. One set, so every list hides the same ones.
export const LISTED_SUBJECT_IDS = Object.freeze([ALLOCATION_SUBJECT_ID]);

/** @param {string | null | undefined} id */
export function isListedSubject(id) {
  return !!id && LISTED_SUBJECT_IDS.includes(id);
}

// The name the site prints for a subject. The API names the model portfolio
// "Robot Money Model Portfolio"; every page calls it "Model portfolio", as its
// own page does, so a crumb, an eyebrow and a link never disagree (David, 7 Dec
// 2026). Other subjects keep the name the API gives them.
/** @param {string | null | undefined} id @param {string | null | undefined} [name] */
export function subjectLabel(id, name) {
  return id === ALLOCATION_SUBJECT_ID ? "Model portfolio" : (name || id || "");
}

// The same name inside a sentence: "on the model portfolio", never "on Model portfolio".
/** @param {string | null | undefined} id @param {string | null | undefined} [name] */
export function subjectInSentence(id, name) {
  return id === ALLOCATION_SUBJECT_ID ? "the model portfolio" : (name || id || "");
}
