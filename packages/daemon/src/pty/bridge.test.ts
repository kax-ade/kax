import { describe, expect, it } from "vitest";
import type { PtyChannel } from "../adapter/index.js";
import type { BinaryFrameHeaderMsg, DaemonEventMsg, PtyActivityMsg, PtyOutputMsg, PtySnapshotMsg } from "@cadre/protocol";
import { decodeBinaryFrame, encodeBinaryFrame } from "@cadre/transport";
import {
  DEFAULT_PTY_COALESCE_MS, DEFAULT_PTY_IDLE_DEBOUNCE_MS, MAX_PENDING_BATCH_BYTES, PtyBridge,
  type BridgeActivityMsg, type PtyBridgeOptions, type PtySubscriber,
} from "./bridge.js";

const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "utf8"));
const fromB64 = (data: string): string => Buffer.from(data, "base64").toString("utf8");

/** Deterministic timers: nothing here should depend on wall-clock scheduling. */
function fakeClock(): { schedule: (cb: () => void, ms: number) => () => void; advance: (ms: number) => void } {
  let now = 0;
  const timers: { at: number; cb: () => void; dead: boolean }[] = [];
  return {
    schedule: (cb, ms) => {
      const timer = { at: now + ms, cb, dead: false };
      timers.push(timer);
      return () => { timer.dead = true; };
    },
    advance: (ms) => {
      const target = now + ms;
      for (;;) {
        const due = timers.filter((t) => !t.dead && t.at <= target).sort((a, b) => a.at - b.at)[0];
        if (due === undefined) break;
        due.dead = true;
        now = due.at;
        due.cb();
      }
      now = target;
    },
  };
}

interface FakeChannel extends PtyChannel {
  emit: (text: string) => void;
  emitBytes: (chunk: Uint8Array) => void;
  pauses: () => number;
  resumes: () => number;
  listeners: () => number;
}

function fakeChannel(options: { pausable?: boolean } = {}): FakeChannel {
  const listeners: ((chunk: Uint8Array) => void)[] = [];
  let pauses = 0;
  let resumes = 0;
  const channel: FakeChannel = {
    cols: 80, rows: 24, pid: 7,
    onData(listener) {
      listeners.push(listener);
      return () => { listeners.splice(listeners.indexOf(listener), 1); };
    },
    write() {},
    emit: (text) => { for (const l of [...listeners]) l(bytes(text)); },
    emitBytes: (chunk) => { for (const l of [...listeners]) l(chunk); },
    pauses: () => pauses,
    resumes: () => resumes,
    listeners: () => listeners.length,
  };
  if (options.pausable !== false) {
    channel.pause = () => { pauses += 1; };
    channel.resume = () => { resumes += 1; };
  }
  return channel;
}

class Sink {
  readonly frames: DaemonEventMsg[] = [];
  readonly binary: { header: BinaryFrameHeaderMsg; payload: Uint8Array }[] = [];
  /** Bytes this connection is behind, as the transport would report. Set by the test. */
  backlog = 0;
  readonly subscriber: PtySubscriber;

  constructor(options: { binary?: boolean; reportsBacklog?: boolean } = {}) {
    this.subscriber = {
      send: (event) => { this.frames.push(event); },
      ...(options.binary === true
        ? {
          sendBinary: (header: BinaryFrameHeaderMsg, payload: Uint8Array) => {
            // Copied, as a transport that reuses a pooled buffer would force a reader to.
            this.binary.push({ header, payload: Uint8Array.from(payload) });
          },
        }
        : {}),
      ...(options.reportsBacklog === false ? {} : { bufferedBytes: () => this.backlog }),
    };
  }

  outputs(): PtyOutputMsg[] {
    return this.frames.filter((f): f is PtyOutputMsg => f.type === "pty.output");
  }

  snapshots(): PtySnapshotMsg[] {
    return this.frames.filter((f): f is PtySnapshotMsg => f.type === "pty.snapshot");
  }

  activity(): PtyActivityMsg[] {
    return this.frames.filter((f): f is PtyActivityMsg => f.type === "pty.activity");
  }

  errors(): string[] {
    return this.frames
      .filter((f) => f.type === "session.event" && f.event.kind === "error")
      .map((f) => (f.type === "session.event" ? JSON.stringify(f.event.data) : ""));
  }
}

function sink(options: { binary?: boolean; reportsBacklog?: boolean } = {}): Sink {
  return new Sink(options);
}

