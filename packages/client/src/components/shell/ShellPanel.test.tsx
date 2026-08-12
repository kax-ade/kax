import { describe, expect, it } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { StoreApi } from "zustand/vanilla";
import { AppProvider } from "../../react/context.js";
import { createSessionStore, type SessionState, type ShellPanelState } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import type { TerminalSink, TerminalSinkFactory } from "../terminal/sink.js";
import { decodeBase64 } from "../terminal/ptyStream.js";
import type { ShellFrame } from "./shellStream.js";
import { ShellPanelStrip } from "./ShellPanelStrip.js";

/** A terminal that records instead of rendering — see `TerminalView.test.tsx` for why. */
class FakeSink implements TerminalSink {
  readonly log: string[] = [];
  disposed = false;
  cols: number;
  rows: number;
  private handler: ((data: string) => void) | undefined;

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
  }

  write(bytes: Uint8Array): void { this.log.push(`write:${new TextDecoder().decode(bytes)}`); }
  reset(): void { this.log.push("reset"); }
  onData(handler: (data: string) => void): () => void {
    this.handler = handler;
    return () => { this.handler = undefined; };
  }
  focus(): void {}
  applyTheme(): void {}
  naturalSize(): { width: number; height: number } { return { width: this.cols * 10, height: this.rows * 20 }; }
  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    this.log.push(`resize:${cols}x${rows}`);
  }
  dispose(): void { this.disposed = true; }
  type(data: string): void { this.handler?.(data); }
  screen(): string {
    const since = this.log.lastIndexOf("reset");
    return this.log.slice(since + 1).filter((e) => e.startsWith("write:")).map((e) => e.slice(6)).join("");
  }
}

const shell = (over: Partial<ShellPanelState> = {}): ShellPanelState => ({
  terminalId: "t-1",
  cwd: "C:/work/cadre",
  cols: 80,
  rows: 24,
  shell: "cmd.exe",
  createdAt: "2026-08-12T00:00:00.000Z",
  controlling: true,
  ...over,
});

function harness() {
  const store = createSessionStore();
  const listeners = new Map<string, Set<(frame: ShellFrame) => void>>();
  const calls = {
    opened: [] as unknown[],
    lists: 0,
    attached: [] as string[],
    detached: [] as string[],
    resyncs: [] as string[],
    keystrokes: [] as { terminalId: string; text: string }[],
    resizes: [] as { terminalId: string; cols: number; rows: number }[],
    claims: [] as string[],
    closes: [] as string[],
  };
  const sinks: FakeSink[] = [];
  const controller = {
    openShell(options: unknown) { calls.opened.push(options); },
    listShells() { calls.lists += 1; },
    shellAttach(terminalId: string, listener: (frame: ShellFrame) => void) {
      calls.attached.push(terminalId);
      const set = listeners.get(terminalId) ?? new Set();
      set.add(listener);
      listeners.set(terminalId, set);
      return () => {
        calls.detached.push(terminalId);
        set.delete(listener);
      };
    },
    shellResync(terminalId: string) { calls.resyncs.push(terminalId); },
    sendShellInput(terminalId: string, dataB64: string) {
      calls.keystrokes.push({ terminalId, text: new TextDecoder().decode(decodeBase64(dataB64)) });
    },
    resizeShell(terminalId: string, cols: number, rows: number) { calls.resizes.push({ terminalId, cols, rows }); },
    claimShell(terminalId: string) { calls.claims.push(terminalId); },
    closeShell(terminalId: string) { calls.closes.push(terminalId); },
  } as unknown as Controller;

  const createSink: TerminalSinkFactory = async (_host, { cols, rows }) => {
    const sink = new FakeSink(cols, rows);
    sinks.push(sink);
    return sink;
  };

  const view = (store_: StoreApi<SessionState> = store) => render(
    <AppProvider value={{ store: store_, controller }}>
      <ShellPanelStrip createSink={createSink} />
    </AppProvider>,
  );

  return {
    store,
    controller,
    calls,
    sinks,
    view,
    emit(terminalId: string, frame: ShellFrame) {
      act(() => { for (const listener of [...(listeners.get(terminalId) ?? [])]) listener(frame); });
    },
  };
}

/**
 * Make every element report a box, which jsdom otherwise measures as zero.
 *
 * Scoped to one test and restored, because a global layout stub quietly changes what every other
 * test in this file measures - and "measures nothing" is itself a case under test below.
 */
