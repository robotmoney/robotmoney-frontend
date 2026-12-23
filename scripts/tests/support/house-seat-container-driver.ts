// Runs INSIDE a house seat container (scripts/tests/integration/house-seat-container.test.ts).
//
// The container is started the way the rendered compose starts a house seat:
// on the internal `house-egress` network only, as root (the participant image
// has no USER), with the seat's rendered env. This driver plays the long-running
// participant and prints one `RESULT <json>` line:
//
//   - direct: a plain TCP connect to the API and to a public address, around
//     the proxy. The internal network must refuse both.
//   - proxied: the participant's own GET through the egress proxy.
//   - run: the real runTake with the seat's run user. The one-shot is a probe
//     that dumps every /proc/<pid>/environ it can read, writes its workspace,
//     calls the API through the proxy on its own run credential, and resends
//     that credential as `participant`.
//   - control: the same probe started as the participant's own uid (no run
//     user), which must read the secrets: it proves the probe can see a leak.
import { connect } from "node:net";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import type { ParticipantConfig } from "../../agent/participant/main.ts";
import { readRunAs } from "../../agent/participant/run-as.ts";
import { createTakeWorkspace, runOneShot, runTake } from "../../agent/participant/take-runner.ts";

function tcp(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const s = connect({ host, port });
    const done = (what: string) => {
      s.destroy();
      resolve(what);
    };
    s.setTimeout(4_000, () => done("timeout"));
    s.once("connect", () => done("connected"));
    s.once("error", (err: NodeJS.ErrnoException) => done(err.code ?? err.message));
  });
}

// Not a shared temp directory: what a run leaves in one is removed when it ends (issue 1971).
const OUT = "/probe";
mkdirSync(OUT);
chmodSync(OUT, 0o777);
// $1 is a marker naming this probe's output files under OUT.
const PROBE = [
  `out="${OUT}/probe-$1"`,
  'id -u > "$out.uid"',
  'for p in /proc/[0-9]*; do cat "$p/environ" 2>/dev/null | tr "\\0" "\\n"; done > "$out.env"',
  'echo x > ./owned && echo yes > "$out.wrote"',
  // Its own credential through the proxy, then the same secret sent as `participant`.
  `bun -e 'const r = await fetch(process.env.RM_API_URL + "/api/swarm/brief", { proxy: process.env.HTTP_PROXY }); console.log(r.status)' > "$out.brief" 2>&1`,
  `bun -e 'const u = new URL(process.env.HTTP_PROXY); u.username = "participant"; const r = await fetch(process.env.RM_API_URL + "/api/swarm/submit", { method: "POST", body: "{}", proxy: u.toString() }); console.log(r.status)' > "$out.forged" 2>&1`,
].join("\n");

const read = (p: string): string | null => (existsSync(p) ? readFileSync(p, "utf8").trim() : null);

function probeResult(mark: string) {
  const base = `${OUT}/probe-${mark}`;
  return { uid: read(`${base}.uid`), env: read(`${base}.env`) ?? "", wrote: read(`${base}.wrote`), brief: read(`${base}.brief`), forged: read(`${base}.forged`) };
}

const env = process.env;
const apiUrl = env.RM_API_URL!;
const api = new URL(apiUrl);
const direct = { api: await tcp(api.hostname, Number(api.port)), internet: await tcp("1.1.1.1", 443) };

const proxiedRes = await fetch(`${apiUrl}/api/swarm/brief`, { proxy: env.HTTP_PROXY });
const proxied = { status: proxiedRes.status, body: await proxiedRes.text() };

const identity = JSON.parse(env.RM_MEMBER_IDENTITY!) as ParticipantConfig["identity"];
const config: ParticipantConfig = {
  apiUrl,
  name: env.RM_MEMBER_NAME!,
  kind: "agent",
  memberId: env.RM_MEMBER_ID!,
  token: env.RM_MEMBER_TOKEN!,
  identity,
  modelKey: env.RM_INFERENCE_KEY ?? "",
  takeCommand: ["sh", "-c", PROBE, "probe", "run"],
  pollIntervalMs: 1_000,
  takeTimeoutMs: 60_000,
  workspaceRoot: "/var/lib/rm/takes",
  egress: { url: env.RM_EGRESS_URL!, token: env.RM_EGRESS_TOKEN! },
  runAs: readRunAs(env),
};
const outcome = await runTake(config, { sessionId: "s-container", subjectId: "robotmoney-allocation", date: "2026-12-21" });

// The control: the same probe as the participant's own uid.
const ws = createTakeWorkspace("/var/lib/rm/control", "s-control", config.memberId);
await runOneShot(ws, ["sh", "-c", PROBE, "probe", "control"], { PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: ws.path, RM_API_URL: apiUrl }, 60_000);

console.log(`RESULT ${JSON.stringify({ direct, proxied, runAs: config.runAs ?? null, outcome, run: probeResult("run"), control: probeResult("control") })}`);
