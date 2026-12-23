// THE HARNESS SLOTS (house-swarm-seats-spec.md section 14, issue 1974).
//
// One agent harness run uses about 470 MB, and ten analysts start at the same moment. So a run first takes a slot. The
// egress proxy hands them out: one proxy runs per stack, every house seat already reaches it, and nothing else is shared.
//
// A SLOT IS AN OPEN CONNECTION. The participant opens `GET /__egress/slot` with its own seat token and keeps it open. The
// proxy writes a beat line until the slot is free, then `granted`. The slot is free again when the connection closes: the run
// ended, the participant crashed or its container was killed. No slot outlives its holder and nothing is stored.
//
// WHAT A RUN CAN DO WITH IT: nothing. Only the seat token takes a slot, and a run never holds it (a run token answers 407).
// A seat has one slot at most: a second request replaces its first, so no seat holds two or frees another seat's.
//
// WHEN THE PROXY STOPS: the holder sees its connection close and its run is killed (`signal`), because the next proxy starts
// with no slot taken. A participant that cannot reach the proxy waits UNREACHABLE_MS, then fails the attempt. It never runs
// without a slot, and it never waits past `maxWaitMs`.
import { connect, type Socket } from "node:net";

/** The control path of the egress proxy that hands out slots. */
export const EGRESS_SLOT_PATH = "/__egress/slot";
/** The most harness runs at once on one stack, analysts and judges together. */
export const HARNESS_SLOTS = 4;
/** How often the proxy writes to an open slot connection, and how long a silent one is trusted. */
export const SLOT_BEAT_MS = 10_000;
export const SLOT_SILENCE_MS = 60_000;
/** How long a participant tries to reach the proxy for a slot before the attempt fails. */
export const UNREACHABLE_MS = 5 * 60_000;
/** The longest one wait for a slot. Nine analysts ahead on two slots at 900 s each is 4500 s. */
export const MAX_SLOT_WAIT_MS = 4 * 3_600_000;

/** Slots kept for judges: one per harness judge, always leaving one for the analysts. */
export function judgeSlotsFor(slots: number, judges: number): number {
  return Math.max(0, Math.min(judges, slots - 1));
}

interface Holder { seat: string; judge: boolean; granted: boolean; grant: () => void; drop: () => void }

/**
 * PURE. The queue. Judges go first, and analysts together never hold the judges' slots, so a judge never waits for an
 * analyst's run. Within a role the order is first come, first served.
 */
export class HarnessSlots {
  private readonly holders: Holder[] = [];
  constructor(readonly slots: number, readonly judgeSlots: number) {}

  held(judge?: boolean): number {
    return this.holders.filter((h) => h.granted && (judge === undefined || h.judge === judge)).length;
  }
  waiting(): number {
    return this.holders.filter((h) => !h.granted).length;
  }
  /** Queue `seat`; `grant` is called when it has its slot. Returns the release, safe to call twice. */
  enter(seat: string, judge: boolean, grant: () => void, drop: () => void): () => void {
    const old = this.holders.find((h) => h.seat === seat);
    const mine: Holder = { seat, judge, granted: false, grant, drop };
    this.holders.push(mine);
    const leave = (h: Holder): void => {
      const i = this.holders.indexOf(h);
      if (i === -1) return;
      this.holders.splice(i, 1);
      this.fill();
    };
    if (old) {
      leave(old);
      old.drop();
    }
    this.fill();
    return () => leave(mine);
  }
  private fill(): void {
    for (const judge of [true, false]) {
      for (const h of this.holders.filter((x) => !x.granted && x.judge === judge)) {
        if (this.held() >= this.slots) return;
        if (!judge && this.held(false) >= this.slots - this.judgeSlots) break;
        h.granted = true;
        h.grant();
      }
    }
  }
}

export interface SlotOptions {
  /** The proxy base and the seat token (`ParticipantConfig.egress`). */
  url: string;
  token: string;
  /** The longest this caller may wait: a judge's stops at its judging deadline. Default MAX_SLOT_WAIT_MS. */
  maxWaitMs?: number;
  unreachableMs?: number;
  silenceMs?: number;
  /** Told once when the slot was not free at once. */
  onWait?: () => void;
}

/** A held slot. `signal` aborts when the slot is lost, and the run it covers must die then. */
export interface Slot { signal: AbortSignal; waitedMs: number; release: () => void }

/** Kept free at the end of a window for the gate, the key check and the submission. */
export const SUBMIT_MARGIN_MS = 15_000;
/** A run with less time than this is not started. */
export const MIN_RUN_MS = 30_000;
/** The same for a house judge: the fastest accepted run took about 198 s, so a shorter one is paid for and files nothing. */
export const MIN_JUDGE_RUN_MS = 180_000;

