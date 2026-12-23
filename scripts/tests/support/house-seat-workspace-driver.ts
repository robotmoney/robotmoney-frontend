// Runs INSIDE a container of the participant image's base, as root
// (scripts/tests/integration/house-seat-container.test.ts; issue 1971). It plays
// the participant and prints one `RESULT <json>` line. Every run is the shipped
// code with the image's run user; only the agent binary, the API and the drafts
// are stand-ins. CONSTRUCTED TEST DATA throughout.
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runHarness } from "../../agent/participant/agent-harness.ts";
import { judgeOne, type JudgeClientConfig, type PendingJudging } from "../../agent/participant/judge-client.ts";
import { loadPersona } from "../../agent/participant/personas.ts";
import { DEFAULT_WORKSPACE_ROOT, processesOf, readRunAs, SHARED_TEMP_DIRS } from "../../agent/participant/run-as.ts";
import { runTake } from "../../agent/participant/take-runner.ts";
import { api, authors, goodDraft, houseConfig, stubOpenCode, work } from "./house-harness.ts";
import { configSearch } from "./private-root.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const runAs = readRunAs(process.env)!;
const OUT = "/probe";
mkdirSync(OUT);
chmodSync(OUT, 0o777);

/** Every entry under `dir` on its own file system, with its owner. */
function entries(dir: string, dev = lstatSync(dir).dev): { path: string; uid: number }[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    const st = lstatSync(path);
    if (st.dev !== dev) return [];
    return [{ path, uid: st.uid }, ...(st.isDirectory() ? entries(path, dev) : [])];
  });
}
const shared = SHARED_TEMP_DIRS.filter((d) => existsSync(d));
const left = (): string[] => shared.flatMap((d) => entries(d)).filter((e) => e.uid === runAs.uid).map((e) => e.path);

// What everyone can write in this image, whatever its name.
const find = Bun.spawnSync(["find", "/", "(", "-path", "/proc", "-o", "-path", "/sys", "-o", "-path", "/repo", "-o", "-path", OUT, ")", "-prune", "-o", "-type", "d", "-perm", "-0002", "-print"]);
const openDirs = find.stdout.toString().split("\n").filter((l) => l !== "");

// Another user's files: root's, and a third uid's. One directory of root's is open to all.
const temp = tmpdir();
const planted = join(temp, "opencode.json");
writeFileSync(planted, "{}\n");
mkdirSync(join(temp, "of-root"));
chmodSync(join(temp, "of-root"), 0o777);
writeFileSync(join(temp, "of-root", "keep"), "x");
writeFileSync(join(temp, "of-third"), "x");
chownSync(join(temp, "of-third"), 10_002, 10_002);
const OTHERS = [planted, join(temp, "of-root"), join(temp, "of-root", "keep"), join(temp, "of-third")];
const others = (): string[] => OTHERS.filter((p) => existsSync(p));

const calls = api();

