import { PTY_GATED } from "../../test-support/pty-gate.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import type { PtyOutputMsg, PtySnapshotMsg, SessionSummary } from "@cadre/protocol";
import { TerminalView } from "./TerminalView.js";
import { decodeBase64, encodeBase64, type PtyFrame } from "./ptyStream.js";
import type { TerminalSink, TerminalSinkFactory, TerminalSinkOptions } from "./sink.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore, type SessionState } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import type { StoreApi } from "zustand/vanilla";

/**
 * A terminal that records instead of rendering.
 *
 * `sink.ts` exists so that this is possible: xterm measures glyphs against a real layout
 * engine, so a jsdom test that loaded it would be testing the emulator rather than the wiring. What
 * these tests are about is the wiring - which bytes reach the screen, in what order, after what
 * reset - and the real renderer is driven in Chromium by the e2e specs.
 */
class FakeSink implements TerminalSink {
  readonly writes: string[] = [];
  readonly resizes: { cols: number; rows: number }[] = [];
  readonly log: string[] = [];
  disposed = false;
  themes = 0;
  focused = 0;
  private handler: ((data: string) => void) | undefined;

  constructor(public cols: number, public rows: number) {}

  /**
   * Mutable, because an agent PTY resizes now (`pty.resize`). A sink whose grid was fixed at
   * construction would make every assertion about a resize pass against a screen that never moved -
   * and the resizes are recorded, because "was it resized in place or rebuilt" is exactly the
   * question this file has to answer.
   */
  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    this.log.push(`resize:${cols}x${rows}`);
    this.resizes.push({ cols, rows });
  }

  write(bytes: Uint8Array): void {
    const chunk = new TextDecoder().decode(bytes);
    this.writes.push(chunk);
    this.log.push(`write:${chunk}`);
  }
  reset(): void {
    this.log.push("reset");
  }
  onData(handler: (data: string) => void): () => void {
    this.handler = handler;
    return () => {
      this.handler = undefined;
    };
  }
  focus(): void {
    this.focused += 1;
  }
  applyTheme(): void {
    this.themes += 1;
  }
  /**
   * Derived from the grid rather than fixed, so a *bigger* grid really is a bigger picture.
   *
   * 10 x 16.67 per cell, which is 800x400 at the 80x24 every test starts from - the number the
   * letterbox assertions were written against. Fixed, it would make a 480-column screen measure
   * exactly as wide as an 80-column one, and "this screen does not fit the pane" would be
   * unreachable.
   */
  naturalSize(): { width: number; height: number } {
    return { width: this.cols * 10, height: (this.rows * 400) / 24 };
  }
  dispose(): void {
    this.disposed = true;
  }
  /** Pretend the user typed. */
  type(data: string): void {
    this.handler?.(data);
  }
  /** Everything on screen, in the order it was written since the last reset. */
  screen(): string {
    const since = this.log.lastIndexOf("reset");
    return this.log
      .slice(since + 1)
      .filter((entry) => entry.startsWith("write:"))
      .map((entry) => entry.slice("write:".length))
      .join("");
  }
}

interface Harness {
  store: StoreApi<SessionState>;
  controller: Controller;
  sinks: FakeSink[];
  emit(frame: PtyFrame): void;
  attaches: number;
  resyncs: number;
  detaches: number;
  keystrokes: string[];
  /** Every `pty.resize` this view sent - the wire half of "the terminal follows the pane". */
  resizes: { cols: number; rows: number }[];
  createSink: TerminalSinkFactory;
}

/**
 * Who this client is, so a turn held by `VIEWER_USER_ID` is "mine" and anything else is somebody
 * else's. The store's default, named rather than repeated as a literal.
 */
const VIEWER_USER_ID = "me";

/**
 * Make every element measure zero, as a hidden pane does.
 *
 * The file-level stub reports 1200x800 for everything (see below); this reverses it for one test.
 * Returns the restore rather than relying on `afterEach`, so a failure cannot leave the rest of the
 * file measuring nothing.
 */
function unlaidOut(): () => void {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 0 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 0 });
  return () => {
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
  };
}