function harness(options: Omit<PtyBridgeOptions, "scheduleTimeout"> & { pausable?: boolean } = {}): {
  bridge: PtyBridge;
  channel: FakeChannel;
  advance: (ms: number) => void;
  broadcast: BridgeActivityMsg[];
} {
  const clock = fakeClock();
  const channel = fakeChannel({ pausable: options.pausable !== false });
  const broadcast: BridgeActivityMsg[] = [];
  const bridge = new PtyBridge("s-1", channel, {
    ...options,
    scheduleTimeout: clock.schedule,
    now: () => "T",
    onActivity: (activity) => { broadcast.push(activity); options.onActivity?.(activity); },
  });
  return { bridge, channel, advance: clock.advance, broadcast };
}

describe("pty.output is paced, not emitted per read (flow control)", () => {
  it("sends the first chunk immediately and coalesces the burst behind it into one frame", () => {
    // A busy TUI's redraw arrives as however many reads the pipe split it into. One frame per read is
    // what this follow-up exists to stop; delaying the *first* one would be a regression in latency.
    const { bridge, channel, advance } = harness();
    const viewer = sink();
    bridge.attach("v", viewer.subscriber);
    channel.emit("first");
    expect(viewer.outputs().map((f) => fromB64(f.dataB64))).toEqual(["first"]);
    channel.emit("a");
    channel.emit("b");
    channel.emit("c");
    // Still one frame: the window is open and the rest is accumulating.
    expect(viewer.outputs()).toHaveLength(1);
    advance(DEFAULT_PTY_COALESCE_MS);
    expect(viewer.outputs().map((f) => fromB64(f.dataB64))).toEqual(["first", "abc"]);
    bridge.dispose();
  });

  it("spends one sequence number per frame, so a batch is not seen as dropped frames", () => {
    // `seq` is how a client decides it missed output and must re-attach. A batch that consumed a seq
    // per coalesced chunk would make every batch look like a gap.
    const { bridge, channel, advance } = harness();
    const viewer = sink();
    bridge.attach("v", viewer.subscriber);
    channel.emit("1");
    for (const chunk of ["2", "3", "4", "5"]) channel.emit(chunk);
    advance(DEFAULT_PTY_COALESCE_MS); // flushes "2345", and re-opens the window behind it
    advance(DEFAULT_PTY_COALESCE_MS); // nothing pending, so the window closes
    channel.emit("6");
    expect(viewer.outputs().map((f) => f.seq)).toEqual([0, 1, 2]);
    expect(viewer.outputs().map((f) => fromB64(f.dataB64))).toEqual(["1", "2345", "6"]);
    bridge.dispose();
  });

  it("keeps batching for as long as output keeps flowing, at one frame per window", () => {
    const { bridge, channel, advance } = harness();
    const viewer = sink();
    bridge.attach("v", viewer.subscriber);
    channel.emit("x"); // immediate, opens the window
    for (let round = 0; round < 3; round += 1) {
      channel.emit("a");
      channel.emit("b");
      advance(DEFAULT_PTY_COALESCE_MS);
    }
    expect(viewer.outputs().map((f) => fromB64(f.dataB64))).toEqual(["x", "ab", "ab", "ab"]);
    bridge.dispose();
  });

  it("goes back to immediate delivery once the terminal has been quiet for a window", () => {
    const { bridge, channel, advance } = harness();
    const viewer = sink();
    bridge.attach("v", viewer.subscriber);
    channel.emit("one");
    advance(DEFAULT_PTY_COALESCE_MS * 4); // window closes with nothing pending
    channel.emit("two");
    // Not held: a lone keystroke echo after a pause must not wait for a window it did not open.
    expect(viewer.outputs().map((f) => fromB64(f.dataB64))).toEqual(["one", "two"]);
    bridge.dispose();
  });

  it("flushes on size when the event loop is too busy to run the window's timer", () => {
    // The window bounds a batch only if its timer fires. A long synchronous task elsewhere in the
    // daemon starves the timer while `onData` keeps being called, and the batch would grow for as
    // long as the block lasted.
    const { bridge, channel } = harness();
    const viewer = sink();
    bridge.attach("v", viewer.subscriber);
    channel.emit("open the window");
    const kib = new Uint8Array(1024).fill(0x41);
    for (let sent = 0; sent <= MAX_PENDING_BATCH_BYTES; sent += kib.byteLength) channel.emitBytes(kib);
    // No clock advance at all, so every flush past the first came from the size cap.
    expect(viewer.outputs().length).toBeGreaterThan(1);
    for (const frame of viewer.outputs()) {
      expect(Buffer.from(frame.dataB64, "base64").byteLength).toBeLessThanOrEqual(MAX_PENDING_BATCH_BYTES);
    }
    bridge.dispose();
  });
});

