import { describe, expect, it } from "vitest";
import { MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS } from "@cadre/protocol";
import { cellSizeOf, fitToBox, shellAction, shellPanelTitle } from "./shellStream.js";

const snapshot = (over: Partial<{ seq: number; cols: number; rows: number; dataB64: string; truncated: boolean }> = {}) => ({
  type: "shell.snapshot" as const,
  terminalId: "t-1",
  cols: 80,
  rows: 24,
  seq: -1,
  dataB64: "",
  truncated: false,
  ...over,
});

const output = (seq: number, dataB64 = "") => ({ type: "shell.output" as const, terminalId: "t-1", seq, dataB64 });

describe("what a shell frame means", () => {
  it("treats a snapshot as a screen to replay, not a delta", () => {
    const action = shellAction(undefined, snapshot({ seq: 7, dataB64: "aGk=", cols: 120, rows: 40 }));
    expect(action).toMatchObject({ kind: "reset", nextSeq: 8, cols: 120, rows: 40, truncated: false });
    expect(Buffer.from((action as { bytes: Uint8Array }).bytes).toString()).toBe("hi");
  });

  it("expects 0 after the snapshot of a terminal that has emitted nothing", () => {
    expect(shellAction(undefined, snapshot({ seq: -1 }))).toMatchObject({ nextSeq: 0 });
  });

  it("writes the next chunk in order and advances", () => {
    expect(shellAction(3, output(3, "aGk="))).toMatchObject({ kind: "write", nextSeq: 4 });
  });

  it("ignores a chunk the snapshot already carried, and one that overtook it", () => {
    // Overtaking is the ordinary case, not a gap: the attach is answered with exactly one snapshot
    // whose seq already covers the ring, so treating this as a gap would re-attach in a loop.
    expect(shellAction(undefined, output(0))).toEqual({ kind: "ignore" });
    expect(shellAction(5, output(4))).toEqual({ kind: "ignore" });
  });

  it("asks for a re-attach on a gap, because a byte channel has no fromSeq", () => {
    expect(shellAction(5, output(7))).toEqual({ kind: "reattach" });
  });
});

describe("fitting a shell to its pane — the calculation an agent PTY does not need", () => {
  it("floors, so a half-visible column is never claimed", () => {
    expect(fitToBox({ width: 209, height: 119 }, { width: 10, height: 20 })).toEqual({ cols: 20, rows: 5 });
  });

  it("never goes below 1x1, whatever a pane that has not been laid out measures", () => {
    // `xterm.resize(0, 0)` throws, and a `shell.resize` of 0 is rejected by the protocol's bounds.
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

describe("shellPanelTitle", () => {
  it("names the directory, on either separator", () => {
    expect(shellPanelTitle("C:\\work\\cadre")).toBe("cadre");
    expect(shellPanelTitle("/home/a/work/cadre/")).toBe("cadre");
    expect(shellPanelTitle("cadre")).toBe("cadre");
  });
});
