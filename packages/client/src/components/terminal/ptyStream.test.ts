import { describe, expect, it } from "vitest";
import type { PtyOutputMsg, PtySnapshotMsg } from "@cadre/protocol";
import { MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS } from "@cadre/protocol";
import {
  MAX_LETTERBOX_SCALE,
  cellSizeOf,
  decodeBase64,
  encodeBase64,
  encodeKeystroke,
  encodeKeystrokeChunks,
  fitToBox,
  letterboxScale,
  ptyAction,
} from "./ptyStream.js";

function snapshot(overrides: Partial<PtySnapshotMsg> = {}): PtySnapshotMsg {
  return {
    type: "pty.snapshot",
    sessionId: "s-1",
    cols: 80,
    rows: 24,
    seq: 4,
    dataB64: encodeBase64(new TextEncoder().encode("screen")),
    truncated: false,
    ...overrides,
  };
}

function output(seq: number, text = "chunk"): PtyOutputMsg {
  return {
    type: "pty.output",
    sessionId: "s-1",
    seq,
    dataB64: encodeBase64(new TextEncoder().encode(text)),
  };
}

function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

describe("what a terminal does with a pty frame", () => {
  it("replays a snapshot onto a cleared screen, and expects the chunk after it", () => {
    // `seq` names the last chunk folded in, so the next frame is seq + 1. Off by one in the other
    // direction would write a chunk the snapshot already contains, doubling a line on screen.
    const action = ptyAction(undefined, snapshot({ seq: 4 }));
    expect(action).toMatchObject({ kind: "reset", nextSeq: 5, cols: 80, rows: 24, truncated: false });
    expect(action.kind === "reset" && text(action.bytes)).toBe("screen");
  });

  it("expects seq 0 from a just-spawned pty, whose snapshot reports seq -1", () => {
    expect(ptyAction(undefined, snapshot({ seq: -1, dataB64: "" }))).toMatchObject({ kind: "reset", nextSeq: 0 });
  });

  it("carries the truncation flag through, because a best-effort screen may say so", () => {
    expect(ptyAction(undefined, snapshot({ truncated: true }))).toMatchObject({ truncated: true });
  });

  it("writes the frame it expects, and advances", () => {
    const action = ptyAction(5, output(5, "hello"));
    expect(action).toMatchObject({ kind: "write", nextSeq: 6 });
    expect(action.kind === "write" && text(action.bytes)).toBe("hello");
  });

  it("ignores a chunk the snapshot already covered", () => {
    // Real: `PtyBridge.attach` sends the snapshot before recording the subscription, but a client
    // that re-attaches has frames of the old subscription still in flight behind it.
    expect(ptyAction(5, output(4))).toEqual({ kind: "ignore" });
  });

  it("ignores output that arrives before any snapshot rather than calling it a gap", () => {
    // Treating this as a gap would re-attach in response to the ordinary case, which loops.
    expect(ptyAction(undefined, output(9))).toEqual({ kind: "ignore" });
  });

  it("calls for a re-attach on a gap, because a byte channel has no fromSeq", () => {
    expect(ptyAction(5, output(7))).toEqual({ kind: "reattach" });
  });
});