function harness(
  summary: Partial<SessionSummary> = {},
  turn?: { holder: string },
  role?: "owner" | "collaborator" | "observer",
): Harness {
  const store = createSessionStore();
  store.getState().setUserId(VIEWER_USER_ID);
  store.getState().applyEvent({
    type: "session.lifecycle",
    sessionId: "s-1",
    change: "created",
    summary: {
      sessionId: "s-1",
      machineId: "local",
      vendor: "claude",
      cwd: "/x",
      name: "x",
      status: "running",
      startedAt: "2026-08-10T10:00:00Z",
      lastSeq: 0,
      state: "alive" as const,
      mode: "pty",
      ...summary,
    },
  });
  // This viewer's role, which decides whether they may resize at all.
  if (role) {
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [{ userId: VIEWER_USER_ID, name: "Me", role }],
    });
  }
  // Who holds the keyboard, which is what decides whether this view may resize the terminal.
  if (turn) {
    store.getState().applyEvent({
      type: "turn",
      sessionId: "s-1",
      holder: { userId: turn.holder, name: turn.holder },
      expiresAt: "2126-08-10T10:00:00Z",
    });
  }

  const listeners = new Set<(frame: PtyFrame) => void>();
  const state = {
    sinks: [] as FakeSink[],
    attaches: 0,
    resyncs: 0,
    detaches: 0,
    keystrokes: [] as string[],
    resizes: [] as { cols: number; rows: number }[],
  };

  const controller = {
    ptyAttach(_sessionId: string, listener: (frame: PtyFrame) => void) {
      state.attaches += 1;
      listeners.add(listener);
      return () => {
        state.detaches += 1;
        listeners.delete(listener);
      };
    },
    ptyResync() {
      state.resyncs += 1;
    },
    sendPtyInput(_sessionId: string, dataB64: string) {
      state.keystrokes.push(new TextDecoder().decode(decodeBase64(dataB64)));
    },
    resizePty(_sessionId: string, cols: number, rows: number) {
      state.resizes.push({ cols, rows });
    },
  } as unknown as Controller;

  const createSink: TerminalSinkFactory = async (_host, { cols, rows }) => {
    const sink = new FakeSink(cols, rows);
    state.sinks.push(sink);
    return sink;
  };

  return {
    store,
    controller,
    createSink,
    emit(frame) {
      for (const listener of [...listeners]) listener(frame);
    },
    get sinks() {
      return state.sinks;
    },
    get attaches() {
      return state.attaches;
    },
    get resyncs() {
      return state.resyncs;
    },
    get detaches() {
      return state.detaches;
    },
    get keystrokes() {
      return state.keystrokes;
    },
    get resizes() {
      return state.resizes;
    },
  };
}

function snapshot(overrides: Partial<PtySnapshotMsg> = {}): PtySnapshotMsg {
  return {
    type: "pty.snapshot",
    sessionId: "s-1",
    cols: 80,
    rows: 24,
    seq: -1,
    dataB64: encodeBase64(new TextEncoder().encode("$ ")),
    truncated: false,
    ...overrides,
  };
}

function output(seq: number, chunk: string): PtyOutputMsg {
  return {
    type: "pty.output",
    sessionId: "s-1",
    seq,
    dataB64: encodeBase64(new TextEncoder().encode(chunk)),
  };
}

function mount(h: Harness) {
  return render(
    <AppProvider value={{ store: h.store, controller: h.controller }}>
      <TerminalView sessionId="s-1" createSink={h.createSink} />
    </AppProvider>,
  );
}

/** A frame plus the microtask turn the async sink construction needs. */
async function deliver(h: Harness, ...frames: PtyFrame[]): Promise<void> {
  await act(async () => {
    for (const frame of frames) h.emit(frame);
    await Promise.resolve();
  });
}

/**
 * jsdom computes no layout, so `offsetParent` is `null` for every element - including a pane that is
 * plainly on screen. The view uses it to decide whether it may take the keyboard, so left alone that
 * branch is unreachable here and the focus tests below would pass for the wrong reason (nothing
 * focused because nothing was visible). Stubbed for this file only, and restored: making jsdom report
 * a layout globally is the sort of change that quietly alters unrelated suites.
 *
 * The guard itself - a *hidden* terminal must not steal focus - is only meaningful in a real browser,
 * and `e2e/app-boot.spec.ts` is where the focus handoff is proven end to end.
 */
