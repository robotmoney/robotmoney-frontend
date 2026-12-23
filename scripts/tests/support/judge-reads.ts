// What a stub judge's run looks like when it reads its inputs (issue 1974): the
// outputs OpenCode 1.18.1's read tool gives, one per file. The integration test
// house-seat-egress.test.ts runs the same check on the real tool's output.
// `bun judge-reads.ts <workspace>` prints them as the events of a run.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolOutput } from "../../agent/participant/agent-harness.ts";
import { SESSION_DATA_FILE } from "../../agent/participant/judge-files.ts";

/** One read of `filePath`: lines from `offset`, cut at 2,000 characters each, up to `limit`. */
export function readTool(filePath: string, offset = 1, limit = 2_000): ToolOutput {
  const lines = readFileSync(filePath, "utf8").split("\n");
  const shown = lines.slice(offset - 1, offset - 1 + limit).map((l, i) => `${offset + i}: ${l.length > 2_000 ? `${l.slice(0, 2_000)}... (line truncated to 2000 chars)` : l}`);
  return { tool: "read", input: { filePath }, output: [`<path>${filePath}</path>`, "<type>file</type>", "<content>", ...shown, "</content>"].join("\n") };
}

/** A run that reads its instructions and every input file it must be shown: session.json is for code, and the prompt forbids the read tool on it. */
export function readsEverything(workspace: string): ToolOutput[] {
  const dir = join(workspace, "inputs");
  return [join(workspace, "prompt.txt"), ...(existsSync(dir) ? readdirSync(dir).filter((f) => f !== SESSION_DATA_FILE).map((f) => join(dir, f)) : [])].map((f) => readTool(f));
}

if (import.meta.main) {
  for (const { tool, input, output } of readsEverything(process.argv[2]!)) {
    console.log(JSON.stringify({ type: "tool_use", part: { type: "tool", tool, state: { status: "completed", input, output } } }));
  }
}
