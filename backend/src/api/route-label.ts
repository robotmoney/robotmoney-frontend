// The fixed name of the route a request asked for (issue 1907): its pattern in
// the contract's ROUTES, such as "/api/projects/:slug". A log line about another
// request names a route by this, so it never repeats what a caller put in a path.
import { ROUTES } from "@robotmoney/contract";

/** The label of a path no ROUTES entry matches. */
export const UNMATCHED_ROUTE = "other";

function templatesOf(node: unknown): string[] {
  if (typeof node === "string") return [node];
  return node !== null && typeof node === "object" ? Object.values(node).flatMap(templatesOf) : [];
}

const params = (template: string) => template.split("/").filter((s) => s.startsWith(":")).length;
const TEMPLATES = [...new Set(templatesOf(ROUTES))];
const FIXED = new Set(TEMPLATES.filter((t) => params(t) === 0));
/** Fewest parameters first, so the most literal pattern wins. */
const PATTERNS = TEMPLATES.filter((t) => params(t) > 0)
  .sort((a, b) => params(a) - params(b))
  .map((template) => ({ template, segments: template.split("/") }));

/** The ROUTES pattern `pathname` matches, or UNMATCHED_ROUTE. */
export function routeLabel(pathname: string): string {
  if (FIXED.has(pathname)) return pathname;
  const parts = pathname.split("/");
  const hit = PATTERNS.find(({ segments }) =>
    segments.length === parts.length && segments.every((s, i) => (s.startsWith(":") ? parts[i] !== "" : s === parts[i])));
  return hit?.template ?? UNMATCHED_ROUTE;
}