const OFFSET_PARENT = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetParent");
/**
 * And the same for the pane's measured box, for the same reason and with more consequence: jsdom
 * reports `clientWidth: 0`, which `letterboxScale` reads as "not laid out, do not scale" - so a scale
 * assertion against an unstubbed jsdom is satisfied by the initial state and cannot fail. 1200x800
 * against the fake terminal's 800x400 is a scale of 1.5, which only a working measurement produces.
 */
const CLIENT_WIDTH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
const CLIENT_HEIGHT = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get(this: HTMLElement) {
      return this.isConnected ? document.body : null;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
});

afterAll(() => {
  if (OFFSET_PARENT) Object.defineProperty(HTMLElement.prototype, "offsetParent", OFFSET_PARENT);
  if (CLIENT_WIDTH) Object.defineProperty(HTMLElement.prototype, "clientWidth", CLIENT_WIDTH);
  if (CLIENT_HEIGHT) Object.defineProperty(HTMLElement.prototype, "clientHeight", CLIENT_HEIGHT);
});

describe("the terminal view", () => {
  it("subscribes to the byte stream on mount and unsubscribes on unmount", async () => {
    const h = harness();
    const view = mount(h);
    expect(h.attaches).toBe(1);
    view.unmount();
    expect(h.detaches).toBe(1);
  });

  it("says it is waiting before a snapshot, rather than showing an empty box", async () => {
    const h = harness();
    mount(h);
    expect(screen.getByLabelText("terminal pending").textContent).toMatch(/Waiting for the terminal/);
  });

  it("builds the terminal on the first snapshot and replays it onto a cleared screen", async () => {
    const h = harness();
    mount(h);
    await deliver(h, snapshot({ cols: 120, rows: 30 }));

    await waitFor(() => expect(h.sinks).toHaveLength(1));
    const sink = h.sinks[0]!;
    // A snapshot is a screen, not a delta, so it is preceded by a reset.
    expect(sink.log[0]).toBe("reset");
    expect(sink.screen()).toBe("$ ");
    expect(screen.queryByLabelText("terminal pending")).toBeNull();
  });

  it("does not lose output that arrived before the terminal existed", async () => {
    // The terminal cannot be constructed until the snapshot names its size, and constructing it is
    // asynchronous. Bytes in that window are real output.
    const h = harness();
    mount(h);
    await deliver(h, snapshot({ seq: 0, dataB64: encodeBase64(new TextEncoder().encode("$ ")) }), output(1, "ls"));

    await waitFor(() => expect(h.sinks).toHaveLength(1));
    expect(h.sinks[0]!.screen()).toBe("$ ls");
  });

  it("appends chunks in order", async () => {
    const h = harness();
    mount(h);
    await deliver(h, snapshot({ seq: -1, dataB64: "" }));
    await waitFor(() => expect(h.sinks).toHaveLength(1));
    await deliver(h, output(0, "a"), output(1, "b"), output(2, "c"));
    expect(h.sinks[0]!.screen()).toBe("abc");
  });

  it("re-attaches on a gap instead of writing bytes out of order", async () => {
    const h = harness();
    mount(h);
    await deliver(h, snapshot({ seq: -1, dataB64: "" }));
    await waitFor(() => expect(h.sinks).toHaveLength(1));
    await deliver(h, output(0, "a"));

    await deliver(h, output(5, "lost the middle"));

    expect(h.resyncs).toBe(1);
    // Nothing from the gapped frame reaches the screen: a byte stream written out of order puts the
    // cursor somewhere the daemon never put it, and everything after that is wrong too.
    expect(h.sinks[0]!.screen()).toBe("a");
  });

  it("does not re-trigger a resync for frames already in flight behind the gap", async () => {
    const h = harness();
    mount(h);
    await deliver(h, snapshot({ seq: -1, dataB64: "" }));
    await waitFor(() => expect(h.sinks).toHaveLength(1));

    await deliver(h, output(5, "x"), output(6, "y"), output(7, "z"));

    expect(h.resyncs).toBe(1);
  });

  it("recovers the screen from the snapshot the resync answers with", async () => {
    const h = harness();
    mount(h);
    await deliver(h, snapshot({ seq: -1, dataB64: "" }));
    await waitFor(() => expect(h.sinks).toHaveLength(1));
    await deliver(h, output(0, "stale"));
    await deliver(h, output(9, "gap"));

    await deliver(h, snapshot({ seq: 9, dataB64: encodeBase64(new TextEncoder().encode("whole screen")) }));

    // Same size, so the same terminal - reset and replayed, not rebuilt.
    expect(h.sinks).toHaveLength(1);
    expect(h.sinks[0]!.screen()).toBe("whole screen");
  });

  it("resizes in place when the screen changes shape, rather than rebuilding the terminal", async () => {
    /**
     * **The behaviour this replaced is the interesting part.** A snapshot at a new size used to mean
     * a *different binding*, because an agent PTY's size was fixed for its life - so the view
     * disposed its renderer and built another. The daemon now re-broadcasts a snapshot after every
     * `pty.resize`, so rebuilding would tear the terminal down on every drag of a splitter: the
     * screen would flash, and the keyboard focus of whoever was typing would go with it.
     */
    const h = harness({}, { holder: "someone-else" });
    mount(h);
    await deliver(h, snapshot({ cols: 80, rows: 24, seq: -1, dataB64: "" }));
    await waitFor(() => expect(h.sinks).toHaveLength(1));
    const sink = h.sinks[0]!;

    await deliver(h, snapshot({ cols: 120, rows: 30, seq: 3, dataB64: encodeBase64(new TextEncoder().encode("wide")) }));

    expect(h.sinks).toHaveLength(1);
    expect(sink.disposed).toBe(false);
    expect({ cols: sink.cols, rows: sink.rows }).toEqual({ cols: 120, rows: 30 });
    expect(sink.screen()).toBe("wide");
  });

  /**
   * A size change and the output behind it, in one macrotask - two socket frames in one tick is the
   * ordinary case, not a rare one.
   *
   * This used to be a race with a real victim: the rebuild was asynchronous, so the delta reached
   * the drain while `sinkRef` still pointed at the terminal being disposed, the snapshot was
   * consumed there, and the replacement came up blank. Resizing in place removes the window
   * entirely - there is only ever one terminal - so this pins that both frames land in it, in
   * order, rather than pinning the guard that used to be needed.
   */
  it("keeps a delta that arrives in the same turn as a resize, in order", async () => {
    const h = harness({}, { holder: "someone-else" });
    mount(h);
    await deliver(h, snapshot({ cols: 80, rows: 24, seq: -1, dataB64: "" }));
    await waitFor(() => expect(h.sinks).toHaveLength(1));

    await deliver(
      h,
      snapshot({ cols: 120, rows: 30, seq: 0, dataB64: encodeBase64(new TextEncoder().encode("wide screen")) }),
      output(1, " and more"),
    );

    expect(h.sinks).toHaveLength(1);
    expect(h.sinks[0]!.screen()).toBe("wide screen and more");
  });

  it("sends keystrokes as bytes and never echoes them itself (§7.2 R2)", async () => {
    const h = harness();
    mount(h);
    await deliver(h, snapshot({ seq: -1, dataB64: "" }));
    await waitFor(() => expect(h.sinks).toHaveLength(1));
    const sink = h.sinks[0]!;
    const before = sink.writes.length;

    act(() => sink.type("hi\r"));

    expect(h.keystrokes).toEqual(["hi\r"]);
    // Nothing was written to the screen: the PTY echoes, and the tail writes the turn. A local echo
    // would draw input the daemon may have refused.
    expect(sink.writes.length).toBe(before);
  });

  it("takes the keyboard once there is a terminal to take it", async () => {
    // The pane focuses its opted-in element when the tab is activated, which is *before* the first
    // snapshot arrives - so nothing else can do this, and without it a freshly opened terminal accepts
    // no typing until the user clicks it.
    const h = harness();
    mount(h);
    await deliver(h, snapshot());
    await waitFor(() => expect(h.sinks).toHaveLength(1));
    expect(h.sinks[0]!.focused).toBe(1);
  });

  it("does not interrupt somebody who is typing in a text field", async () => {
    // A terminal finishing its load is not a reason to pull the keyboard out of a composer.
    const h = harness();
    mount(h);
    const box = document.createElement("textarea");
    document.body.appendChild(box);
    box.focus();
    try {
      await deliver(h, snapshot());
      await waitFor(() => expect(h.sinks).toHaveLength(1));
      expect(h.sinks[0]!.focused).toBe(0);
      expect(document.activeElement).toBe(box);
    } finally {
      box.remove();
    }
  });

  it("stops sending keystrokes once it is unmounted", async () => {
    const h = harness();
    const view = mount(h);
    await deliver(h, snapshot({ seq: -1, dataB64: "" }));
    await waitFor(() => expect(h.sinks).toHaveLength(1));
    const sink = h.sinks[0]!;
    view.unmount();

    sink.type("ghost");

    expect(h.keystrokes).toEqual([]);
    expect(sink.disposed).toBe(true);
  });

  it("surfaces a refused write by name rather than swallowing it", async () => {
    // The refusal is the daemon's (§7.2 R3, enforced in `cadred`), and a terminal shows no transcript
    // for it to land in - so without this a keystroke that reached no process is silent.
    const h = harness();
    mount(h);
    act(() => {
      h.store.getState().setSendFailure("s-1", {
        sessionId: "s-1",
        what: "The daemon refused that",
        reason: "Alice holds the turn; acquire it before writing to this session",
      });
    });

    const alert = await screen.findByRole("alert", { name: "not sent" });
    expect(alert.textContent).toContain("Alice holds the turn");
  });

  it("says when the daemon could only give it a partial screen", async () => {
    const h = harness();
    mount(h);
    await deliver(h, snapshot({ truncated: true }));
    expect(screen.getByLabelText("terminal truncated").textContent).toMatch(/Earlier output was dropped/);
  });

  it("reports a terminal that could not be started instead of an empty rectangle", async () => {
    const h = harness();
    const failing: TerminalSinkFactory = () => Promise.reject(new Error("no WebGL, no canvas, no luck"));
    render(
      <AppProvider value={{ store: h.store, controller: h.controller }}>
        <TerminalView sessionId="s-1" createSink={failing} />
      </AppProvider>,
    );
    await deliver(h, snapshot());

    const failure = await screen.findByLabelText("terminal failed");
    expect(failure.textContent).toContain("no WebGL, no canvas, no luck");
  });

  /**
   * The four tests below are the multi-viewer answer, stated as behaviour: **the turn-lease holder
   * drives the size and everyone else letterboxes**, which is the same rule that decides who may
   * type. The daemon enforces it too (`manager.ts`'s `ptyResize`); these pin the client half, which
   * is what keeps the ordinary case from being a message the daemon throws away.
   */
  it("fits the terminal to its pane and tells the daemon, when this viewer may drive it", async () => {
    const h = harness();
    const view = mount(h);
    await deliver(h, snapshot());
    await waitFor(() => expect(h.sinks).toHaveLength(1));

    // The pane is 1200x800 and the fake terminal renders its 80x24 grid at 800x400, so a cell is
    // 10 x 16.67 and the pane holds 120 x 48 of them.
    await waitFor(() => expect(h.resizes.at(-1)).toEqual({ cols: 120, rows: 48 }));
    expect(h.sinks[0]!.resizes.at(-1)).toEqual({ cols: 120, rows: 48 });
    const frame = view.container.querySelector("[data-terminal-scale]");
    expect(frame?.getAttribute("data-terminal-cols")).toBe("120");
    expect(frame?.getAttribute("data-terminal-rows")).toBe("48");
    // No letterbox: the grid *is* the pane now, so magnifying it would blur every glyph to reclaim
    // the fraction of a cell that flooring left over.
    expect(Number(frame?.getAttribute("data-terminal-scale"))).toBe(1);
  });

  it("does not resize a terminal somebody else is typing in - it letterboxes instead", async () => {
    // The failure this prevents is not cosmetic: a reflow moves the line the holder is reading and
    // re-wraps what they have written, from a pane they cannot see.
    const h = harness({}, { holder: "someone-else" });
    const view = mount(h);
    await deliver(h, snapshot());
    await waitFor(() => expect(h.sinks).toHaveLength(1));

    expect(h.resizes).toEqual([]);
    expect(h.sinks[0]!.resizes).toEqual([]);
    const frame = view.container.querySelector("[data-terminal-scale]");
    expect(frame?.getAttribute("data-terminal-cols")).toBe("80");
    // 800x400 of terminal in 1200x800 of pane, height-limited: exactly 1.5.
    await waitFor(() => expect(Number(frame?.getAttribute("data-terminal-scale"))).toBeCloseTo(1.5, 5));
  });

  it("drives the size while this viewer holds the keyboard themselves", async () => {
    const h = harness({}, { holder: VIEWER_USER_ID });
    mount(h);
    await deliver(h, snapshot());
    await waitFor(() => expect(h.sinks).toHaveLength(1));
    await waitFor(() => expect(h.resizes.at(-1)).toEqual({ cols: 120, rows: 48 }));
  });

  it("does not resize as an observer, even with the keyboard free", async () => {
    /**
     * The role is not only the daemon's business here, and that is the point.
     * `manager.ts` refuses an observer's resize - reflowing a TUI is writing to it - but this view
     * reflows its **own** renderer before asking, so a client that only checked the lease would
     * leave an observer rendering the child's bytes into a grid the child never adopted, for as
     * long as the session lasted. (The daemon answers a refusal with the current screen, so it
     * would be repaired; this is what stops it happening.)
     */
    const h = harness({}, undefined, "observer");
    mount(h);
    await deliver(h, snapshot());
    await waitFor(() => expect(h.sinks).toHaveLength(1));
    expect(h.resizes).toEqual([]);
    expect(h.sinks[0]!.resizes).toEqual([]);
  });

  it("scales a screen that does not fit, even while it is the one driving", async () => {
    /**
     * **The case a flat "the driver never letterboxes" got wrong.** With the lease free every
     * viewer may drive, so the last resize to reach the daemon wins - and a pane that lost that
     * race is showing somebody else's larger grid while believing it fitted this box itself. Pinned
     * to 1 that screen is clipped, and a clipped terminal hides the line the agent is asking its
     * question on. Above 1 the pin stands, which the test above asserts.
     */
    const h = harness();
    const view = mount(h);
    await deliver(h, snapshot());
    await waitFor(() => expect(h.sinks).toHaveLength(1));
    const frame = view.container.querySelector("[data-terminal-scale]");
    await waitFor(() => expect(Number(frame?.getAttribute("data-terminal-scale"))).toBe(1));

    // Somebody else's resize, arriving as the snapshot the daemon broadcasts: a grid four times
    // this pane's width, which the fake renders at four times the pixels.
    await deliver(h, snapshot({ cols: 480, rows: 192, seq: 4 }));

    await waitFor(() => expect(Number(frame?.getAttribute("data-terminal-scale"))).toBeLessThan(1));
  });

  it("says nothing about a renderer that has not been laid out either", async () => {
    // The second route to the same 1x1: a frame *with* area whose terminal has not measured itself
    // yet. `cellSizeOf` returns zero, `fitToBox` floors it, and guarding only the pane would let
    // that 1x1 reach the daemon and shrink a screen several people are watching.
    const h = harness();
    const unmeasured: TerminalSinkFactory = async (host, options) => {
      const sink = await h.createSink(host, options);
      sink.naturalSize = () => ({ width: 0, height: 0 });
      return sink;
    };
    render(
      <AppProvider value={{ store: h.store, controller: h.controller }}>
        <TerminalView sessionId="s-1" createSink={unmeasured} />
      </AppProvider>,
    );
    await deliver(h, snapshot());
    await waitFor(() => expect(h.sinks).toHaveLength(1));
    expect(h.resizes).toEqual([]);
  });

  it("says nothing about a pane that has not been laid out, rather than 1x1", async () => {
    /**
     * `fitToBox` floors a zero box to 1x1 because `xterm.resize(0, 0)` throws and the protocol
     * rejects a zero axis - but 1x1 is a *measurement* in the caller, and sending it would shrink a
     * screen several people are watching to one cell because a tab was hidden. A hidden pane
     * measures zero (VS Code hides an inactive one with `display: none`), so this is the ordinary
     * case rather than a corner of it.
     */
    const h = harness();
    const restore = unlaidOut();
    try {
      mount(h);
      await deliver(h, snapshot());
      await waitFor(() => expect(h.sinks).toHaveLength(1));
      expect(h.resizes).toEqual([]);
    } finally {
      restore();
    }
  });

  it("repaints in the new palette when the theme changes under it", async () => {
    const h = harness();
    mount(h);
    await deliver(h, snapshot());
    await waitFor(() => expect(h.sinks).toHaveLength(1));
    const before = h.sinks[0]!.themes;

    await act(async () => {
      h.store.getState().setThemeMode("light");
      await Promise.resolve();
    });

    expect(h.sinks[0]!.themes).toBeGreaterThan(before);
  });

  it("splits a paste into frames the protocol will accept", async () => {
    // `onData` is one event for the whole clipboard, and `pty.input.dataB64` is capped at 64 KiB by a
    // zod `.max()` - so one oversized frame is rejected outright and the paste reaches no process.
    const h = harness();
    mount(h);
    await deliver(h, snapshot({ seq: -1, dataB64: "" }));
    await waitFor(() => expect(h.sinks).toHaveLength(1));

    act(() => h.sinks[0]!.type("y".repeat(80 * 1024)));

    expect(h.keystrokes.length).toBeGreaterThan(1);
    expect(h.keystrokes.join("")).toBe("y".repeat(80 * 1024));
  });

  it.skipIf(PTY_GATED)("says a session in another mode is not in a terminal yet, rather than waiting forever", async () => {
    const h = harness({ mode: "sdk" });
    mount(h);
    expect(screen.getByLabelText("terminal pending").textContent).toMatch(/agent is in sdk mode/);
  });

  // The footer offers the switch to a terminal only where one is a route. Beside "has ended" it
  // would contradict the pane's own message; the transcript link stays.
  it("does not offer the switch to a terminal beside an ended session", async () => {
    const h = harness({ status: "ended", mode: "sdk" });
    render(
      <AppProvider value={{ store: h.store, controller: h.controller }}>
        <TerminalView sessionId="s-1" createSink={h.createSink} onOpenChat={() => undefined} />
      </AppProvider>,
    );
    expect(screen.getByRole("button", { name: "open the transcript" })).toBeDefined();
    expect(document.body.textContent).not.toMatch(/Switching it to a terminal/);
  });

  function mountWithTranscript(h: Harness) {
    render(
      <AppProvider value={{ store: h.store, controller: h.controller }}>
        <TerminalView sessionId="s-1" createSink={h.createSink} onOpenChat={() => undefined} />
      </AppProvider>,
    );
  }

  it.skipIf(PTY_GATED)("offers the switch where the transcript really has it", async () => {
    mountWithTranscript(harness({ mode: "sdk" }));
    expect(document.body.textContent).toMatch(/Switching it to a terminal/);
  });

  it.skipIf(PTY_GATED)("does not offer an observer a switch the transcript will not give them", async () => {
    mountWithTranscript(harness({ mode: "sdk" }, undefined, "observer"));
    expect(document.body.textContent).not.toMatch(/Switching it to a terminal/);
  });

  it("says an ended session has no terminal to attach to", async () => {
    const h = harness({ status: "ended", mode: "sdk" });
    mount(h);
    expect(screen.getByLabelText("terminal pending").textContent).toMatch(/has ended/);
  });

  it.skipIf(PTY_GATED)("says so when the daemon does not report modes at all", async () => {
    // An older daemon omits `mode` entirely. Waiting for a terminal it will never grow reads as a hang.
    const h = harness({ mode: undefined });
    mount(h);
    expect(screen.getByLabelText("terminal pending").textContent).toMatch(/does not report how a session is being run/);
  });

  /**
   * Not subscribing is the point, and it is the fix for a defect worth naming.
   *
   * `pty.attach` on a session with no terminal is refused. Entering PTY mode is a *restart*, so the
   * click that opens this tab is followed by a process starting - attach immediately and the daemon
   * answers "session <id> has no terminal", which surfaces as an alarming notice about a rebind that is
   * in fact working. Waiting for the summary to say `pty` also stops a restored terminal tab from
   * subscribing to a session that has since gone back to `sdk`, or ended.
   */
  it("waits for the binding to be a pty before subscribing at all", async () => {
    const h = harness({ mode: "sdk" });
    mount(h);
    expect(h.attaches).toBe(0);
  });

  it("subscribes as soon as the rebind lands, without being remounted", async () => {
    const h = harness({ mode: "sdk" });
    mount(h);
    expect(h.attaches).toBe(0);

    await act(async () => {
      h.store.getState().applyEvent({
        type: "session.lifecycle",
        sessionId: "s-1",
        change: "created",
        summary: { ...h.store.getState().sessions.get("s-1")!, mode: "pty" },
      });
      await Promise.resolve();
    });

    expect(h.attaches).toBe(1);
  });
});

