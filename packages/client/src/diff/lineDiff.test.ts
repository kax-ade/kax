import { describe, expect, it } from "vitest";
import { diffLines, diffStats, foldContext, splitLines, type DiffLine } from "./lineDiff.js";

const render = (lines: DiffLine[]) =>
  lines.map((l) => `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${l.oldNo ?? "."}:${l.newNo ?? "."} ${l.text}`);

/** Apply a diff's old side and new side back out, which any correct script must reproduce. */
const sides = (lines: DiffLine[]) => ({
  old: lines.filter((l) => l.kind !== "add").map((l) => l.text),
  new: lines.filter((l) => l.kind !== "del").map((l) => l.text),
});

describe("splitLines", () => {
  it("does not invent a line for a trailing newline, and reads an empty text as no lines", () => {
    expect(splitLines("")).toEqual([]);
    expect(splitLines("a\n")).toEqual(["a"]);
    expect(splitLines("a\r\nb")).toEqual(["a", "b"]);
    expect(splitLines("a\n\n")).toEqual(["a", ""]);
  });
});

describe("diffLines", () => {
  it("numbers both sides and shows a replacement as removals before additions", () => {
    expect(render(diffLines("a\nb\nc\nd", "a\nB\nC\nd"))).toEqual([
      " 1:1 a",
      "-2:. b",
      "-3:. c",
      "+.:2 B",
      "+.:3 C",
      " 4:4 d",
    ]);
  });

  it("finds a minimal script through a change in the middle of shared text", () => {
    const lines = diffLines("x\na\nb\nc\ny", "x\na\nc\nq\ny");
    expect(diffStats(lines)).toEqual({ added: 1, removed: 1 });
    expect(sides(lines)).toEqual({ old: ["x", "a", "b", "c", "y"], new: ["x", "a", "c", "q", "y"] });
  });

  it("handles a pure insertion and a pure deletion", () => {
    expect(diffStats(diffLines("", "a\nb"))).toEqual({ added: 2, removed: 0 });
    expect(diffStats(diffLines("a\nb", ""))).toEqual({ added: 0, removed: 2 });
  });

  it("stays correct, if not minimal, past the edit-distance cap", () => {
    const a = Array.from({ length: 300 }, (_, i) => `a${i}`).join("\n");
    const b = Array.from({ length: 300 }, (_, i) => `b${i}`).join("\n");
    const lines = diffLines(a, b, { maxEditDistance: 10 });
    expect(sides(lines)).toEqual({ old: splitLines(a), new: splitLines(b) });
    expect(diffStats(lines)).toEqual({ added: 300, removed: 300 });
  });

  it("diffs two large unrelated files at the default cap without holding the whole search", () => {
    const a = Array.from({ length: 20000 }, (_, i) => `a${i}`).join("\n");
    const b = Array.from({ length: 20000 }, (_, i) => `b${i}`).join("\n");
    const started = Date.now();
    const lines = diffLines(a, b);
    expect(diffStats(lines)).toEqual({ added: 20000, removed: 20000 });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("reproduces both sides for random edits", () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let round = 0; round < 50; round++) {
      const a = Array.from({ length: Math.floor(rand() * 30) }, () => String(Math.floor(rand() * 6)));
      const b = a.filter(() => rand() > 0.2).flatMap((l) => (rand() > 0.8 ? [l, "new"] : [l]));
      const lines = diffLines(a.join("\n"), b.join("\n"));
      expect(sides(lines)).toEqual({ old: a, new: b });
    }
  });

  it("starts numbering where a fragment starts", () => {
    expect(render(diffLines("a", "b", { oldStart: 40, newStart: 41 }))).toEqual(["-40:. a", "+.:41 b"]);
  });
});

describe("foldContext", () => {
  const context = (n: number, from = 1): DiffLine[] =>
    Array.from({ length: n }, (_, i) => ({ kind: "context", text: `c${from + i}`, oldNo: from + i, newNo: from + i }));

  it("folds a long unchanged run to three lines either side of the change", () => {
    const lines: DiffLine[] = [...context(20), { kind: "add", text: "x", newNo: 21 }, ...context(20, 21)];
    const segments = foldContext(lines);
    expect(segments.map((s) => `${s.kind}:${s.lines.length}`)).toEqual(["fold:17", "lines:7", "fold:17"]);
  });

  it("does not fold a run a fold row would not shorten", () => {
    const lines: DiffLine[] = [{ kind: "del", text: "x", oldNo: 1 }, ...context(7, 2), { kind: "add", text: "y", newNo: 9 }];
    expect(foldContext(lines).map((s) => s.kind)).toEqual(["lines"]);
  });

  it("folds nothing when there is no change", () => {
    expect(foldContext(context(2)).map((s) => s.kind)).toEqual(["lines"]);
  });
});