// ── A take whose run leaves files everywhere it can, and a process of its own session. ──
const LEAVE = [
  ...shared.map((d) => `touch ${d}/left-by-run && echo ${d} >> "$1"`),
  `mkdir -p ${temp}/run-dir/.opencode/plugin && echo '{}' > ${temp}/run-dir/opencode.json`,
  `echo x > ${temp}/of-root/left-by-run; ln -s ${planted} ${temp}/run-link`,
  `(setsid sh -c 'while :; do echo x > ${temp}/late-by-run; sleep 0.05; done' > /dev/null 2>&1 &)`,
  // A chain of processes that each fork the next and exit: no list of processes holds the live one.
  // Paced: the container's first process collects none of the dead ones, and a full process table stops the driver.
  `(setsid perl -e 'for (1..20000) { exit if fork; select(undef, undef, undef, 0.001); open(F, ">", "${temp}/late-by-chain"); close F }' > /dev/null 2>&1 &)`,
  // A process whose first thread ended while another one writes.
  `(setsid bun ${join(ROOT, "scripts/tests/support/leaderless-writer.ts")} ${temp}/late-by-thread > /dev/null 2>&1 &)`,
  `for i in $(seq 100); do [ -e ${temp}/late-by-chain ] && [ -e ${temp}/late-by-thread ] && break; sleep 0.05; done`,
  `ls ${temp} | grep '^late-by' >> ${OUT}/late`,
].join("\n");
// A participant died during an earlier run: its workspace and a file of it are still there, and so is a take that waits to be resent.
const dead = [join(DEFAULT_WORKSPACE_ROOT, "judge-dead01"), join(DEFAULT_WORKSPACE_ROOT, "judge-dead01", "notes"), join(temp, "dead-run")];
const waiting = join(DEFAULT_WORKSPACE_ROOT, "take-waiting");
mkdirSync(dead[0]!, { recursive: true });
for (const f of dead.slice(1)) writeFileSync(f, "x");
for (const f of dead) chownSync(f, runAs.uid, runAs.gid);
mkdirSync(waiting);
writeFileSync(join(waiting, "signed-submission.json"), "{}");
// A run that keeps signalling every process it may, the kill's own helper included.
const fighting = await runTake(houseConfig("/bin/false", { harness: false, persona: undefined, skillsPath: undefined, runAs, workspaceRoot: DEFAULT_WORKSPACE_ROOT, takeTimeoutMs: 30_000, takeCommand: ["perl", "-e", 'exit if fork; close STDOUT; close STDERR; setpgrp; kill("KILL", -1), kill("STOP", -1) while 1'] }), work);
const fight = { reason: fighting.reason, processes: processesOf(runAs.uid, "/proc", true) };
for (const f of dead) if (!existsSync(f)) f === dead[0] ? mkdirSync(f) : writeFileSync(f, "x");
for (const f of dead) chownSync(f, runAs.uid, runAs.gid);
const deadRun = join(OUT, "dead-seen");
const takes: Record<string, unknown> = {};
for (const how of ["normal", "timeout"]) {
  const wrote = join(OUT, `wrote-${how}`);
  const script = `for f in ${dead.join(" ")}; do [ -e "$f" ] && echo "$f"; done >> ${deadRun}\n${LEAVE}\n${how === "timeout" ? "setsid sleep 600 &\nsleep 600" : "echo done"}`;
  const cfg = houseConfig("/bin/false", { harness: false, persona: undefined, skillsPath: undefined, runAs, workspaceRoot: DEFAULT_WORKSPACE_ROOT, takeTimeoutMs: how === "timeout" ? 6_000 : 30_000, takeCommand: ["sh", "-c", script, "run", wrote] });
  const outcome = await runTake(cfg, work);
  const now = left();
  await Bun.sleep(200);
  takes[how] = { oneShot: outcome.oneShot, reason: outcome.reason, wrote: readFileSync(wrote, "utf8").trim().split("\n"), left: [...now, ...left()], processes: processesOf(runAs.uid, "/proc", true), others: others(), workspaces: readdirSync(DEFAULT_WORKSPACE_ROOT) };
}

// ── The real harness entrypoint, both attempts of one take. ──
const report = (n: string): string => [
  `id -u > ${OUT}/uid-${n}; pwd -P > ${OUT}/cwd-${n}; ls -A | sort > ${OUT}/files-${n}`,
  configSearch(join(OUT, `search-${n}`)),
  `for s in .opencode/skill/*; do [ -f "$s/SKILL.md" ] && basename "$s"; done | sort > ${OUT}/skills-${n}`,
  `[ -f analyst-sdk/package.json ] && touch ${OUT}/sdk-${n}`,
].join("\n");
const linesOf = (f: string): string[] => (existsSync(join(OUT, f)) ? readFileSync(join(OUT, f), "utf8").split("\n").filter((l) => l !== "") : []);
const seen = (n: string) => ({ uid: linesOf(`uid-${n}`)[0], cwd: linesOf(`cwd-${n}`)[0], files: linesOf(`files-${n}`), found: linesOf(`search-${n}.found`), skills: linesOf(`skills-${n}`), sdk: existsSync(join(OUT, `sdk-${n}`)) });

