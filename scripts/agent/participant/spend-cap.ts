// THE PER-SEAT DAILY TOKEN CAP (house swarm seats spec §14, §12; issue 1913).
//
// One daily token cap per seat, in its credential entry. The seats share one
// model key (D103), so the provider's bill does not split by seat and this
// local count does. The long-running participant counts the tokens its runs
// report for the current UTC day (takes, retries and judgements together). At
// the cap it starts no run until the next UTC day and files nothing; the
// session then records the seat absent through the existing agent-health path.
//
// The count survives a restart two ways: it is written to a small file beside
// the take workspaces, and at boot it is seeded from the seat's own recorded
// usage for the day, served on GET /api/swarm/participants/health. The larger
// of the two wins, so a lost file or an unrecorded failed run never resets it
// to zero.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ROUTES } from "@robotmoney/contract";

/** The UTC calendar day of an instant, `YYYY-MM-DD`. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export interface SpendCapOptions {
  /** Tokens per UTC day. */
  cap: number;
  /** Where the count is kept across restarts. Omitted: memory only. */
  file?: string;
  now?: () => number;
  log?: (line: string) => void;
  /** Who, for the one log line. */
  label?: string;
}

export class SpendCap {
  readonly cap: number;
  private readonly file: string | undefined;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly label: string;
  private day: string;
  private tokens = 0;
  private loggedDay: string | null = null;

  constructor(options: SpendCapOptions) {
    if (!Number.isSafeInteger(options.cap) || options.cap <= 0) throw new Error("a daily token cap is a positive integer");
    this.cap = options.cap;
    this.file = options.file;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.log(line));
    this.label = options.label ?? "seat";
    this.day = utcDay(this.now());
    if (this.file !== undefined) {
      try {
        const saved = JSON.parse(readFileSync(this.file, "utf8")) as { day?: unknown; tokens?: unknown };
        if (saved.day === this.day && typeof saved.tokens === "number" && saved.tokens >= 0) this.tokens = saved.tokens;
      } catch {
        // No file yet, or one this process cannot read: the server seed covers it.
      }
    }
  }

  /** Roll to a new UTC day when the clock has passed midnight. */
  private roll(): void {
    const today = utcDay(this.now());
    if (today !== this.day) {
      this.day = today;
      this.tokens = 0;
    }
  }

  /** Tokens counted for today. */
  spent(): number {
    this.roll();
    return this.tokens;
  }

  /**
   * True when today's count has reached the cap: start no run. Logs one line
   * naming the cap the first time it is reached each day.
   */
  reached(): boolean {
    this.roll();
    const hit = this.tokens >= this.cap;
    if (hit && this.loggedDay !== this.day) {
      this.loggedDay = this.day;
      this.log(`[${this.label}] daily token cap ${this.cap} reached (${this.tokens} tokens on ${this.day} UTC): no run starts until the next UTC day`);
    }
    return hit;
  }

  /** Count a run's reported tokens. */
  add(tokens: number | undefined): void {
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return;
    this.roll();
    this.tokens += Math.round(tokens);
    this.persist();
  }

  /** Seed from a recorded total for `day` (the server's); the larger count wins. */
  seed(day: string, tokens: number): void {
    this.roll();
    if (day !== this.day || !Number.isFinite(tokens) || tokens <= this.tokens) return;
    this.tokens = Math.round(tokens);
    this.persist();
  }

  private persist(): void {
    if (this.file === undefined) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const temp = `${this.file}.tmp`;
      writeFileSync(temp, JSON.stringify({ day: this.day, tokens: this.tokens }), { mode: 0o600 });
      renameSync(temp, this.file);
    } catch {
      // The server seed still carries the recorded share across a restart.
    }
  }
}

/**
 * Seed a cap from the seat's own recorded usage for today, served on the
 * participant health route as `usageToday: { day, totalTokens }`. A failed read
 * leaves the cap as the file left it: an unknown answer is not zero spend.
 */
export async function seedSpendCapFromServer(
  cap: SpendCap,
  config: { apiUrl: string; token: string; memberId: string },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const res = await fetchImpl(`${config.apiUrl}${ROUTES.swarm.participants.health}?member=${encodeURIComponent(config.memberId)}`, {
      headers: { Authorization: `Bearer ${config.token}` },
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { usageToday?: { day?: unknown; totalTokens?: unknown } } | null;
    const day = body?.usageToday?.day;
    const total = body?.usageToday?.totalTokens;
    if (typeof day !== "string" || typeof total !== "number") return false;
    cap.seed(day, total);
    return true;
  } catch {
    return false;
  }
}
