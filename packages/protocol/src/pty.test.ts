import { describe, expect, it } from "vitest";
import { ClientCommand, DaemonEvent, EventKind } from "./index.js";
import { BindingSpec, RebindTarget, rebindTier, SpawnArgs } from "./binding.js";
import {
  DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS, PTY_OUTPUT_BINARY_TYPE, PtyActivity, PtyAttach, PtyInput,
  PtyOutput, PtyResize, PtySnapshot, isTerminalReportOnly, ptyStreamRequestId,
} from "./pty.js";
import { MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS } from "./shell.js";
import { BinaryFrameHeader } from "./binary.js";
import { FS_READ_CHUNK, FS_WRITE_CHUNK } from "./fs.js";

describe("the pty terminal channel (§7.2, §7.4)", () => {
  it("routes pty.attach / pty.detach / pty.input through ClientCommand", () => {
    for (const type of ["pty.attach", "pty.detach"] as const) {
      expect(ClientCommand.parse({ type, sessionId: "s-1" })).toEqual({ type, sessionId: "s-1" });
    }
    expect(ClientCommand.parse({ type: "pty.input", sessionId: "s-1", dataB64: "AQI=" }))
      .toEqual({ type: "pty.input", sessionId: "s-1", dataB64: "AQI=" });
  });

  it("routes pty.snapshot / pty.output through DaemonEvent", () => {
    expect(DaemonEvent.parse({
      type: "pty.snapshot", sessionId: "s-1", cols: 80, rows: 24, seq: 7, dataB64: "",
    })).toMatchObject({ type: "pty.snapshot", seq: 7, truncated: false });
    expect(DaemonEvent.parse({ type: "pty.output", sessionId: "s-1", seq: 0, dataB64: "AA==" }))
      .toEqual({ type: "pty.output", sessionId: "s-1", seq: 0, dataB64: "AA==" });
  });

  it("allows an empty payload and an empty snapshot, which is what a just-spawned PTY has", () => {
    expect(PtyInput.parse({ type: "pty.input", sessionId: "s", dataB64: "" }).dataB64).toBe("");
    // seq -1: nothing has been emitted yet, so there is no chunk to have folded in.
    expect(PtySnapshot.parse({ type: "pty.snapshot", sessionId: "s", cols: 80, rows: 24, seq: -1, dataB64: "" }).seq)
      .toBe(-1);
  });

  it("refuses a non-positive or absent terminal size on a snapshot", () => {
    for (const bad of [0, -1, 1.5]) {
      expect(PtySnapshot.safeParse({ type: "pty.snapshot", sessionId: "s", cols: bad, rows: 24, seq: 0, dataB64: "" }).success)
        .toBe(false);
    }
    expect(PtySnapshot.safeParse({ type: "pty.snapshot", sessionId: "s", rows: 24, seq: 0, dataB64: "" }).success).toBe(false);
  });

  it("keeps a pty.output seq non-negative — it names a chunk that exists", () => {
    expect(PtyOutput.safeParse({ type: "pty.output", sessionId: "s", seq: -1, dataB64: "" }).success).toBe(false);
  });

  it("carries a resize as its own command, bounded on both axes", () => {
    // A terminal that follows the pane is driven by a `ResizeObserver`, so a nonsense geometry is
    // one bad measurement away rather than one hostile client away - and an unbounded `cols` reaches
    // `child.resize` on a pre-authorization path.
    expect(ClientCommand.parse({ type: "pty.resize", sessionId: "s-1", cols: 120, rows: 36 }))
      .toEqual({ type: "pty.resize", sessionId: "s-1", cols: 120, rows: 36 });
    expect(PtyResize.safeParse({ type: "pty.resize", sessionId: "s-1", cols: 0, rows: 24 }).success).toBe(false);
    expect(PtyResize.safeParse({ type: "pty.resize", sessionId: "s-1", cols: 80, rows: 0 }).success).toBe(false);
    expect(PtyResize.safeParse({ type: "pty.resize", sessionId: "s-1", cols: 80.5, rows: 24 }).success).toBe(false);
    expect(PtyResize.safeParse({ type: "pty.resize", sessionId: "s-1", cols: MAX_TERMINAL_COLS + 1, rows: 24 }).success)
      .toBe(false);
    expect(PtyResize.safeParse({ type: "pty.resize", sessionId: "s-1", cols: 80, rows: MAX_TERMINAL_ROWS + 1 }).success)
      .toBe(false);
  });

  it("lets a client ask for terminal bytes on the binary path, and defaults to not asking", () => {
    // Absence is the compatibility promise: every client shipped so far omits the field and must keep
    // receiving base64, so `binary` may never acquire a default of true.
    expect(PtyAttach.parse({ type: "pty.attach", sessionId: "s-1" }).binary).toBeUndefined();
    expect(PtyAttach.parse({ type: "pty.attach", sessionId: "s-1", binary: true }).binary).toBe(true);
    expect(ClientCommand.parse({ type: "pty.attach", sessionId: "s-1", binary: true }))
      .toEqual({ type: "pty.attach", sessionId: "s-1", binary: true });
    expect(PtyAttach.safeParse({ type: "pty.attach", sessionId: "s-1", binary: "yes" }).success).toBe(false);
  });

  it("names the terminal stream in a way the existing binary header accepts", () => {
    // `requestId` is required and a terminal stream has no request to correlate with, so it names the
    // stream instead. A header the schema rejected would make the byte path silently undeliverable.
    const header = BinaryFrameHeader.safeParse({
      type: PTY_OUTPUT_BINARY_TYPE,
      requestId: ptyStreamRequestId("s-1"),
      sessionId: "s-1",
      seq: 0,
    });
    expect(header.success).toBe(true);
    expect(ptyStreamRequestId("s-1")).toBe("pty:s-1");
    // What actually keeps this apart from an `fs.*` transfer is `type`, not the requestId: RequestId
    // is any non-empty string, so a client could pick "pty:s-1" for a file read too, and every
    // consumer branches on `type` before it looks at correlation.
    expect(PTY_OUTPUT_BINARY_TYPE).not.toBe(FS_WRITE_CHUNK);
    expect(PTY_OUTPUT_BINARY_TYPE).not.toBe(FS_READ_CHUNK);
    expect(BinaryFrameHeader.safeParse({ type: FS_READ_CHUNK, requestId: ptyStreamRequestId("s-1") }).success)
      .toBe(true);
  });

  it("routes pty.activity through DaemonEvent, carrying nothing but the edge", () => {
    expect(DaemonEvent.parse({ type: "pty.activity", sessionId: "s-1", idle: false }))
      .toEqual({ type: "pty.activity", sessionId: "s-1", idle: false });
    // `idle` is required: an activity message that does not say which edge it is says nothing.
    expect(PtyActivity.safeParse({ type: "pty.activity", sessionId: "s-1" }).success).toBe(false);
    // And it is not an EventKind — the byte channel and its affordances stay out of the log (I4).
    expect(EventKind.options as readonly string[]).not.toContain("pty.activity");
  });

  /**
   * `pty.input` is parsed *before* the daemon decides whether this writer may write, so its payload is
   * an untrusted, pre-authorization allocation. `Buffer.from(x, "base64")` also silently discards
   * characters it does not recognise, so an unvalidated string turns typos into different keystrokes.
   */
  it("bounds and validates the keystroke payload it will decode", () => {
    expect(PtyInput.safeParse({ type: "pty.input", sessionId: "s", dataB64: "not base64!" }).success).toBe(false);
    expect(PtyInput.safeParse({ type: "pty.input", sessionId: "s", dataB64: "AQ" }).success).toBe(false);
    expect(PtyInput.safeParse({
      type: "pty.input", sessionId: "s", dataB64: "A".repeat(64 * 1024 + 4),
    }).success).toBe(false);
    // A paste-sized payload is still fine.
    expect(PtyInput.safeParse({
      type: "pty.input", sessionId: "s", dataB64: Buffer.from("x".repeat(4096)).toString("base64"),
    }).success).toBe(true);
  });

  /**
   * I4, as a schema assertion. Terminal bytes must never become a normalized event: the log is
   * archived and replayed, and a keystroke echo is neither content nor bounded.
   */
  it("adds no event kind for terminal bytes", () => {
    expect(EventKind.options).not.toContain("pty_output");
    expect(EventKind.options.filter((kind) => kind.startsWith("pty"))).toEqual([]);
  });

  it("defaults to the VT100 size every terminal starts from", () => {
    expect([DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS]).toEqual([80, 24]);
  });
});

