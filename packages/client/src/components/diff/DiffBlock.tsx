import { useMemo, useState } from "react";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING_INSET } from "../ui/focus.js";
import { useT } from "../../i18n/index.js";
import type { DiffHunk } from "../../diff/fileEdits.js";
import { foldContext, type DiffLine } from "../../diff/lineDiff.js";
import { languageOfPath, useTokenizedLines } from "../../diff/highlight.js";

/**
 * One file's unified diff: numbered rows, removed and added lines tinted from the `destructive` and
 * `ok` tokens, long unchanged runs folded behind "N unmodified lines".
 *
 * # Overflow
 *
 * Code never wraps and never widens the panel: the block scrolls sideways on its own, and the line
 * numbers stay pinned at its left edge while it does. Wrapping code reads worse than scrolling it
 * (an indented line that wraps looks like two statements), and a panel that scrolls sideways as a
 * whole loses the file headers off screen.
 *
 * `overflow-y-hidden` is not decoration: `overflow-x: auto` alone makes the browser compute the other
 * axis as `auto` too, and this block sits inside a tool card in the transcript, where a vertical
 * scroll container would catch the wheel (#1064). The block is as tall as its rows, so nothing is
 * clipped; only the sideways scroll is left, and only on a line wider than the block.
 *
 * # Size
 *
 * Rows are capped (`maxRows`) with a "show more" row, rather than virtualised: a turn's diff is
 * normally tens of rows, the cap keeps a pathological one (a generated file rewritten whole) from
 * mounting ten thousand rows, and the rows that are mounted stay searchable with the browser's find.
 */
export interface DiffBlockProps {
  /** The file, for its language. */
  path: string;
  /** The edits to show, in order. Each edit's hunks are separated from the next edit's by a rule. */
  edits: readonly { readonly hunks: readonly DiffHunk[] }[];
  /** Rows mounted before "show more". */
  maxRows?: number;
  /** Unchanged lines kept either side of a change. */
  context?: number;
  /** A non-interactive glance; the full diff remains available in Review. */
  preview?: boolean;
  className?: string;
}

type Row =
  | { type: "line"; line: DiffLine; index: number }
  | { type: "fold"; id: string; lines: { line: DiffLine; index: number }[] }
  | { type: "gap"; count: number }
  | { type: "break" };

const DEFAULT_MAX_ROWS = 400;

export function DiffBlock({ path, edits, maxRows = DEFAULT_MAX_ROWS, context = 3, preview = false, className }: DiffBlockProps) {
  const t = useT();
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [limit, setLimit] = useState(maxRows);

  const { rows } = useMemo(() => buildRows(edits, context), [edits, context]);
  const showLineNumbers = useMemo(
    () => edits.some((edit) => edit.hunks.some((hunk) => hunk.lines.some((line) => line.oldNo !== undefined || line.newNo !== undefined))),
    [edits],
  );
  const labels = useMemo(
    () => ({ add: t("session.review.addedLine"), del: t("session.review.removedLine") }),
    [t],
  );

  const { shown, hidden, visibleTexts, visibleSlotByIndex } = useMemo(() => {
    const expanded: Row[] = [];
    for (const row of rows) {
      if (row.type === "fold" && open.has(row.id)) {
        for (const entry of row.lines) expanded.push({ type: "line", ...entry });
      } else {
        expanded.push(row);
      }
    }
    const visible = expanded.slice(0, limit);
    const vTexts: string[] = [];
    const slotMap = new Map<number, number>();
    for (const row of visible) {
      if (row.type === "line") {
        slotMap.set(row.index, vTexts.length);
        vTexts.push(row.line.text);
      }
    }
    return { shown: visible, hidden: expanded.length - visible.length, visibleTexts: vTexts, visibleSlotByIndex: slotMap };
  }, [rows, open, limit]);

  // Tokenize only currently visible lines rather than every folded/capped line in a large diff.
  const tokens = useTokenizedLines(visibleTexts, languageOfPath(path));

  return (
    <div
      className={cn("scrollbar-monaco overflow-x-auto overflow-y-hidden", className)}
      data-diff-block=""
      role="region"
      aria-label={path}
      tabIndex={0}
    >
      <div className="w-max min-w-full font-mono text-xs leading-5">
        {shown.map((row, i) => {
          switch (row.type) {
            case "line": {
              const slot = visibleSlotByIndex.get(row.index);
              return (
                <LineRow
                  key={`l${row.index}`}
                  line={row.line}
                  html={slot === undefined ? null : (tokens?.[slot] ?? null)}
                  labels={labels}
                  showLineNumbers={showLineNumbers}
                  preview={preview}
                />
              );
            }
            case "fold":
              return preview ? (
                <div key={row.id} className="bg-muted/60 px-3 font-sans text-muted-foreground">
                  {t("session.review.unmodified", { count: row.lines.length })}
                </div>
              ) : (
                <button
                  key={row.id}
                  type="button"
                  data-diff-fold=""
                  aria-expanded={false}
                  onClick={() => setOpen((prev) => new Set(prev).add(row.id))}
                  className={cn("block w-full bg-muted/60 text-left text-muted-foreground hover:bg-accent hover:text-foreground", FOCUS_RING_INSET)}
                >
                  <span className="sticky left-0 inline-block px-3 py-0.5 font-sans">
                    {t("session.review.unmodified", { count: row.lines.length })}
                  </span>
                </button>
              );
            case "gap":
              return (
                <div key={`g${i}`} data-diff-gap="" className="bg-muted/60 text-muted-foreground">
                  <span className="sticky left-0 inline-block px-3 py-0.5 font-sans">
                    {t("session.review.unmodified", { count: row.count })}
                  </span>
                </div>
              );
            case "break":
              return <div key={`b${i}`} aria-hidden className="h-2 border-t border-dashed border-divider" />;
          }
        })}
        {hidden > 0 && !preview && (
          <button
            type="button"
            data-diff-more=""
            onClick={() => setLimit((n) => n + maxRows)}
            className={cn("block w-full border-t border-divider text-left text-muted-foreground hover:bg-accent hover:text-foreground", FOCUS_RING_INSET)}
          >
            <span className="sticky left-0 inline-block px-3 py-1 font-sans">
              {t("session.review.showMore", { count: hidden })}
            </span>
          </button>
        )}
      </div>
    </div>
  );
}