// The stub counts its calls in files the run user writes: beside the shared temp directory, or the cleanup takes them.
process.env.TMPDIR = OUT;
const stub = stubOpenCode([
  `${report("1")}\n${authors({ ...goodDraft(), limitPp: 40 })}\necho '{}' > opencode.json; echo '{}' > ${temp}/opencode.jsonc`,
  `${report("2")}\n${authors(goodDraft())}`,
]);
// The support helpers make their directories for their own uid only.
chmodSync(dirname(stub.bin), 0o777);
const cfg = houseConfig(stub.bin, { runAs, workspaceRoot: DEFAULT_WORKSPACE_ROOT });
chmodSync(cfg.skillsPath!, 0o755);
delete process.env.TMPDIR;
const outcome = await runTake(cfg, work);
const harness = { outcome, submits: calls.submits.length, runs: [seen("1"), seen("2")], left: left() };

// ── A persona judge on the same code. ──
const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const judgeConfig: JudgeClientConfig = {
  apiUrl: "http://api.test", token: "t", memberId: "m-judge", name: "j", endpoint: "http://models.test/v1", apiKey: "stub-key", timeoutMs: 60_000, reconnectMs: 1,
  identity: { publicKeyB64: "p", privateJwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as Record<string, unknown> },
  seatModel: "kimi-k3", persona: loadPersona("touchstone"), skillsPath: join(ROOT, "frontend", "public", "skills"), workspaceRoot: DEFAULT_WORKSPACE_ROOT, runAs,
};
const pending = {
  sessionId: "s-1", subjectId: "sub-a", date: "2026-12-22", judgingDeadlineAt: new Date(Date.now() + 600_000).toISOString(), judgingRequestedAt: null, model: "kimi-k3",
  input: { sessionId: "s-1", date: "2026-12-22", subjectId: "sub-a", subjectLabel: "A", brief: { prompt: "constructed" }, takes: [{ member_id: "m-a", member_name: "A", revision: 1, stance: "neutral", confidence: 0.7, body: "constructed", weights: null }], minTakes: 1, byStance: { neutral: 1 }, meanConfidence: 0.7, regimeSummary: null },
} as unknown as PendingJudging;
const answer = JSON.stringify({ rationale: "constructed", disagreements: [], release_safety: { release: "safe", concerns: [] }, scores: [{ member_id: "m-a", confidence: 1, deductions: { honesty: 0, soundness: 0 }, signals: [], evidence: "", figure: null }] });
const judgeBin = join(OUT, "judge-opencode");
writeFileSync(judgeBin, `#!/bin/bash\n${report("judge")}\necho x > ${temp}/left-by-judge\nbun '${join(ROOT, "scripts/tests/support/judge-reads.ts")}' "$PWD"\necho '${JSON.stringify({ type: "text", part: { type: "text", text: answer } })}'\n`, { mode: 0o755 });
const fetchImpl = (async () => Response.json({ ok: true, judgementId: 1 })) as unknown as typeof fetch;
const judged = await judgeOne(judgeConfig, pending, { fetchImpl, runHarnessImpl: (o) => runHarness({ ...o, executable: judgeBin }) });
const judge = { outcome: judged, run: seen("judge"), left: left(), workspaces: readdirSync(DEFAULT_WORKSPACE_ROOT) };

// ── The rule's red side: the old place, and a root a run could write. ──
Bun.spawnSync(["sh", "-c", `mkdir ${temp}/of-root/old && cd ${temp}/of-root/old\n${report("control")}`]);
let started = false;
const badRoot = join(temp, "takes");
const refusedTake = await runTake(houseConfig("/bin/false", { runAs, workspaceRoot: badRoot, takeCommand: ["sh", "-c", `touch ${OUT}/started`] }), work);
const refusedJudge = await judgeOne({ ...judgeConfig, workspaceRoot: badRoot }, pending, { fetchImpl, runHarnessImpl: async () => { started = true; throw new Error("started"); } });
const refused = { take: refusedTake, judge: refusedJudge, started: started || existsSync(join(OUT, "started")) };

console.log(`RESULT ${JSON.stringify({ openDirs, covered: shared, others: OTHERS, planted, late: readFileSync(join(OUT, "late"), "utf8").trim().split("\n"), takes, deadSeen: readFileSync(deadRun, "utf8"), fight, waiting: existsSync(join(waiting, "signed-submission.json")), harness, judge, control: seen("control"), refused })}`);
process.exit(0);