/** PURE. A run's timeout, cut to the time left before `deadlineMs`. Throws when too little is left for a useful run. */
export function timeLeftFor(timeoutMs: number, deadlineMs: number, now: number = Date.now(), minRunMs: number = MIN_RUN_MS): number {
  if (!Number.isFinite(deadlineMs)) return timeoutMs;
  const left = deadlineMs - SUBMIT_MARGIN_MS - now;
  if (left < Math.min(minRunMs, timeoutMs)) throw new Error(`too_late: ${Math.max(0, Math.round((deadlineMs - now) / 1000))} s are left before the deadline, too few for a useful run${minRunMs === MIN_RUN_MS ? "" : ` (${Math.round((minRunMs + SUBMIT_MARGIN_MS) / 1000)} s)`}; the run did not start`);
  return Math.min(timeoutMs, left);
}

/** What a run killed for a lost slot reports. */
export const LOST_SLOT = "the run lost its harness slot and was killed";

/** No slot was given; the run did not start. */
export class NoSlotError extends Error {}

type Try = { kind: "slot"; signal: AbortSignal; release: () => void } | { kind: "unreachable"; reason: string } | { kind: "late" };

function requestSlot(o: SlotOptions, waitMs: number, reached: () => void): Promise<Try> {
  const u = new URL(o.url);
  const lost = new AbortController();
  return new Promise((resolve) => {
    let text = "";
    let granted = false;
    const socket: Socket = connect(Number(u.port || 80), u.hostname);
    const end = (t: Try): void => {
      clearTimeout(timer);
      resolve(t);
      socket.destroy();
      if (granted) lost.abort();
    };
    const timer = setTimeout(() => end({ kind: "late" }), waitMs);
    socket.setTimeout(o.silenceMs ?? SLOT_SILENCE_MS, () => end({ kind: "unreachable", reason: "the egress proxy went silent" }));
    socket.on("connect", () => {
      const auth = Buffer.from(`participant:${encodeURIComponent(o.token)}`).toString("base64");
      socket.write(`GET ${EGRESS_SLOT_PATH} HTTP/1.1\r\nHost: ${u.host}\r\nAuthorization: Basic ${auth}\r\n\r\n`);
    });
    socket.on("data", (c: Buffer) => {
      if (granted) return;
      text = (text + c.toString("latin1")).slice(-4_096);
      if (/^HTTP\/1\.1 (?!200)\d/.test(text)) return end({ kind: "unreachable", reason: `the egress proxy answered ${text.split("\r\n")[0]}` });
      if (!text.includes("granted\n")) {
        if (text.includes("wait\n")) reached();
        return;
      }
      granted = true;
      clearTimeout(timer);
      resolve({ kind: "slot", signal: lost.signal, release: () => socket.destroy() });
    });
    socket.on("error", (err: Error) => end({ kind: "unreachable", reason: err.message }));
    socket.on("close", () => end({ kind: "unreachable", reason: "the egress proxy closed the connection" }));
  });
}

/** Wait for a slot. Throws NoSlotError past `maxWaitMs`, or when the proxy stays unreachable for `unreachableMs`. */
export async function takeSlot(o: SlotOptions): Promise<Slot> {
  const started = Date.now();
  const maxWaitMs = Math.min(o.maxWaitMs ?? MAX_SLOT_WAIT_MS, MAX_SLOT_WAIT_MS);
  let lastReached = started;
  let told = false;
  for (;;) {
    const left = maxWaitMs - (Date.now() - started);
    const got: Try = left <= 0 ? { kind: "late" } : await requestSlot(o, left, () => {
      lastReached = Date.now();
      if (!told) o.onWait?.();
      told = true;
    });
    if (got.kind === "slot") return { signal: got.signal, release: got.release, waitedMs: Date.now() - started };
    if (got.kind === "late") throw new NoSlotError(`no harness slot in ${Math.round(maxWaitMs / 1000)} s; the run did not start`);
    if (Date.now() - lastReached >= (o.unreachableMs ?? UNREACHABLE_MS)) throw new NoSlotError(`no harness slot: ${got.reason}; the run did not start`);
    await new Promise((r) => setTimeout(r, Math.min(1_000, o.unreachableMs ?? 1_000)));
  }
}

/** Run `fn` while holding a slot. Without an egress proxy there is no other seat to share a host with, and no slot. */
export async function withSlot<T>(egress: { url: string; token: string } | undefined, o: Omit<SlotOptions, "url" | "token">, fn: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  if (egress === undefined) return fn();
  const slot = await takeSlot({ ...o, ...egress });
  try {
    return await fn(slot.signal);
  } finally {
    slot.release();
  }
}