describe("the snapshot and the deltas cannot disagree (the double-delivery hazard)", () => {
  it("puts bytes still held by the window into the joiner's snapshot", () => {
    // Without the flush in `attach` the joiner's screen is stale by exactly the pending batch — every
    // other viewer has already rendered it — and it arrives afterwards as a delta on top of a screen
    // that never showed it.
    const { bridge, channel } = harness();
    const watching = sink();
    bridge.attach("watching", watching.subscriber);
    channel.emit("visible to everyone"); // immediate
    channel.emit("still pending"); // held by the window
    const joiner = sink();
    bridge.attach("joiner", joiner.subscriber);
    const [snapshot] = joiner.snapshots();
    expect(fromB64(snapshot?.dataB64 ?? "")).toBe("visible to everyonestill pending");
    bridge.dispose();
  });

  it("delivers pending bytes to a mid-burst joiner exactly once, snapshot first", () => {
    const { bridge, channel, advance } = harness();
    bridge.attach("early", sink().subscriber);
    channel.emit("A");
    channel.emit("PENDING");
    const joiner = sink();
    bridge.attach("joiner", joiner.subscriber);
    advance(DEFAULT_PTY_COALESCE_MS * 4);
    // The frames in the order this connection saw them: the snapshot must be the first, and the
    // pending bytes must appear in exactly one frame overall.
    expect(joiner.frames[0]?.type).toBe("pty.snapshot");
    const carrying = [
      ...joiner.snapshots().filter((f) => fromB64(f.dataB64).includes("PENDING")),
      ...joiner.outputs().filter((f) => fromB64(f.dataB64).includes("PENDING")),
    ];
    expect(carrying).toHaveLength(1);
    expect(carrying[0]?.type).toBe("pty.snapshot");
    bridge.dispose();
  });

  it("hands the flushed batch to the subscribers that already existed, and not to the joiner twice", () => {
    const { bridge, channel } = harness();
    const early = sink();
    bridge.attach("early", early.subscriber);
    channel.emit("A");
    channel.emit("PENDING");
    bridge.attach("joiner", sink().subscriber);
    // The flush `attach` performs is a real delivery for everyone already subscribed.
    expect(early.outputs().map((f) => fromB64(f.dataB64))).toEqual(["A", "PENDING"]);
    bridge.dispose();
  });

  it("numbers the joiner's next delta from the snapshot's seq, with no gap", () => {
    const { bridge, channel, advance } = harness();
    bridge.attach("early", sink().subscriber);
    channel.emit("A");
    channel.emit("PENDING");
    const joiner = sink();
    bridge.attach("joiner", joiner.subscriber);
    advance(DEFAULT_PTY_COALESCE_MS);
    channel.emit("next");
    const snapshotSeq = joiner.snapshots()[0]?.seq;
    expect(snapshotSeq).toBe(1);
    expect(joiner.outputs().map((f) => f.seq)).toEqual([(snapshotSeq as number) + 1]);
    bridge.dispose();
  });

  it("does not swallow the last output when the session ends inside a window", () => {
    // A CLI's dying words — a stack trace, the last TUI frame — arrive as a burst and then the process
    // is gone. The un-batched path delivered them; the batched one must too.
    const { bridge, channel } = harness();
    const viewer = sink();
    bridge.attach("v", viewer.subscriber);
    channel.emit("goodbye");
    channel.emit(" cruel world");
    bridge.dispose();
    expect(viewer.outputs().map((f) => fromB64(f.dataB64))).toEqual(["goodbye", " cruel world"]);
  });
});

