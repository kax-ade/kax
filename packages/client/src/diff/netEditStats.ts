import { diffLineArrays, diffStats, type DiffStats } from "./lineDiff.js";
import type { ToolFileEdit } from "./fileEdits.js";

type Line = { original: number; text?: string } | { original?: never; text: string };

/**
 * Compose positioned Codex updates against the file's original line identities. Unknown lines
 * between hunks can act as anchors without knowing their text. A second edit of an inserted
 * line replaces that insertion rather than counting as a deletion from the original file.
 */
export function netEditStats(edits: readonly ToolFileEdit[]): DiffStats | undefined {
  if (edits.length < 2 || edits.some((edit) => edit.toolName !== "fileChange" ||
    edit.change !== "modified" || edit.binary || edit.hunks.length === 0)) return undefined;
  const current: Line[] = [];
  const deleted = new Map<number, string>();
  let originalLength = 0;
  let budget = 2_000_000;
  for (const edit of edits) {
    let offset = 0;
    let previousEnd = 0;
    for (const hunk of edit.hunks) {
      const { oldStart, oldLines } = hunk;
      if (!hunk.positioned || oldStart === undefined || oldLines === undefined) return undefined;
      // An empty old range names the line BEFORE the insertion, including 0 for the file start.
      const start = oldStart - (oldLines === 0 ? 0 : 1);
      const index = start + offset;
      if (start < previousEnd || index < 0 || index + oldLines > 100_000 ||
        hunk.lines.length > 10_000) return undefined;
      previousEnd = start + oldLines;
      while (current.length < index + oldLines) current.push({ original: originalLength++ });
      budget -= current.length + hunk.lines.length;
      if (budget < 0) return undefined;
      const replacement: Line[] = [];
      let consumed = 0;
      for (const line of hunk.lines) {
        if (line.kind === "add") {
          replacement.push({ text: line.text });
          continue;
        }
        if (consumed >= oldLines) return undefined;
        const prior = current[index + consumed++]!;
        // A shell write, rewind, truncated hunk or inconsistent patch can break the chain.
        if (prior.text !== undefined && prior.text !== line.text) return undefined;
        if (line.kind === "context") {
          replacement.push(prior.original === undefined ? prior : { original: prior.original, text: line.text });
        } else if (prior.original !== undefined) {
          deleted.set(prior.original, line.text);
        }
      }
      if (consumed !== oldLines) return undefined;
      current.splice(index, consumed, ...replacement);
      offset += replacement.length - consumed;
    }
  }
  const total: DiffStats = { added: 0, removed: 0 };
  let original = 0;
  let inserted: string[] = [];
  function countUntil(end: number) {
    const removed: string[] = [];
    for (; original < end; original++) {
      const line = deleted.get(original);
      if (line !== undefined) removed.push(line);
    }
    if (removed.length || inserted.length) {
      const stats = diffStats(diffLineArrays(removed, inserted, { maxEditDistance: 300 }));
      total.added += stats.added;
      total.removed += stats.removed;
      inserted = [];
    }
  }
  for (const line of current) {
    if (line.original === undefined) inserted.push(line.text);
    else {
      countUntil(line.original);
      original++;
    }
  }
  countUntil(originalLength);
  return total;
}
