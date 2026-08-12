import { describe, expect, it } from "vitest";
import { shellAction, shellPanelTitle } from "./shellStream.js";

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

describe("shellPanelTitle", () => {
  it("names the directory, on either separator", () => {
    expect(shellPanelTitle("C:\\work\\cadre")).toBe("cadre");
    expect(shellPanelTitle("/home/a/work/cadre/")).toBe("cadre");
    expect(shellPanelTitle("cadre")).toBe("cadre");
  });
});