describe("pty.activity is an edge, not a stream (§7.2 R1)", () => {
  it("reports busy on the first byte after quiet and idle after the debounce", () => {
    const { bridge, channel, advance, broadcast } = harness();
    channel.emit("working");
    expect(broadcast).toEqual([{ type: "pty.activity", sessionId: "s-1", idle: false }]);
    advance(DEFAULT_PTY_IDLE_DEBOUNCE_MS - 1);
    expect(broadcast).toHaveLength(1);
    advance(1);
    expect(broadcast).toEqual([
      { type: "pty.activity", sessionId: "s-1", idle: false },
      { type: "pty.activity", sessionId: "s-1", idle: true },
    ]);
    bridge.dispose();
  });

  it("costs nothing at typing speed: one edge for a hundred chunks", () => {
    const { bridge, channel, advance, broadcast } = harness();
    for (let i = 0; i < 100; i += 1) {
      channel.emit("x");
      advance(5);
    }
    expect(broadcast.map((a) => a.idle)).toEqual([false]);
    bridge.dispose();
  });

  it("re-arms the debounce on every chunk, so a slow spinner never flaps", () => {
    // A TUI redrawing its spinner every ~150 ms must read as continuously working, which is the one
    // thing this signal cannot get wrong.
    const { bridge, channel, advance, broadcast } = harness();
    for (let tick = 0; tick < 20; tick += 1) {
      channel.emit(".");
      advance(150);
    }
    expect(broadcast.map((a) => a.idle)).toEqual([false]);
    advance(DEFAULT_PTY_IDLE_DEBOUNCE_MS);
    expect(broadcast.map((a) => a.idle)).toEqual([false, true]);
    bridge.dispose();
  });

  it("goes back to busy after an idle stretch", () => {
    const { bridge, channel, advance, broadcast } = harness();
    channel.emit("a");
    advance(DEFAULT_PTY_IDLE_DEBOUNCE_MS);
    channel.emit("b");
    advance(DEFAULT_PTY_IDLE_DEBOUNCE_MS);
    expect(broadcast.map((a) => a.idle)).toEqual([false, true, false, true]);
    bridge.dispose();
  });

  it("is driven by arrival, not by the flush, so the coalescer never delays it", () => {
    const { bridge, channel, broadcast } = harness({ coalesceMs: 5_000 });
    const viewer = sink();
    bridge.attach("v", viewer.subscriber);
    channel.emit("first"); // immediate
    channel.emit("held for five seconds");
    expect(broadcast.map((a) => a.idle)).toEqual([false]);
    bridge.dispose();
  });

  it("never says idle while output is still being held for a window", () => {
    // The two paces are configured independently, so a window longer than the debounce would announce
    // "the terminal went quiet" and *then* deliver its output — the one statement this signal must
    // never make. Idle means nothing left to deliver.
    const { bridge, channel, advance, broadcast } = harness({ coalesceMs: 400, idleDebounceMs: 100 });
    const viewer = sink();
    bridge.attach("v", viewer.subscriber);
    channel.emit("first"); // immediate, opens a 400ms window
    channel.emit("held");
    advance(300); // three debounces have elapsed, and "held" has still not been sent
    expect(broadcast.map((a) => a.idle)).toEqual([false]);
    advance(100); // the window closes: "held" goes out...
    expect(viewer.outputs().map((f) => fromB64(f.dataB64))).toEqual(["first", "held"]);
    advance(100); // ...and only now, with nothing pending, does it read as quiet
    expect(broadcast.map((a) => a.idle)).toEqual([false, true]);
    bridge.dispose();
  });

  it("tells a mid-burst joiner the current state instead of leaving it to assume idle", () => {
    const { bridge, channel } = harness();
    channel.emit("already working");
    const joiner = sink();
    bridge.attach("joiner", joiner.subscriber);
    expect(joiner.activity()).toEqual([{ type: "pty.activity", sessionId: "s-1", idle: false }]);
    // After the snapshot, never inside it: the snapshot is a byte-channel message.
    expect(joiner.frames.map((f) => f.type)).toEqual(["pty.snapshot", "pty.activity"]);
    bridge.dispose();
  });

  it("says idle when the terminal is gone, so no client animates a dead session", () => {
    const { bridge, channel, broadcast } = harness();
    channel.emit("working");
    bridge.dispose();
    expect(broadcast.map((a) => a.idle)).toEqual([false, true]);
  });

  it("emits no idle transition on dispose when it was already idle", () => {
    const { bridge, channel, advance, broadcast } = harness();
    channel.emit("working");
    advance(DEFAULT_PTY_IDLE_DEBOUNCE_MS);
    bridge.dispose();
    expect(broadcast.map((a) => a.idle)).toEqual([false, true]);
  });
});

