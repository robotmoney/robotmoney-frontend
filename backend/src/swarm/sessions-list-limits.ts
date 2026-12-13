// The page size of GET /api/swarm/sessions: the default when no limit is
// passed and the largest limit accepted (parseSessionsLimit in domain.ts
// rejects anything outside 1..max with a 400).
//
// A leaf module with no imports, so the docs-parity test
// (scripts/tests/unit/swarm-sessions-paging-docs.test.ts) can read the numbers
// without loading domain.ts, which opens a database pool at import.
export const SESSIONS_LIST_DEFAULT_LIMIT = 20;
export const SESSIONS_LIST_MAX_LIMIT = 100;
