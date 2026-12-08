// Q42-deposit-early-access/C30-deposit-early-access (PR 1656, RM-146; tracking issue 1785): the site serves the Robot
// Money Vault deposit page, and its early access gate is on (GATE_ON stays true in this release: opening the page to
// everyone is out of scope). Read-only: GETs through the public origin, after the release's own bundle is live.
//
// WHAT IT REQUIRES:
//   - /deposit and /views/deposit.html answer 200, and the view mounts the gate, depositGate();
//   - /assets/js/app/lib/deposit/access.js answers 200 and declares `export const GATE_ON = true;`.
import type { VersionCheck } from "../../version-check.ts";

export const VIEW_MARKER = 'x-data="depositGate()"';
export const GATE_LINE = "export const GATE_ON = true;";

type Answer = { status: number; text: string };

/** PURE. Why the deposit page is not served behind its early access gate; empty when it is. */
export function depositProblems(route: Answer, view: Answer, access: Answer): string[] {
  const out: string[] = [];
  if (route.status !== 200) out.push(`/deposit answered ${route.status}, not 200`);
  if (view.status !== 200) out.push(`/views/deposit.html answered ${view.status}, not 200`);
  else if (!view.text.includes(VIEW_MARKER)) out.push("/views/deposit.html does not mount the early access gate, depositGate()");
  if (access.status !== 200) out.push(`/assets/js/app/lib/deposit/access.js answered ${access.status}, not 200`);
  else if (!access.text.split("\n").some((l) => l.trim() === GATE_LINE)) out.push(`access.js does not declare "${GATE_LINE}": the gate is off or the file is not this release's`);
  return out;
}

export default (async (ctx) => {
  const t = Date.now();
  const route = await ctx.http(`/deposit?rm-v0120-deposit=${t}`);
  const view = await ctx.http(`/views/deposit.html?rm-v0120-deposit=${t}`);
  const access = await ctx.http(`/assets/js/app/lib/deposit/access.js?rm-v0120-deposit=${t}`);
  return { found: { routeStatus: route.status, viewStatus: view.status, accessStatus: access.status }, problems: depositProblems(route, view, access) };
}) satisfies VersionCheck;