describe("terminal size as a binding property (§7.3)", () => {
  const pty: BindingSpec = { vendor: "claude", mode: "pty", cols: 80, rows: 24 };
  const sdk: BindingSpec = { vendor: "claude", mode: "sdk" };

  it("prices a resize as T1 — a restart, not a free toggle", () => {
    expect(rebindTier(pty, { cols: 120 }, true)).toBe("T1");
    expect(rebindTier(pty, { rows: 50 }, true)).toBe("T1");
  });

  it("calls the same size a no-op, so a client echoing its dimensions restarts nothing", () => {
    expect(rebindTier(pty, { cols: 80, rows: 24 }, true)).toBeNull();
    expect(rebindTier(pty, { mode: "pty", cols: 80, rows: 24 }, true)).toBeNull();
  });

  it("ignores a size on a binding that has no terminal", () => {
    // An sdk agent has no screen; restarting it because a pane reported its width would be a
    // restart for nothing.
    expect(rebindTier(sdk, { cols: 200, rows: 60 }, true)).toBeNull();
  });

  it("carries the size on the binding and the rebind target, which strip what they do not declare", () => {
    expect(BindingSpec.parse({ vendor: "claude", mode: "pty", cols: 100, rows: 30 }))
      .toMatchObject({ cols: 100, rows: 30 });
    expect(RebindTarget.parse({ mode: "pty", cols: 100, rows: 30 })).toMatchObject({ cols: 100, rows: 30 });
  });

  it("bounds the size a client may ask a daemon to allocate", () => {
    // `SpawnArgs` is a passthrough, so an undeclared `cols` would reach a subprocess spawn regardless;
    // what declaring it adds is *refusal* of a value that is not a terminal size.
    expect(SpawnArgs.safeParse({ cols: 100_000 }).success).toBe(false);
    expect(SpawnArgs.safeParse({ rows: "24" }).success).toBe(false);
    expect(BindingSpec.safeParse({ vendor: "claude", mode: "pty", rows: 0 }).success).toBe(false);
  });
});