describe("the byte codec", () => {
  it("round-trips arbitrary bytes, including the ones a terminal actually sends", () => {
    const bytes = new Uint8Array([0x00, 0x03, 0x1b, 0x5b, 0x41, 0xff]);
    expect(decodeBase64(encodeBase64(bytes))).toEqual(bytes);
  });

  it("produces padded RFC 4648, which is what the protocol validates", () => {
    // `PtyInput.dataB64` is regex-checked in `@cadre/protocol`, so an unpadded or url-safe encoder
    // here would have every keystroke rejected before the daemon looked at who was typing.
    expect(encodeBase64(new Uint8Array([0x03]))).toBe("Aw==");
    expect(encodeKeystroke("a")).toMatch(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
  });

  it("encodes a keystroke as UTF-8 bytes, not as code units", () => {
    // A paste can contain anything. Sending code units would corrupt every character above U+007F.
    expect(decodeBase64(encodeKeystroke("é"))).toEqual(new Uint8Array([0xc3, 0xa9]));
  });

  it("survives a payload larger than the argument limit of one call", () => {
    // `String.fromCharCode(...bytes)` spreads, and a snapshot is tens of kilobytes; unchunked this
    // throws RangeError on a real screen rather than on a fixture.
    const bytes = new Uint8Array(200_000).fill(0x41);
    expect(decodeBase64(encodeBase64(bytes)).byteLength).toBe(200_000);
  });

  it("reads an empty payload as no bytes", () => {
    expect(decodeBase64("")).toEqual(new Uint8Array(0));
  });
});

/**
 * A paste is one keystroke event carrying a clipboard.
 *
 * `pty.input.dataB64` is capped at 64 KiB of base64 by a zod `.max()`, so an oversized frame is
 * **rejected rather than truncated** - the whole paste reaches no process. Pasting a log into a
 * terminal is an ordinary thing to do, which makes this an ordinary failure rather than an edge one.
 */
describe("keystrokes that are really a paste", () => {
  it("sends one frame when one frame is legal", () => {
    expect(encodeKeystrokeChunks("ls\r")).toEqual([encodeKeystroke("ls\r")]);
  });

  it("sends nothing for nothing", () => {
    expect(encodeKeystrokeChunks("")).toEqual([]);
  });

  it("splits a paste into frames the protocol will accept", () => {
    const paste = "x".repeat(100 * 1024);
    const chunks = encodeKeystrokeChunks(paste);

    expect(chunks).toHaveLength(4);
    // The limit the daemon actually enforces, restated here rather than trusted: 64 KiB of base64.
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(64 * 1024);
    // And the bytes are all there, in order - a split that lost or reordered a chunk would put
    // scrambled input into somebody's shell.
    expect(chunks.map((chunk) => new TextDecoder().decode(decodeBase64(chunk))).join("")).toBe(paste);
  });

  it("keeps the byte stream intact across a multi-byte character on a chunk boundary", () => {
    // Split on *bytes*, so a character can straddle two frames. That is fine - the daemon writes what
    // it is given to the PTY master and the frames arrive in order - but only if the halves are exact.
    const chunks = encodeKeystrokeChunks("aé", 2);
    expect(chunks).toHaveLength(2);
    const bytes = chunks.flatMap((chunk) => [...decodeBase64(chunk)]);
    expect(new TextDecoder().decode(new Uint8Array(bytes))).toBe("aé");
  });
});

describe("letterboxing a fixed screen (§7.3)", () => {
  it("scales down to the tighter of the two axes", () => {
    expect(letterboxScale({ width: 400, height: 600 }, { width: 800, height: 1200 })).toBe(0.5);
    expect(letterboxScale({ width: 800, height: 300 }, { width: 800, height: 1200 })).toBe(0.25);
  });

  it("enlarges into a pane with room to spare, since the grid cannot grow", () => {
    // 80x24 is the binding's, so the only way to use a bigger pane is a bigger picture of it.
    expect(letterboxScale({ width: 1200, height: 800 }, { width: 800, height: 400 })).toBe(1.5);
  });

  it("stops enlarging at the cap rather than filling a wall", () => {
    // Uncapped this is 5x on an ultrawide, where the rescaling artefact is louder than the text.
    expect(letterboxScale({ width: 4000, height: 4000 }, { width: 800, height: 400 })).toBe(MAX_LETTERBOX_SCALE);
  });

  it("treats an unmeasured pane as 'do not scale' rather than as zero", () => {
    // A hidden tab measures 0. A scale of 0 collapses the element and is indistinguishable from
    // 'not laid out yet', so nothing would ever bring it back.
    expect(letterboxScale({ width: 0, height: 0 }, { width: 800, height: 400 })).toBe(1);
    expect(letterboxScale({ width: 400, height: 300 }, { width: 0, height: 0 })).toBe(1);
  });
});

describe("fitting a terminal to its pane — the driving view's calculation, for either kind", () => {
  it("floors, so a half-visible column is never claimed", () => {
    expect(fitToBox({ width: 209, height: 119 }, { width: 10, height: 20 })).toEqual({ cols: 20, rows: 5 });
  });

  it("never goes below 1x1, whatever a pane that has not been laid out measures", () => {
    // `xterm.resize(0, 0)` throws, and a `shell.resize` / `pty.resize` of 0 is rejected by the protocol's bounds.
    expect(fitToBox({ width: 0, height: 0 }, { width: 10, height: 20 })).toEqual({ cols: 1, rows: 1 });
    expect(fitToBox({ width: -5, height: 100 }, { width: 10, height: 20 })).toEqual({ cols: 1, rows: 5 });
    expect(fitToBox({ width: 100, height: 100 }, { width: 0, height: 0 })).toEqual({ cols: 1, rows: 1 });
  });

  it("caps at the protocol's own bounds, so a huge window cannot ask for a huge screen buffer", () => {
    const huge = fitToBox({ width: 1e6, height: 1e6 }, { width: 1, height: 1 });
    expect(huge).toEqual({ cols: MAX_TERMINAL_COLS, rows: MAX_TERMINAL_ROWS });
  });

  it("survives a non-finite measurement rather than sending NaN to the daemon", () => {
    expect(fitToBox({ width: Number.NaN, height: 100 }, { width: 10, height: 20 })).toEqual({ cols: 1, rows: 5 });
  });
});

describe("cellSizeOf", () => {
  it("derives a cell from the rendered grid, using only the public surface", () => {
    expect(cellSizeOf({ width: 800, height: 480 }, { cols: 80, rows: 24 })).toEqual({ width: 10, height: 20 });
  });

  it("reports nothing for a terminal that has not been laid out", () => {
    expect(cellSizeOf({ width: 0, height: 0 }, { cols: 0, rows: 0 })).toEqual({ width: 0, height: 0 });
  });
});