describe("a slow consumer costs memory, so it is answered with backpressure", () => {
  it("pauses the PTY when a subscriber falls past the high-water mark", () => {
    const { bridge, channel, advance } = harness({ highWaterBytes: 1000 });
    const slow = sink();
    bridge.attach("slow", slow.subscriber);
    channel.emit("fine");
    expect(channel.pauses()).toBe(0);
    slow.backlog = 1001;
    channel.emit("now behind");
    // Pressure is read when a frame is actually sent, so it lands with the flush at the end of the
    // window rather than on arrival — at most one window late, which is 8 ms.
    advance(DEFAULT_PTY_COALESCE_MS);
    expect(channel.pauses()).toBe(1);
    expect(bridge.pausedForPressure).toBe(true);
    bridge.dispose();
  });

  it("resumes from a timer, because a paused channel delivers nothing to re-check on", () => {
    const { bridge, channel, advance } = harness({ highWaterBytes: 1000 });
    const slow = sink();
    bridge.attach("slow", slow.subscriber);
    slow.backlog = 5000;
    channel.emit("behind");
    expect(bridge.pausedForPressure).toBe(true);
    slow.backlog = 0;
    advance(100);
    expect(channel.resumes()).toBe(1);
    expect(bridge.pausedForPressure).toBe(false);
    bridge.dispose();
  });

  it("keeps the pause until the backlog is well clear, rather than flipping per frame", () => {
    const { bridge, channel, advance } = harness({ highWaterBytes: 1000 });
    const slow = sink();
    bridge.attach("slow", slow.subscriber);
    slow.backlog = 5000;
    channel.emit("behind");
    slow.backlog = 900; // under the high-water mark, but not under the resume mark
    advance(100);
    expect(bridge.pausedForPressure).toBe(true);
    expect(channel.resumes()).toBe(0);
    slow.backlog = 100; // under highWater / 8
    advance(100);
    expect(bridge.pausedForPressure).toBe(false);
    bridge.dispose();
  });

  it("reads pressure from the worst subscriber, not from their sum", () => {
    const { bridge, channel } = harness({ highWaterBytes: 1000 });
    const a = sink();
    const b = sink();
    bridge.attach("a", a.subscriber);
    bridge.attach("b", b.subscriber);
    a.backlog = 600;
    b.backlog = 600; // 1200 summed, but nobody is actually behind
    channel.emit("x");
    expect(channel.pauses()).toBe(0);
    bridge.dispose();
  });

  it("resumes when the connection that was holding it back detaches", () => {
    const { bridge, channel } = harness({ highWaterBytes: 1000 });
    const slow = sink();
    bridge.attach("slow", slow.subscriber);
    slow.backlog = 5000;
    channel.emit("behind");
    expect(bridge.pausedForPressure).toBe(true);
    bridge.detach("slow");
    expect(bridge.pausedForPressure).toBe(false);
    expect(channel.resumes()).toBe(1);
    bridge.dispose();
  });

  it("does not claim to have paused a channel that cannot be paused", () => {
    // A recorded pause that never happened would leave the poll loop running forever, waiting to
    // resume something that was never stopped.
    const { bridge, channel } = harness({ highWaterBytes: 1000, pausable: false });
    const slow = sink();
    bridge.attach("slow", slow.subscriber);
    slow.backlog = 5000;
    channel.emit("behind");
    expect(bridge.pausedForPressure).toBe(false);
    bridge.dispose();
  });

  it("cuts one hopeless subscriber loose instead of letting it pace everyone else", () => {
    const { bridge, channel, advance } = harness({ highWaterBytes: 1000, subscriberLimitBytes: 4000 });
    const stuck = sink();
    const healthy = sink();
    bridge.attach("stuck", stuck.subscriber);
    bridge.attach("healthy", healthy.subscriber);
    stuck.backlog = 4001;
    channel.emit("first");
    advance(DEFAULT_PTY_COALESCE_MS * 2);
    channel.emit("second");
    expect(bridge.subscriberCount).toBe(1);
    // Told why, on its own channel, so it can re-attach and resync from a fresh snapshot.
    expect(stuck.errors().join()).toMatch(/terminal subscription dropped: this connection is 4001 bytes behind/);
    expect(stuck.outputs()).toEqual([]);
    // And the other viewer keeps its stream at full rate.
    expect(healthy.outputs().map((f) => fromB64(f.dataB64))).toEqual(["first", "second"]);
    bridge.dispose();
  });

  it("ends the pause by cutting whoever is behind, even below the per-subscriber ceiling", () => {
    // The hole the byte ceiling cannot close: it is evaluated when a frame is sent, and a pause is
    // exactly the absence of frames. A connection stalled *between* the high-water mark and the
    // ceiling would otherwise block the child for as long as it stayed stuck, and every other viewer
    // would see a hung session.
    const { bridge, channel, advance } = harness({
      highWaterBytes: 1000, subscriberLimitBytes: 1_000_000, maxPauseMs: 200,
    });
    const stuck = sink();
    const healthy = sink();
    bridge.attach("stuck", stuck.subscriber);
    bridge.attach("healthy", healthy.subscriber);
    stuck.backlog = 5000; // over high water, nowhere near the 1 MB ceiling
    channel.emit("behind");
    expect(bridge.pausedForPressure).toBe(true);
    advance(199);
    expect(bridge.pausedForPressure).toBe(true); // still waiting for it to drain
    advance(1);
    expect(bridge.pausedForPressure).toBe(false);
    expect(channel.resumes()).toBe(1);
    expect(bridge.subscriberCount).toBe(1);
    expect(stuck.errors().join()).toMatch(/terminal subscription dropped/);
    // The viewer that was keeping up is not collateral damage.
    expect(healthy.errors()).toEqual([]);
    bridge.dispose();
  });

  it("does not cut a subscriber that drained inside the pause window", () => {
    const { bridge, channel, advance } = harness({ highWaterBytes: 1000, maxPauseMs: 200 });
    const slow = sink();
    bridge.attach("slow", slow.subscriber);
    slow.backlog = 5000;
    channel.emit("behind");
    slow.backlog = 0;
    advance(1000);
    expect(bridge.pausedForPressure).toBe(false);
    expect(bridge.subscriberCount).toBe(1);
    expect(slow.errors()).toEqual([]);
    bridge.dispose();
  });

  it("survives a backlog probe that throws, rather than stranding the pause or the fan-out", () => {
    // The probe is a transport accessor. Inside the fan-out a throw would skip every subscriber after
    // it; inside the pressure poll it would end the only loop able to un-pause the child.
    const { bridge, channel, advance } = harness({ highWaterBytes: 10 });
    const hostile = sink();
    const healthy = sink();
    hostile.subscriber.bufferedBytes = () => { throw new Error("transport is confused"); };
    bridge.attach("hostile", hostile.subscriber);
    bridge.attach("healthy", healthy.subscriber);
    expect(() => channel.emit("output")).not.toThrow();
    expect(healthy.outputs().map((f) => fromB64(f.dataB64))).toEqual(["output"]);
    expect(bridge.pausedForPressure).toBe(false);
    advance(1000);
    bridge.dispose();
  });

  it("never pauses for a subscriber that cannot report its backlog", () => {
    const { bridge, channel } = harness({ highWaterBytes: 1 });
    bridge.attach("blind", sink({ reportsBacklog: false }).subscriber);
    channel.emit("a lot of output");
    expect(channel.pauses()).toBe(0);
    bridge.dispose();
  });
});