function laidOut(width: number, height: number): () => void {
  const w = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  const h = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => height });
  return () => {
    // **Deleted, not re-defined, when there was nothing there.** `clientWidth` lives on
    // `Element.prototype` in jsdom, so `HTMLElement.prototype` has no own descriptor to restore -
    // and a restore that skipped on `undefined` would leave this stub in place for every test after
    // it. That is not hypothetical: it is what made the "not laid out" case below measure 1200x800
    // and fail.
    if (w) Object.defineProperty(HTMLElement.prototype, "clientWidth", w);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
    if (h) Object.defineProperty(HTMLElement.prototype, "clientHeight", h);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight;
  };
}

const snapshotFrame = (terminalId: string, over: Partial<{ seq: number; cols: number; rows: number; dataB64: string }> = {}): ShellFrame => ({
  type: "shell.snapshot", terminalId, cols: 80, rows: 24, seq: -1, dataB64: "", truncated: false, ...over,
});

describe("the terminal panel — where a user goes to find a terminal", () => {
  it("offers a new terminal even with nothing open, and says what it is", async () => {
    // The origin of the whole feature: a user with 35 conversations and no session that could show
    // "Run in a terminal…" had nothing on screen that named a terminal at all.
    const h = harness();
    h.view();
    await userEvent.click(screen.getByLabelText("terminals"));
    expect(screen.getByText(/plain\s+shell, not the agent/)).toBeTruthy();
    await userEvent.click(screen.getByLabelText("new terminal"));
    expect(h.calls.opened).toEqual([{}]);
  });

  it("asks the daemon what terminals it already has, so a reload finds them", async () => {
    // Ownership is by principal, not by connection: the terminals survived the reload, and without
    // this the panel would look empty and "New terminal" would spend a cap re-opening one.
    const h = harness();
    h.store.getState().setConnection("connected");
    h.view();
    await waitFor(() => expect(h.calls.lists).toBeGreaterThan(0));
  });

  it("shows several at once, one tab each, and switches between them", async () => {
    const h = harness();
    act(() => {
      h.store.getState().setShells([
        shell({ terminalId: "t-1", cwd: "C:/work/cadre" }),
        shell({ terminalId: "t-2", cwd: "C:/work/other", controlling: false }),
      ]);
    });
    h.view();
    await userEvent.click(screen.getByLabelText("terminals"));
    expect(screen.getByLabelText("terminal cadre")).toBeTruthy();
    expect(screen.getByLabelText("terminal other")).toBeTruthy();
    await waitFor(() => expect(h.calls.attached).toEqual(["t-1"]));

    await userEvent.click(screen.getByLabelText("terminal other"));
    // Remounted, not retargeted: a terminal holds a screen and a sequence cursor, and a retargeted
    // view would show the previous terminal's screen until its next snapshot arrived.
    await waitFor(() => expect(h.calls.attached).toEqual(["t-1", "t-2"]));
    expect(h.calls.detached).toEqual(["t-1"]);
  });

  it("keeps two terminals' bytes on their own screens", async () => {
    const h = harness();
    act(() => { h.store.getState().setShells([shell({ terminalId: "t-1" }), shell({ terminalId: "t-2" })]); });
    h.view();
    await userEvent.click(screen.getByLabelText("terminals"));
    await waitFor(() => expect(h.sinks.length).toBe(1));
    h.emit("t-1", snapshotFrame("t-1"));
    h.emit("t-1", { type: "shell.output", terminalId: "t-1", seq: 0, dataB64: Buffer.from("FIRST").toString("base64") });
    // A frame for the terminal this view is not showing must reach nothing here.
    h.emit("t-2", { type: "shell.output", terminalId: "t-2", seq: 0, dataB64: Buffer.from("SECOND").toString("base64") });
    expect(h.sinks[0]!.screen()).toBe("FIRST");
  });

  it("renders the output of a real command back onto the screen", async () => {
    const h = harness();
    act(() => { h.store.getState().setShells([shell()]); });
    h.view();
    await userEvent.click(screen.getByLabelText("terminals"));
    await waitFor(() => expect(h.sinks.length).toBe(1));
    h.emit("t-1", snapshotFrame("t-1", { seq: 0, dataB64: Buffer.from("C:\\work\\cadre>").toString("base64") }));
    h.emit("t-1", { type: "shell.output", terminalId: "t-1", seq: 1, dataB64: Buffer.from("hi\r\n").toString("base64") });
    expect(h.sinks[0]!.screen()).toBe("C:\\work\\cadre>hi\r\n");
  });

  it("types only when it holds the keyboard, and offers to take it when it does not", async () => {
    const h = harness();
    act(() => { h.store.getState().setShells([shell({ controlling: false })]); });
    h.view();
    await userEvent.click(screen.getByLabelText("terminals"));
    await waitFor(() => expect(h.sinks.length).toBe(1));
    act(() => { h.sinks[0]!.type("ls\r"); });
    expect(h.calls.keystrokes).toEqual([]);
    expect(screen.getByLabelText("shell read only")).toBeTruthy();

    await userEvent.click(screen.getByText("Take the keyboard"));
    expect(h.calls.claims).toEqual(["t-1"]);
    act(() => { h.store.getState().setShellControlling("t-1", true); });
    await waitFor(() => expect(screen.queryByLabelText("shell read only")).toBeNull());
    act(() => { h.sinks[0]!.type("ls\r"); });
    expect(h.calls.keystrokes).toEqual([{ terminalId: "t-1", text: "ls\r" }]);
  });

  it("resizes to the pane and tells the daemon — but only from the controlling view", async () => {
    const h = harness();
    const restore = laidOut(1200, 800);
    try {
      act(() => { h.store.getState().setShells([shell({ controlling: false })]); });
      h.view();
      await userEvent.click(screen.getByLabelText("terminals"));
      await waitFor(() => expect(h.sinks.length).toBe(1));
      // A read-only view never measures: two panes of one terminal both resizing it would leave the
      // shell redrawing at whichever size lost the race last.
      expect(h.calls.resizes).toEqual([]);

      act(() => { h.store.getState().setShellControlling("t-1", true); });
      // The fake renders its 80x24 grid at 800x480, so a cell is 10x20 and a 1200x800 pane holds
      // 120x40 of them.
      await waitFor(() => expect(h.calls.resizes).toEqual([{ terminalId: "t-1", cols: 120, rows: 40 }]));
      expect(h.sinks[0]!.log).toContain("resize:120x40");
    } finally {
      restore();
    }
  });

  /**
   * **This test replaces one that certified the defect it was written to describe.**
   *
   * It used to assert `{ cols: 1, rows: 1 }` reached the daemon, with a comment explaining that
   * jsdom reports 0x0 for an unlaid-out box and `fitToBox` floors that to 1x1. The flooring is
   * right where it lives - `xterm.resize(0, 0)` throws and the protocol rejects a zero axis - but
   * *sending* it is not: a hidden tab measures zero (VS Code hides an inactive pane with
   * `display: none`), so a shell would be shrunk to one cell by a pane nobody is looking at. The
   * caller now declines to measure a box with no area, and this pins that.
   */
  it("says nothing about a pane that has not been laid out, rather than shrinking the shell to 1x1", async () => {
    const h = harness();
    act(() => { h.store.getState().setShells([shell()]); });
    h.view();
    await userEvent.click(screen.getByLabelText("terminals"));
    await waitFor(() => expect(h.sinks.length).toBe(1));
    // jsdom computes no layout, so every box here measures zero.
    expect(h.calls.resizes).toEqual([]);
    expect(h.sinks[0]!.log.some((entry) => entry.startsWith("resize:"))).toBe(false);
  });

  it("applies a snapshot at a new size in place rather than rebuilding the terminal", async () => {
    const h = harness();
    act(() => { h.store.getState().setShells([shell()]); });
    h.view();
    await userEvent.click(screen.getByLabelText("terminals"));
    await waitFor(() => expect(h.sinks.length).toBe(1));
    h.emit("t-1", snapshotFrame("t-1", { cols: 132, rows: 43, dataB64: Buffer.from("resized").toString("base64") }));
    expect(h.sinks).toHaveLength(1);
    expect(h.sinks[0]!.cols).toBe(132);
    expect(h.sinks[0]!.screen()).toBe("resized");
  });

  it("re-attaches on a gap rather than leaving a hole nothing can fill", async () => {
    const h = harness();
    act(() => { h.store.getState().setShells([shell()]); });
    h.view();
    await userEvent.click(screen.getByLabelText("terminals"));
    await waitFor(() => expect(h.sinks.length).toBe(1));
    h.emit("t-1", snapshotFrame("t-1", { seq: 0 }));
    h.emit("t-1", { type: "shell.output", terminalId: "t-1", seq: 5, dataB64: "" });
    expect(h.calls.resyncs).toEqual(["t-1"]);
  });

  it("says why a terminal was refused, since a terminal renders no transcript", async () => {
    const h = harness();
    h.view();
    act(() => { h.store.getState().setShellError("terminals are local-only in this release"); });
    await waitFor(() => expect(screen.getByLabelText("terminal refused").textContent).toContain("local-only"));
  });

  it("kills the shell only from the explicit action, never from hiding the panel", async () => {
    const h = harness();
    act(() => { h.store.getState().setShells([shell()]); });
    h.view();
    await userEvent.click(screen.getByLabelText("terminals"));
    await userEvent.click(screen.getByLabelText("terminals")); // hide
    expect(h.calls.closes).toEqual([]);
    await userEvent.click(screen.getByLabelText("terminals")); // show again
    await userEvent.click(screen.getByLabelText("close terminal"));
    expect(h.calls.closes).toEqual(["t-1"]);
  });
});
