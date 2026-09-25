/**
 * The result list: one card per session, one row per match inside it.
 *
 * # Grouping, and why by session rather than flat
 *
 * A flat list of matches loses the thing that makes a result legible - *which conversation this
 * was*. Ten hits from one long session read as ten separate findings when they are one, and the
 * machine and folder would have to be repeated on every row to say otherwise. `groupBySession`
 * keys by machine *and* session for the reason stated there.
 *
 * # Highlighting
 *
 * The daemon sends `ranges` as UTF-16 offsets into the excerpt it also sent, so the client never
 * re-finds the term itself. That matters for correctness, not just effort: the match was made
 * case-insensitively against normalized text, and a client-side `indexOf` would highlight a
 * different span - or none - whenever the two disagreed. {@link Highlight} therefore *trusts the
 * offsets and clamps them*, which is the only honest reading of data from another process.
 *
 * # Keyboard
 *
 * Arrow keys move focus between rows rather than tracking a "selected index" in state. Focus is
 * already the browser's own single-selection model, `Enter` on a focused button is already an
 * activation, and a parallel index would be a second cursor to keep in step with the first.
 */

import { useMemo, useRef } from "react";
import type { SessionSearchHitMsg, SearchRangeMsg } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { groupBySession, type HitGroup } from "../../search/results.js";
import { relativeTime } from "../session-list.js";
import { FOCUS_RING_ROW } from "../ui/focus.js";

export interface SearchResultsProps {
  hits: readonly SessionSearchHitMsg[];
  /** A machine's display name, when the roster has one. Falls back to the id. */
  machineName(machineId: string): string;
  /** Open the conversation a hit came from. See `search.results.opensSession` on what this does. */
  onOpen(hit: SessionSearchHitMsg): void;
}

/**
 * The excerpt with its matched spans marked.
 *
 * Ranges are clamped and skipped rather than trusted blindly: they arrive from another process,
 * and an off-by-one from a future daemon should cost a highlight, never a thrown render that takes
 * the whole panel down with it. Overlaps are resolved by taking the later start, so the output is
 * always a partition of the string.
 *
 * Clamping is the right reading of a range that *straddles* the excerpt - the part inside the
 * string is exactly the part that was matched, so `{start: -2, len: 5}` marks the first three
 * characters and nothing is invented. A range that is not a pair of finite numbers is another
 * matter, and is dropped outright; see the filter below for what one would otherwise do.
 */
export function Highlight({ text, ranges }: { text: string; ranges: readonly SearchRangeMsg[] }) {
  const parts = useMemo(() => {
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
  }, [text, ranges]);

  return (
    <>
      {parts.map((part, index) =>
        part.hit ? (
          <mark key={index} className="rounded bg-primary/25 px-0.5 text-foreground">
            {part.text}
          </mark>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}

function authorLabel(author: string, t: ReturnType<typeof useT>): string {
  switch (author) {
    case "user":
      return t("search.results.authorUser");
    case "agent":
      return t("search.results.authorAgent");
    case "tool":
      return t("search.results.authorTool");
    default:
      return t("search.results.authorSystem");
  }
}

/**
 * The words that name one hit: up to 80 characters around its first match, cut on code points so an
 * emoji is never split in half. The daemon may shift an excerpt back from the end of a message, so
 * the match is not always at the start of it - and the match is the part that tells two hits apart.
 */
export function hitSnippet(hit: { excerpt: string; ranges: readonly { start: number; len: number }[] }): string {
  const text = hit.excerpt.replace(/\s+/g, " ").trim();
  const first = hit.ranges[0];
  const around = first !== undefined && Number.isFinite(first.start) ? Math.max(0, first.start - 20) : 0;
  const chars = Array.from(text.slice(around));
  return (around > 0 ? "…" : "") + chars.slice(0, 80).join("") + (chars.length > 80 ? "…" : "");
}

export function SearchResults({ hits, machineName, onOpen }: SearchResultsProps) {
  const t = useT();
  const groups = useMemo(() => groupBySession(hits), [hits]);
  const rows = useRef<(HTMLButtonElement | null)[]>([]);

  /** Flat row order, so arrow keys walk the list as it reads rather than per card. */
  const flat = useMemo(() => groups.flatMap((group) => group.hits), [groups]);

  function move(from: number, step: number): void {
    const next = from + step;
    if (next < 0 || next >= flat.length) return;
    rows.current[next]?.focus();
  }

  let index = -1;
  return (
    <ul aria-label={t("search.results.listAria")} className="flex flex-col gap-3">
      {groups.map((group: HitGroup) => (
        <li key={group.key} data-cadre-search-group className="rounded-md border border-border">
          <div className="flex items-baseline justify-between gap-2 border-b border-border px-2 py-1">
            <span className="min-w-0 flex-1 truncate text-xs font-medium">
              {group.sessionName || t("search.results.unnamedSession")}
            </span>
            <span className="min-w-0 max-w-[50%] shrink-0 truncate text-2xs text-muted-foreground">
              {machineName(group.machineId)} · {group.vendor}
            </span>
          </div>
          {group.cwd ? (
            <div className="px-2 pt-1 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{group.cwd}</div>
          ) : null}
          <ul className="flex flex-col">
            {group.hits.map((hit) => {
              index += 1;
              const at = index;
              return (
                <li key={`${hit.ts}-${hit.seq ?? at}-${at}`}>
                  <button
                    type="button"
                    ref={(node) => {
                      rows.current[at] = node;
                    }}
                    data-cadre-search-hit
                    // The session *and* this hit's own words: every hit in a session used to share one
                    // name, so arrowing through them announced the same thing over and over.
                    aria-label={t("search.results.openHitAria", {
                      session: group.sessionName || group.sessionId,
                      n: group.hits.indexOf(hit) + 1,
                      excerpt: hitSnippet(hit),
                    })}
                    title={t("search.results.opensSession")}
                    onClick={() => onOpen(hit)}
                    onKeyDown={(event) => {
                      if (event.key === "ArrowDown") {
                        event.preventDefault();
                        move(at, 1);
                      } else if (event.key === "ArrowUp") {
                        event.preventDefault();
                        move(at, -1);
                      }
                    }}
                    className={`flex w-full flex-col gap-1 px-2 py-1.5 text-left hover:bg-accent focus-visible:bg-accent ${FOCUS_RING_ROW}`}
                  >
                    <span className="flex items-baseline gap-2 text-2xs text-muted-foreground">
                      <span className="rounded bg-secondary px-1 text-secondary-foreground">
                        {authorLabel(hit.author, t)}
                      </span>
                      {/*
                        The app's own formatter, and inside a `<time>` so the exact instant stays
                        in the DOM: a hit row is a place people compare two conversations by when
                        they happened, and "2026-06-15T09:04:12.000Z" is the one rendering of that
                        which nobody reads at a glance. The attribute keeps the precision a
                        relative label throws away.
                      */}
                      <time dateTime={hit.ts}>{relativeTime(hit.ts)}</time>
                      {hit.has.length > 0 ? <span>{hit.has.join(" · ")}</span> : null}
                    </span>
                    <span className="line-clamp-3 whitespace-pre-wrap break-words text-xs">
                      <Highlight text={hit.excerpt} ranges={hit.ranges} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </li>
      ))}
    </ul>
  );
}