describe("pty.output rides bytes when the connection negotiated them", () => {
  it("sends a CDR1 binary frame and no base64 to a subscriber with a byte path", () => {
    const { bridge, channel } = harness();
    const viewer = sink({ binary: true });
    bridge.attach("v", viewer.subscriber);
    channel.emit("hello terminal");
    expect(viewer.outputs()).toEqual([]);
    // Frame 0 is the attach snapshot, which now rides bytes as well; frame 1 is the delta.
    expect(viewer.binary.map((f) => f.header.type)).toEqual(["pty.snapshot", "pty.output"]);
    const { header, payload } = viewer.binary[1] as { header: BinaryFrameHeaderMsg; payload: Uint8Array };
    expect(header).toEqual({ type: "pty.output", requestId: "pty:s-1", sessionId: "s-1", seq: 0 });
    expect(Buffer.from(payload).toString("utf8")).toBe("hello terminal");
    // And it is a frame the existing decoder accepts, not a private shape.
    const decoded = decodeBinaryFrame(encodeBinaryFrame(header, payload));
    expect(decoded?.header.type).toBe("pty.output");
    expect(Buffer.from(decoded?.payload ?? new Uint8Array()).toString("utf8")).toBe("hello terminal");
    bridge.dispose();
  });

  it("numbers binary frames in the same sequence space as the snapshot", () => {
    const { bridge, channel, advance } = harness();
    const viewer = sink({ binary: true });
    channel.emit("before");
    advance(DEFAULT_PTY_COALESCE_MS * 2);
    bridge.attach("v", viewer.subscriber);
    channel.emit("a");
    advance(DEFAULT_PTY_COALESCE_MS * 2);
    channel.emit("b");
    // The snapshot is frame 0 of the same stream and the deltas continue its numbering.
    expect(viewer.binary.map((f) => f.header.type)).toEqual(["pty.snapshot", "pty.output", "pty.output"]);
    expect(viewer.binary.map((f) => f.header.seq)).toEqual([0, 1, 2]);
    bridge.dispose();
  });

  it("serves a mixed fan-out from one batch: same bytes, same seq, two encodings", () => {
    const { bridge, channel } = harness();
    const raw = sink({ binary: true });
    const text = sink();
    bridge.attach("raw", raw.subscriber);
    bridge.attach("text", text.subscriber);
    channel.emit("shared");
    const rawOutput = raw.binary.find((f) => f.header.type === "pty.output");
    expect(Buffer.from(rawOutput?.payload ?? new Uint8Array()).toString("utf8")).toBe("shared");
    expect(fromB64(text.outputs()[0]?.dataB64 ?? "")).toBe("shared");
    expect(rawOutput?.header.seq).toBe(text.outputs()[0]?.seq);
    bridge.dispose();
  });

  it("sends the snapshot as bytes too, with its geometry in the header", () => {
    // The snapshot is the largest frame in the channel — a whole ring-load — and it stayed on the
    // base64 path only because `BinaryFrameHeader` had nowhere to put cols/rows/truncated.
    const { bridge, channel } = harness();
    const viewer = sink({ binary: true });
    channel.emit("screen");
    bridge.attach("v", viewer.subscriber);
    expect(viewer.snapshots()).toEqual([]);
    const frame = viewer.binary[0] as { header: BinaryFrameHeaderMsg; payload: Uint8Array };
    expect(frame.header).toEqual({
      type: "pty.snapshot", requestId: "pty:s-1", sessionId: "s-1", seq: 0, cols: 80, rows: 24,
    });
    expect(Buffer.from(frame.payload).toString("utf8")).toBe("screen");
    // A real frame the existing decoder accepts, geometry and all — not a private shape.
    const decoded = decodeBinaryFrame(encodeBinaryFrame(frame.header, frame.payload));
    expect(decoded?.header).toMatchObject({ type: "pty.snapshot", cols: 80, rows: 24 });
    bridge.dispose();
  });

  it("keeps the snapshot and its deltas on one requestId and one seq space", () => {
    // The snapshot is the head of the same stream, not a separate one: a receiver anchors on it and
    // the frames that follow continue the numbering, so nothing has to join two correlation ids.
    const { bridge, channel, advance } = harness();
    const viewer = sink({ binary: true });
    channel.emit("before");
    advance(DEFAULT_PTY_COALESCE_MS * 2);
    bridge.attach("v", viewer.subscriber);
    channel.emit("after");
    expect(viewer.binary.map((f) => f.header.type)).toEqual(["pty.snapshot", "pty.output"]);
    expect(viewer.binary.map((f) => f.header.requestId)).toEqual(["pty:s-1", "pty:s-1"]);
    expect(viewer.binary.map((f) => f.header.seq)).toEqual([0, 1]);
    bridge.dispose();
  });

  it("still hands a text subscriber the base64 snapshot, which is what every shipped client speaks", () => {
    const { bridge, channel } = harness();
    const viewer = sink();
    channel.emit("screen");
    bridge.attach("v", viewer.subscriber);
    expect(viewer.binary).toHaveLength(0);
    expect(viewer.snapshots()).toHaveLength(1);
    expect(fromB64(viewer.snapshots()[0]?.dataB64 ?? "")).toBe("screen");
    bridge.dispose();
  });

  it("carries `truncated` in the header, and omits it when the screen is exact", () => {
    // A best-effort screen has to say so on the byte path as well, or a client that negotiated bytes
    // silently loses the one field that tells it the snapshot is incomplete.
    const exact = harness();
    exact.channel.emit("short");
    const clean = sink({ binary: true });
    exact.bridge.attach("v", clean.subscriber);
    expect(clean.binary[0]?.header.truncated).toBeUndefined();
    exact.bridge.dispose();

    // Two writes, because the ring always keeps its newest chunk however small the cap: eviction —
    // and therefore truncation — needs something older to drop.
    const tiny = harness({ ringBytes: 8 });
    tiny.channel.emit("a much longer screen than the ring can hold");
    tiny.advance(DEFAULT_PTY_COALESCE_MS * 2);
    tiny.channel.emit("and the newest write on top of it");
    const lossy = sink({ binary: true });
    tiny.bridge.attach("v", lossy.subscriber);
    expect(lossy.binary[0]?.header.truncated).toBe(true);
    tiny.bridge.dispose();
  });
});

