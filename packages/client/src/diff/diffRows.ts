import type { DiffHunk } from "./fileEdits.js";
import { foldContext, type DiffLine } from "./lineDiff.js";

type Row =
  | { type: "line"; line: DiffLine; index: number }
  | { type: "fold"; id: string; lines: { line: DiffLine; index: number }[] }
  | { type: "gap"; count: number }
  | { type: "break" };

/** Flatten edits into rows, and the text of every line in row order for the tokenizer. */
export function buildRows(edits: readonly { readonly hunks: readonly DiffHunk[] }[], context: number): { rows: Row[]; texts: string[] } {
  const rows: Row[] = [];
  const texts: string[] = [];
  let foldId = 0;
  const numbered = (line: DiffLine) => {
    const index = texts.length;
    texts.push(line.text);
    return { line, index };
  };
  edits.forEach((edit, e) => {
    if (e > 0 && edit.hunks.length > 0 && rows.length > 0) rows.push({ type: "break" });
    let prevEnd: number | undefined;
    edit.hunks.forEach((hunk, h) => {
      if (h > 0) {
        // The file's own lines between two positioned hunks: counted, but not ours to show.
        const gap = hunk.positioned && hunk.oldStart !== undefined && prevEnd !== undefined ? hunk.oldStart - prevEnd : 0;
        rows.push(gap > 0 ? { type: "gap", count: gap } : { type: "break" });
      }
      for (const segment of foldContext(hunk.lines, context)) {
        if (segment.kind === "lines") {
          for (const line of segment.lines) rows.push({ type: "line", ...numbered(line) });
        } else {
          rows.push({ type: "fold", id: `f${foldId++}`, lines: segment.lines.map(numbered) });
        }
      }
      prevEnd =
        hunk.oldStart !== undefined
          ? hunk.oldStart + (hunk.oldLines ?? hunk.lines.filter((l) => l.kind !== "add").length)
          : undefined;
    });
  });
  return { rows, texts };
}