function LineRow({
  line,
  html,
  labels,
  showLineNumbers,
  preview,
}: {
  line: DiffLine;
  html: string | null;
  labels: { add: string; del: string };
  showLineNumbers: boolean;
  preview: boolean;
}) {
  const tint = line.kind === "add" ? "bg-ok/15" : line.kind === "del" ? "bg-destructive/15" : "";
  const bar = line.kind === "add" ? "border-ok" : line.kind === "del" ? "border-destructive" : "border-transparent";
  const base = preview ? "bg-popover" : "bg-background";
  return (
    <div className={cn("flex", tint)} data-diff-line={line.kind}>
      {showLineNumbers ? (
        /* An opaque base under the tint, so code scrolled beneath the pinned gutter does not show through. */
        <span className={cn("sticky left-0 z-10 shrink-0 select-none", base)}>
          <span
            className={cn(
              "grid h-full grid-cols-2 border-l-2 text-right tabular-nums",
              bar,
              line.kind === "add" ? "bg-ok/20 text-ok" : line.kind === "del" ? "bg-destructive/20 text-destructive" : "text-muted-foreground",
            )}
          >
            <span className="w-10 pr-2" data-diff-old-line>{line.oldNo ?? ""}</span>
            <span className="w-10 pr-2" data-diff-new-line>{line.newNo ?? ""}</span>
          </span>
        </span>
      ) : (
        <span aria-hidden className={cn("sticky left-0 z-10 shrink-0 border-l-2", base, bar)} />
      )}
      <span aria-hidden className="w-4 shrink-0 select-none text-center text-muted-foreground">
        {line.kind === "add" ? "+" : line.kind === "del" ? "-" : ""}
      </span>
      {/* The marker above is drawn, not read: a screen reader hears which side a line is on in words. */}
      {line.kind !== "context" && <span className="sr-only">{line.kind === "add" ? labels.add : labels.del}</span>}
      {html === null ? (
        <span className="whitespace-pre pr-4">{line.text}</span>
      ) : (
        // Validated tokenizer output: escaped source in `mtk*` spans. See `diff/highlight.ts`.
        <span className="whitespace-pre pr-4" dangerouslySetInnerHTML={{ __html: html }} />
      )}
    </div>
  );
}

/** Flatten edits into rows, and the text of every line in row order for the tokenizer. */
export function buildRows(edits: DiffBlockProps["edits"], context: number): { rows: Row[]; texts: string[] } {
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
