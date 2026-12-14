import type { SearchRangeMsg } from "@kax/protocol";

export function highlightParts(text: string, ranges: readonly SearchRangeMsg[]) {
  /*
   * Non-finite offsets are dropped before anything is measured against them, because clamping
   * cannot rescue one: `Math.max(at, Math.min(NaN, len))` is NaN, `NaN <= NaN` is false so the
   * range is not skipped either, and `at` becomes NaN for good - after which `at < text.length`
   * is false and the *rest of the excerpt is never rendered at all*. One malformed range would
   * blank the text it was supposed to highlight.
   */
  const usable = ranges.filter(
    (range) => Number.isFinite(range.start) && Number.isFinite(range.len),
  );
  const sorted = [...usable].sort((a, b) => a.start - b.start);
  const out: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (const range of sorted) {
    const start = Math.max(at, Math.min(range.start, text.length));
    const end = Math.max(start, Math.min(range.start + range.len, text.length));
    if (end <= start) continue;
    if (start > at) out.push({ text: text.slice(at, start), hit: false });
    out.push({ text: text.slice(start, end), hit: true });
    at = end;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out;
}

/**
 * The words that name one hit: up to 80 characters around its first match, cut on code points so an
 * emoji is never split in half. The daemon may shift an excerpt back from the end of a message, so
 * the match is not always at the start of it - and the match is the part that tells two hits apart.
 */
export function hitSnippet(hit: { excerpt: string; ranges: readonly { start: number; len: number }[] }): string {
  const text = hit.excerpt.replace(/\s+/g, " ").trim();
  const first = hit.ranges[0];
  const offset = first && Number.isFinite(first.start) ? Math.max(0, first.start) : 0;
  const prefix = hit.excerpt.slice(0, offset).replace(/\s+/g, " ").trimStart();
  const around = Math.max(0, Array.from(prefix).length - 20);
  const chars = Array.from(text);
  return (around > 0 ? "…" : "") + chars.slice(around, around + 80).join("") + (chars.length > around + 80 ? "…" : "");
}