describe("the bridge stops when the binding does", () => {
  it("drops the channel subscription and every subscriber on dispose", () => {
    const { bridge, channel } = harness();
    const viewer = sink();
    bridge.attach("v", viewer.subscriber);
    bridge.dispose();
    expect(channel.listeners()).toBe(0);
    expect(bridge.subscriberCount).toBe(0);
    const before = viewer.frames.length;
    channel.emit("after");
    expect(viewer.frames).toHaveLength(before);
  });

  it("refuses to attach a connection to a disposed terminal", () => {
    const { bridge } = harness();
    bridge.dispose();
    const late = sink();
    bridge.attach("late", late.subscriber);
    expect(late.frames).toEqual([]);
  });

  it("resumes a paused channel on the way out, so nothing is left blocked", () => {
    const { bridge, channel } = harness({ highWaterBytes: 100 });
    const slow = sink();
    bridge.attach("slow", slow.subscriber);
    slow.backlog = 5000;
    channel.emit("behind");
    expect(channel.pauses()).toBe(1);
    bridge.dispose();
    expect(channel.resumes()).toBe(1);
  });
});

/**
 * The same bridge, serving a **shell**.
 *
 * §3 of the shell design: every internal key gains the kind, not just the stamped message. What is
 * checked here is the stamping half - that a shell never travels as a `pty.*` message with an absent
 * session id, which is what would let it into session bookkeeping.
 */
