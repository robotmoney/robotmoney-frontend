// Runs INSIDE a container of the participant image's base, as root
// (scripts/tests/integration/house-seat-container.test.ts; issue 1976). One
// judge is stopped at half its time and goes on in a second run. Between the two
// its run user leaves something where root writes next: `argv[2]` names what.
// The shipped judgeOne and runHarness; only the agent binary and the API are
// stand-ins. CONSTRUCTED TEST DATA throughout. Prints one `RESULT <json>` line.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHarness } from "../../agent/participant/agent-harness.ts";
import { judgeOne, type PendingJudging } from "../../agent/participant/judge-client.ts";
import { loadPersona } from "../../agent/participant/personas.ts";
import { DEFAULT_WORKSPACE_ROOT, readRunAs } from "../../agent/participant/run-as.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const OUT = "/probe";
mkdirSync(OUT);
chmodSync(OUT, 0o777);
// Root's own, outside every workspace. The last is open to all: the kernel lets any user link to such a file.
const outside = { file: join(OUT, "of-root"), dir: join(OUT, "dir-of-root"), open: join(OUT, "open-of-root") };
mkdirSync(outside.dir);
for (const f of [outside.file, outside.open, join(outside.dir, "keep")]) writeFileSync(f, "root's own");
chmodSync(outside.open, 0o666);

const CONFIG = ".opencode-seat.json";
const LEAVE: Record<string, string> = {
  symlink: `rm ${CONFIG}; ln -s ${outside.file} ${CONFIG}`,
  dangling: `rm ${CONFIG}; ln -s ${join(OUT, "new-file")} ${CONFIG}`,
  fifo: `rm ${CONFIG}; mkfifo ${CONFIG}`,
  directory: `rm ${CONFIG}; mkdir -p ${CONFIG}/sub; echo x > ${CONFIG}/sub/x; ln -s ${outside.dir} ${CONFIG}/link; mkfifo ${CONFIG}/pipe`,
  // Beside each, a hard link that must not be missed.
  badname: `touch $'\\xff-name'; mkdir $'\\xfe-dir'; echo x > $'\\xfe-dir/\\xff'; perl -e 'link("${outside.open}", "linked") or die $!'`,
  deep: `perl -e 'link("${outside.open}", "linked") or die $!'; for i in $(seq 30); do mkdir ${"n".repeat(200)} && cd -P ./${"n".repeat(200)} || exit 1; done; perl -e 'link("${outside.open}", "linked") or die $!'`,
  hardlink: `perl -e 'link("${outside.open}", "linked") or die $!'`,
};
const event = (e: unknown): string => `echo '${JSON.stringify(e)}'`;
const answer = JSON.stringify({ rationale: "constructed", disagreements: [], release_safety: { release: "safe", concerns: [] }, scores: [{ member_id: "m-a", confidence: 1, deductions: { honesty: 0, soundness: 0 }, signals: [], evidence: "", figure: null }] });
const bin = join(OUT, "judge-opencode");
writeFileSync(bin, `#!/bin/bash
case " $* " in
*" --session "*)
  [ -s prompt.txt ] && [ -s inputs/manifest.txt ] && [ -e .opencode/skill/house-judge-scoring/SKILL.md ] && touch ${OUT}/kept
  stat -c %u ${outside.open} > ${OUT}/owner
  stat -c '%F %u %a' ${CONFIG} > ${OUT}/config; cat ${CONFIG} >> ${OUT}/config
  ${event({ type: "text", sessionID: "ses_1", part: { type: "text", text: answer } })}
  exit 0;;
esac
bun '${join(ROOT, "scripts/tests/support/judge-reads.ts")}' "$PWD"
( ${LEAVE[process.argv[2]!]} ) && touch ${OUT}/left
sleep 4
${event({ type: "step_finish", sessionID: "ses_1", part: { type: "step-finish", reason: "tool-calls" } })}
sleep 600
`, { mode: 0o755 });

const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const runs: string[] = [];
const outcome = await judgeOne(
  {
    apiUrl: "http://api.test", token: "t", memberId: "m-judge", name: "j", endpoint: "http://models.test/v1", apiKey: "stub-key", timeoutMs: 8_000, reconnectMs: 1,
    identity: { publicKeyB64: "p", privateJwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as Record<string, unknown> },
    seatModel: "kimi-k3", persona: loadPersona("touchstone"), skillsPath: join(ROOT, "frontend", "public", "skills"), workspaceRoot: DEFAULT_WORKSPACE_ROOT, runAs: readRunAs(process.env)!,
  },
  {
    sessionId: "s-1", subjectId: "sub-a", date: "2026-12-22", judgingDeadlineAt: new Date(Date.now() + 600_000).toISOString(), judgingRequestedAt: null, model: "kimi-k3",
    input: { sessionId: "s-1", date: "2026-12-22", subjectId: "sub-a", subjectLabel: "A", brief: { prompt: "constructed" }, takes: [{ member_id: "m-a", member_name: "A", revision: 1, stance: "neutral", confidence: 0.7, body: "constructed", weights: null }], minTakes: 1, byStance: { neutral: 1 }, meanConfidence: 0.7, regimeSummary: null },
  } as unknown as PendingJudging,
  {
    fetchImpl: (async () => Response.json({ ok: true, judgementId: 1 })) as unknown as typeof fetch,
    runHarnessImpl: async (o) => {
      const r = await runHarness({ ...o, executable: bin });
      runs.push(r.status);
      return r;
    },
  },
);
const text = (f: string): string | null => (existsSync(f) ? readFileSync(f, "utf8") : null);
console.log(`RESULT ${JSON.stringify({
  outcome, runs, kept: existsSync(join(OUT, "kept")), workspaces: readdirSync(DEFAULT_WORKSPACE_ROOT), left: existsSync(join(OUT, "left")), config: text(join(OUT, "config")), ownerInSecondRun: text(join(OUT, "owner")),
  outside: { file: text(outside.file), dir: text(join(outside.dir, "keep")), open: text(outside.open), created: existsSync(join(OUT, "new-file")), uids: [outside.file, outside.dir, outside.open].map((f) => lstatSync(f).uid) },
})}`);
process.exit(0);
