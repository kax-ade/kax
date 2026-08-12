import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import type { PtyOutputMsg, PtySnapshotMsg, SessionSummary } from "@cadre/protocol";
import { TerminalView } from "./TerminalView.js";
import { decodeBase64, encodeBase64, type PtyFrame } from "./ptyStream.js";
import type { TerminalSink, TerminalSinkFactory } from "./sink.js";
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
  readonly log: string[] = [];
  disposed = false;
  themes = 0;
  focused = 0;
  private handler: ((data: string) => void) | undefined;

  constructor(readonly cols: number, readonly rows: number) {}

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
  naturalSize(): { width: number; height: number } {
    return { width: 800, height: 400 };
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
  createSink: TerminalSinkFactory;
}

function harness(summary: Partial<SessionSummary> = {}): Harness {
  const store = createSessionStore();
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

  const listeners = new Set<(frame: PtyFrame) => void>();
  const state = {
    sinks: [] as FakeSink[],
    attaches: 0,
    resyncs: 0,
    detaches: 0,
    keystrokes: [] as string[],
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

  it("builds the terminal at the size the snapshot names, and replays it onto a cleared screen", async () => {
    const h = harness();
    mount(h);
    await deliver(h, snapshot({ cols: 120, rows: 30 }));

    await waitFor(() => expect(h.sinks).toHaveLength(1));
    const sink = h.sinks[0]!;
    // §7.3: the size is the *binding's*, taken from the snapshot, never from the pane.
    expect({ cols: sink.cols, rows: sink.rows }).toEqual({ cols: 120, rows: 30 });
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

  it("rebuilds the terminal when the binding's size changes, and shows the new screen", async () => {
    // The size belongs to the binding, so a snapshot naming a different one is a different binding -
    // and an 80-column terminal cannot render a 120-column screen without resizing, which §7.3 forbids.
    const h = harness();
    mount(h);
    await deliver(h, snapshot({ cols: 80, rows: 24, seq: -1, dataB64: "" }));
    await waitFor(() => expect(h.sinks).toHaveLength(1));

    await deliver(h, snapshot({ cols: 120, rows: 30, seq: 3, dataB64: encodeBase64(new TextEncoder().encode("wide")) }));

    await waitFor(() => expect(h.sinks).toHaveLength(2));
    expect(h.sinks[0]!.disposed).toBe(true);
    expect({ cols: h.sinks[1]!.cols, rows: h.sinks[1]!.rows }).toEqual({ cols: 120, rows: 30 });
    // The queued snapshot is what the new terminal comes up showing; draining it into the terminal
    // being disposed would have lost it.
    expect(h.sinks[1]!.screen()).toBe("wide");
  });

  /**
   * The race between a size change and the output behind it.
   *
   * A snapshot at a new size rebuilds the terminal, and the rebuild is asynchronous - so a `pty.output`
   * arriving in the *same* macrotask (two socket frames in one tick is the ordinary case) reaches the
   * drain while `sinkRef` still points at the terminal being disposed. Drained there, the snapshot is
   * consumed and the replacement comes up blank. Found by review, not by the first version of the test
   * above, which delivered no delta during the rebuild.
   */
  it("does not feed the terminal being replaced, so the new one comes up with the screen", async () => {
    const h = harness();
    mount(h);
    await deliver(h, snapshot({ cols: 80, rows: 24, seq: -1, dataB64: "" }));
    await waitFor(() => expect(h.sinks).toHaveLength(1));

    // Both frames in one turn, before React can run the rebuild effect.
    await deliver(
      h,
      snapshot({ cols: 120, rows: 30, seq: 0, dataB64: encodeBase64(new TextEncoder().encode("wide screen")) }),
      output(1, " and more"),
    );

    await waitFor(() => expect(h.sinks).toHaveLength(2));
    expect(h.sinks[1]!.screen()).toBe("wide screen and more");
    // Nothing was written into the outgoing terminal after its last legitimate byte.
    expect(h.sinks[0]!.screen()).toBe("");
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

  it("fits the fixed screen to the pane it is in, and never resizes the terminal", async () => {
    const h = harness();
    const view = mount(h);
    await deliver(h, snapshot());
    await waitFor(() => expect(h.sinks).toHaveLength(1));

    const frame = view.container.querySelector("[data-terminal-scale]");
    // The binding's size, unchanged: nothing was reflowed to the 1200x800 pane.
    expect(frame?.getAttribute("data-terminal-cols")).toBe("80");
    expect(frame?.getAttribute("data-terminal-rows")).toBe("24");
    // 800x400 of terminal in 1200x800 of pane, height-limited: exactly 1.5. A missing measurement
    // effect leaves the initial 1 here, which is what makes this assertion able to fail at all.
    await waitFor(() => expect(Number(frame?.getAttribute("data-terminal-scale"))).toBeCloseTo(1.5, 5));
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

  it("says a session in another mode is not in a terminal yet, rather than waiting forever", async () => {
    const h = harness({ mode: "sdk" });
    mount(h);
    expect(screen.getByLabelText("terminal pending").textContent).toMatch(/agent is in sdk mode/);
  });

  it("says an ended session has no terminal to attach to", async () => {
    const h = harness({ status: "ended", mode: "sdk" });
    mount(h);
    expect(screen.getByLabelText("terminal pending").textContent).toMatch(/has ended/);
  });

  it("says so when the daemon does not report modes at all", async () => {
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