/**
 * **The described-and-visible half of the terminal's escape hatch.**
 *
 * The key itself is xterm's and is driven in Chromium (`e2e/terminal.spec.ts`); what a jsdom test
 * can answer is the wiring around it, and the wiring is where it can silently come apart: the mode
 * lives in the sink's closure while the sentence describing it lives in React state, so nothing but
 * this callback keeps the two agreeing.
 */
describe("the way out of the terminal", () => {
  /**
   * A harness whose factory hands back the options it was given, so the contract between the view
   * and the sink can be exercised directly rather than inferred from what xterm did with it.
   */
  function escapeHarness(): { harness: Harness; options: () => TerminalSinkOptions | undefined } {
    const h = harness();
    let captured: TerminalSinkOptions | undefined;
    const inner = h.createSink;
    const wrapped: Harness = new Proxy(h, {
      get: (target, key, receiver) =>
        key === "createSink"
          ? (async (host: HTMLElement, options: TerminalSinkOptions) => {
              captured = options;
              return inner(host, options);
            }) satisfies TerminalSinkFactory
          : Reflect.get(target, key, receiver) as unknown,
    });
    return { harness: wrapped, options: () => captured };
  }

  it("describes the escape on the element that actually holds focus, and says it on screen", async () => {
    const { harness: h, options } = escapeHarness();
    mount(h);
    await deliver(h, snapshot());

    const hint = screen.getByLabelText("terminal keyboard");
    // The visible half: a sighted keyboard user who is stuck reads the key without leaving.
    expect(hint.textContent).toContain("Shift+F6");
    // The spoken half: the sink is told which element to describe, and it is this one. Without the
    // id crossing that boundary, a screen reader user gets nothing at all - the terminal's focus
    // holder is a hidden textarea with no relation to any of this text.
    expect(options()?.describedBy).toBe(hint.id);
    expect(hint.id).not.toBe("");
  });

  it("follows the sink's mode rather than keeping its own idea of it", async () => {
    const { harness: h, options } = escapeHarness();
    mount(h);
    await deliver(h, snapshot());

    const hint = () => screen.getByLabelText("terminal keyboard");
    expect(hint().getAttribute("data-tab-moves-focus")).toBe("false");
    expect(hint().textContent).toContain("Tab, Escape and Ctrl+C go to the program");

    // What the sink reports when the user presses the escape.
    act(() => options()?.onTabMovesFocusChange?.(true));
    expect(hint().getAttribute("data-tab-moves-focus")).toBe("true");
    expect(hint().textContent).toContain("Tab moves focus out");

    // ...and back. A one-way escape would leave the terminal unable to send a tab.
    act(() => options()?.onTabMovesFocusChange?.(false));
    expect(hint().getAttribute("data-tab-moves-focus")).toBe("false");
  });

  it("says nothing about escaping a terminal that does not exist yet", () => {
    const { harness: h } = escapeHarness();
    mount(h);
    expect(screen.queryByLabelText("terminal keyboard")).toBeNull();
  });
});