describe("a shell target", () => {
  function shellBridge(options: PtyBridgeOptions = {}, channelOverrides: Partial<PtyChannel> = {}) {
    const clock = fakeClock();
    const channel = fakeChannel();
    Object.assign(channel, channelOverrides);
    const broadcast: BridgeActivityMsg[] = [];
    const bridge = new PtyBridge({ kind: "shell", terminalId: "t-1" }, channel, {
      coalesceMs: 0,
      ...options,
      scheduleTimeout: clock.schedule,
      now: () => "T",
      onActivity: (activity) => broadcast.push(activity),
    });
    return { bridge, channel, broadcast, advance: clock.advance };
  }

  it("stamps its snapshot, output and activity with a terminal id and no session id", () => {
    const { bridge, channel, broadcast } = shellBridge();
    const viewer = sink();
    bridge.attach("c-1", viewer.subscriber);
    channel.emit("hello");
    expect(viewer.frames.map((f) => f.type)).toEqual(["shell.snapshot", "shell.activity", "shell.output"]);
    for (const frame of viewer.frames) {
      expect("sessionId" in frame, frame.type).toBe(false);
      expect((frame as { terminalId?: string }).terminalId).toBe("t-1");
    }
    expect(broadcast.every((a) => a.type === "shell.activity")).toBe(true);
    bridge.dispose();
  });

  it("gives its binary frames a stream id that cannot be read as a session's", () => {
    const { bridge, channel } = shellBridge();
    const viewer = sink({ binary: true });
    bridge.attach("c-1", viewer.subscriber);
    channel.emit("bytes");
    expect(viewer.binary.map((f) => f.header.type)).toEqual(["shell.snapshot", "shell.output"]);
    expect(viewer.binary[1]!.header).toMatchObject({ type: "shell.output", requestId: "shell:t-1" });
    // The relay routes a binary frame by `sessionId`. A sessionless stream carrying one would be
    // routed by somebody else's session membership — true of the snapshot as much as the delta.
    for (const frame of viewer.binary) expect(frame.header.sessionId).toBeUndefined();
    bridge.dispose();
  });

  it("sends its snapshot as bytes with no session id, which the protocol enforces", () => {
    // The invariant the snapshot type inherits rather than re-states: `BinaryFrameHeader` refuses a
    // `sessionId` on anything prefixed `shell.`, so the frame below could not be built otherwise.
    const { bridge, channel } = shellBridge();
    const viewer = sink({ binary: true });
    channel.emit("shell screen");
    bridge.attach("c-1", viewer.subscriber);
    expect(viewer.frames.some((f) => f.type === "shell.snapshot")).toBe(false);
    const frame = viewer.binary[0] as { header: BinaryFrameHeaderMsg; payload: Uint8Array };
    expect(frame.header).toEqual({
      type: "shell.snapshot", requestId: "shell:t-1", seq: 0, cols: 80, rows: 24,
    });
    expect(frame.header.sessionId).toBeUndefined();
    expect(Buffer.from(frame.payload).toString("utf8")).toBe("shell screen");
    expect(decodeBinaryFrame(encodeBinaryFrame(frame.header, frame.payload))?.header.type).toBe("shell.snapshot");
    bridge.dispose();
  });

  it("tells a cut-loose shell subscriber on its own channel, not through session.event", () => {
    const { bridge, channel } = shellBridge({ subscriberLimitBytes: 10 });
    const viewer = sink();
    viewer.backlog = 999;
    bridge.attach("c-1", viewer.subscriber);
    channel.emit("x");
    channel.emit("y");
    expect(viewer.frames.find((f) => f.type === "shell.error")).toMatchObject({ terminalId: "t-1" });
    expect(viewer.frames.some((f) => f.type === "session.event")).toBe(false);
    bridge.dispose();
  });

  it("resizes, and reports that a channel without one cannot", () => {
    // An agent binding's channel offers no `resize` at all: §7.3 makes the size a property of the
    // binding, so a caller is told no rather than believing a resize happened.
    const fixed = shellBridge();
    expect(fixed.bridge.resize(120, 40)).toBe(false);
    fixed.bridge.dispose();

    const resized: { cols: number; rows: number }[] = [];
    const resizable = shellBridge({}, { resize: (cols, rows) => resized.push({ cols, rows }) });
    expect(resizable.bridge.resize(120, 40)).toBe(true);
    expect(resized).toEqual([{ cols: 120, rows: 40 }]);
    resizable.bridge.dispose();
  });

  it("forgets its retained bytes on demand, keeping its subscribers", () => {
    const { bridge, channel } = shellBridge();
    const viewer = sink();
    bridge.attach("c-1", viewer.subscriber);
    channel.emit("export TOKEN=sk-secret");
    bridge.clearRing();
    expect(fromB64((bridge.snapshot() as { dataB64: string }).dataB64)).toBe("");
    channel.emit("after");
    const outputs = viewer.frames.filter((f) => f.type === "shell.output");
    expect(fromB64((outputs.at(-1) as { dataB64: string }).dataB64)).toBe("after");
    bridge.dispose();
  });
});