/**
 * The emulator's own answers, told apart from a person's keystrokes (§7.2 R3).
 *
 * Measured rather than imagined: opening a terminal view on a real `claude` 2.1.218 through the
 * shipping client sends exactly two unsolicited `pty.input` chunks, both `ESC [ I` - xterm.js
 * reporting focus through the same `onData` a keystroke arrives on. `cadred` took that as an act of
 * typing and handed the reader a 70-second turn lease they never asked for.
 */
describe("isTerminalReportOnly (§7.2 R3)", () => {
  const bytes = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));

  it("accepts the reports a terminal emulator sends upstream on its own", () => {
    // The measured one, and the only one this CLI actually produces.
    expect(isTerminalReportOnly(bytes("\u001b[I"))).toBe(true);
    expect(isTerminalReportOnly(bytes("\u001b[O"))).toBe(true);
    // Two in one chunk is still nothing but reports.
    expect(isTerminalReportOnly(bytes("\u001b[I\u001b[O"))).toBe(true);
    // Device attributes: xterm.js answers DA1 with `CSI ? 1 ; 2 c`, DA2 with `CSI > 0 ; 276 ; 0 c`.
    expect(isTerminalReportOnly(bytes("\u001b[?1;2c"))).toBe(true);
    expect(isTerminalReportOnly(bytes("\u001b[>0;276;0c"))).toBe(true);
    // Device status, mode report, window size report, DECRPSS, colour report.
    expect(isTerminalReportOnly(bytes("\u001b[0n"))).toBe(true);
    expect(isTerminalReportOnly(bytes("\u001b[?2004;1$y"))).toBe(true);
    expect(isTerminalReportOnly(bytes("\u001b[8;36;120t"))).toBe(true);
    expect(isTerminalReportOnly(bytes("\u001bP1$r0m\u001b\\"))).toBe(true);
    expect(isTerminalReportOnly(bytes("\u001b]11;rgb:1e1e/1e1e/1e1e\u001b\\"))).toBe(true);
  });

  it("refuses everything a person can type", () => {
    expect(isTerminalReportOnly(bytes("a"))).toBe(false);
    expect(isTerminalReportOnly(bytes("\\r"))).toBe(false);
    expect(isTerminalReportOnly(bytes("\\u0003"))).toBe(false);
    // Arrow keys, function keys and their modified forms are CSI too - none of them is a report.
    expect(isTerminalReportOnly(bytes("\u001b[A"))).toBe(false);
    expect(isTerminalReportOnly(bytes("\u001b[3~"))).toBe(false);
    expect(isTerminalReportOnly(bytes("\u001bOR"))).toBe(false);
    // A bare `CSI c` is the *request* a program sends; only a prefixed reply comes back upstream.
    expect(isTerminalReportOnly(bytes("\u001b[c"))).toBe(false);
    // Cursor Position Report is excluded on purpose: modified F3 is `CSI 1 ; 2 R`, and admitting it
    // would let one keystroke past the turn lease. See the grammar's comment in `pty.ts`.
    expect(isTerminalReportOnly(bytes("\u001b[1;2R"))).toBe(false);
  });

  it("is whole-chunk, so nothing rides in behind a report", () => {
    // The forgery this closes: a real report with a keystroke appended to it.
    expect(isTerminalReportOnly(bytes("\u001b[I\\r"))).toBe(false);
    expect(isTerminalReportOnly(bytes("\u001b[Ils -la\\r"))).toBe(false);
    expect(isTerminalReportOnly(bytes("x\u001b[I"))).toBe(false);
    // A DCS payload may only spell the settings DECRPSS reports - not arbitrary text.
    expect(isTerminalReportOnly(bytes("\u001bP1$rrm -rf /\u001b\\"))).toBe(false);
  });

  it("calls an empty write, and anything big, ordinary input", () => {
    expect(isTerminalReportOnly(new Uint8Array())).toBe(false);
    // A paste is not an answer however it is shaped, and is rejected on its length alone.
    expect(isTerminalReportOnly(bytes("\u001b[I".repeat(200)))).toBe(false);
  });
});
