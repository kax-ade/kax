import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionEventMsg, SessionRoundSummaryMsg, SessionRoundsResultMsg } from "@cadre/protocol";
import { OPENING_CANONICAL_HEAD_START_MS, type Controller } from "../../store/controller.js";
import type { CachedTranscript } from "../../store/relaySnapshot.js";
import { SUMMARY_ANSWER_LIMIT, SUMMARY_PROMPT_LIMIT, summaryText, type RoundStub, type RoundSummary } from "./rounds.js";
import { useOptionalSessionState, useOptionalStoreApi } from "../../react/context.js";
import { mergeRoundReviewEvents } from "./roundReview.js";

export const ROUND_PREVIEW_WINDOW = 12;
const EMPTY_EVENTS: readonly SessionEventMsg[] = [];
const FORWARD_DETAIL_CURSOR = "forward:";
const RECENT_INDEX_CURSOR = "recent:";
type Detail = { events: readonly SessionEventMsg[] };

function sameRoundSummary(a: SessionRoundSummaryMsg | undefined, b: SessionRoundSummaryMsg | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface RoundHistoryState {
  /** Presentation only: never resolve a branch or fetch detail from a previous run's index. */
  cached?: boolean;
  initialLoading: boolean;
  events: readonly SessionEventMsg[];
  historyEvents: readonly SessionEventMsg[];
  liveEvents: readonly SessionEventMsg[];
  rounds: readonly RoundStub[];
  summaries: ReadonlyMap<string, SessionRoundSummaryMsg>;
  /** Every indexed round by its id, which is the rail's key for it - for the hover summary. */
  byId: ReadonlyMap<string, SessionRoundSummaryMsg>;
  loading: ReadonlySet<string>;
  errors: ReadonlyMap<string, string>;
  loaded: ReadonlySet<string>;
  hasLater: boolean;
  advance(): void;
  reveal(index: number): void;
  /**
   * Back to the newest rounds, **and stay there** as the index grows. Unlike `reveal`, which pins
   * the page to a position, this clears the pin, so a round added after it (the message just sent,
   * the reply to it) is still on the page.
   */
  followLatest(): void;
  extend(): void;
  expand(id: string): void;
  retry(id: string): void;
}

export const RoundHistoryContext = createContext<RoundHistoryState | undefined>(undefined);

export function roundMessageKey(sessionId: string, seq: number): string {
  return `${sessionId}:${seq}:0`;
}

export function roundHistoryViewKey(contextId: string, sessionId: string): string {
  return JSON.stringify([contextId, sessionId]);
}

/**
 * The hover summary of a round the daemon indexed, from the previews the index already carries -
 * the prompt and the final reply's text blocks - so hovering a dot far above the window reads
 * nothing more over the wire.
 */
export function indexedRoundSummary(round: SessionRoundSummaryMsg): RoundSummary {
  const text = (event: SessionRoundSummaryMsg["head"] | undefined) => {
    const value = (event?.event.data as { text?: unknown } | undefined)?.text;
    return typeof value === "string" ? value : "";
  };
  const replies = round.responses ?? (round.response === undefined ? [] : [round.response]);
  const answer = summaryText(replies.map(text).join("\n\n"), SUMMARY_ANSWER_LIMIT);
  return {
    prompt: summaryText(text(round.prompt), SUMMARY_PROMPT_LIMIT),
    answer: answer.length > 0 ? answer : undefined,
    startedAt: round.startedAt,
    // As `roundSummaryAt`: an end equal to the start says nothing, and "0s" would claim an instant round.
    endedAt: round.endedAt !== round.startedAt ? round.endedAt : undefined,
  };
}

function frame(sessionId: string, event: SessionRoundSummaryMsg["head"]): SessionEventMsg {
  return { type: "session.event", sessionId, ...event };
}

export function roundPreviewEvents(round: SessionRoundSummaryMsg, sessionId: string): SessionEventMsg[] {
  const events: SessionEventMsg[] = [];
  if (round.prompt !== undefined) events.push(frame(sessionId, round.prompt));
  else events.push(frame(sessionId, round.head));
  if (round.responses !== undefined) events.push(...round.responses.map((event) => frame(sessionId, event)));
  else if (round.response !== undefined) events.push(frame(sessionId, round.response));
  events.push(...(round.notices ?? []).map((event) => frame(sessionId, event)));
  return [...new Map(events.map((event) => [event.seq, event])).values()].sort((a, b) => a.seq - b.seq);
}

function detailEvents(round: SessionRoundSummaryMsg, sessionId: string, detail?: Detail): SessionEventMsg[] {
  const events = new Map(roundPreviewEvents(round, sessionId).map((event) => [event.seq, event]));
  for (const event of detail?.events ?? []) events.set(event.seq, event);
  return [...events.values()].sort((a, b) => a.seq - b.seq);
}

/** A live user event that opens a visible chat round. Steers are rendered inside their current round. */
function opensRound(event: SessionEventMsg): boolean {
  if (event.event.kind !== "user_message") return false;
  return (event.event.data as { steer?: unknown } | undefined)?.steer !== true;
}

function duplicatesPreview(event: SessionEventMsg, preview: SessionEventMsg): boolean {
  if (event.event.kind !== preview.event.kind) return false;
  const data = event.event.data as Record<string, unknown> | undefined;
  const other = preview.event.data as Record<string, unknown> | undefined;
  if (event.ts !== preview.ts && other?._historyUndated !== true) return false;
  if (typeof data?.text === "string" && typeof other?.text === "string") return data.text.startsWith(other.text);
  if (typeof data?.toolCallId === "string") return data.toolCallId === other?.toolCallId;
  if (typeof data?.phase === "string") return data.phase === other?.phase;
  const payload = (value: Record<string, unknown> | undefined) => value === undefined ? undefined : Object.fromEntries(Object.entries(value).filter(([key]) => key !== "_historyUndated"));
  return JSON.stringify(payload(data)) === JSON.stringify(payload(other));
}

function ambiguousReplaySeam(round: SessionRoundSummaryMsg, sessionId: string, live: readonly SessionEventMsg[]): boolean {
  const replies = round.responses ?? (round.response === undefined ? [] : [round.response]);
  return round.prompt !== undefined && !live.some((event) => duplicatesPreview(event, frame(sessionId, round.prompt!))) &&
    replies.some((event, index) => replies.slice(0, index).some((earlier) => duplicatesPreview(frame(sessionId, event), frame(sessionId, earlier))));
}

function replaySeam(round: SessionRoundSummaryMsg, sessionId: string, live: readonly SessionEventMsg[], watermark: number): number {
  if (ambiguousReplaySeam(round, sessionId, live)) return -1;
  // An initial replay can arrive after the request starts; require its prompt anchor.
  const anchoredInitialReplay = watermark < 0 && round.prompt !== undefined &&
    live.some((event) => duplicatesPreview(event, frame(sessionId, round.prompt!)));
  let position = -1;
  let lastSeq: number | undefined;
  for (const preview of [round.prompt ?? round.head, ...(round.responses ?? (round.response === undefined ? [] : [round.response])), round.tail]) {
    if (preview.seq === lastSeq) continue;
    const data = preview.event.data as { _historyUndated?: unknown; text?: unknown; toolCallId?: unknown } | undefined;
    const undated = data?._historyUndated === true;
    if (undated && position < 0 && typeof data?.text !== "string" && typeof data?.toolCallId !== "string") continue;
    if (undated && position < 0 && preview.event.kind !== "user_message" && live.some(opensRound)) continue;
    const nextPrompt = position < 0 ? -1 : live.findIndex((event, index) => index > position && opensRound(event));
    const match = live.findIndex((event, index) => index > position && (nextPrompt < 0 || index < nextPrompt) &&
      (!undated || anchoredInitialReplay || event.seq <= watermark) && duplicatesPreview(event, frame(sessionId, preview)));
    if (match >= 0) {
      position = match;
      lastSeq = preview.seq;
    } else if (preview === round.tail) return -1;
  }
  return position;
}

/** The rail uses the whole index; the renderer receives only a bounded group of round previews. */
export function isCanonicalOpeningReply(page: SessionRoundsResultMsg | undefined): boolean {
  return page !== undefined && page.error === undefined && Array.isArray(page.rounds) && page.rounds.length > 0
    && page.rounds.every((round) =>
      !round.id.startsWith("opening:") && typeof round.revision === "string" && round.revision.length > 0);
}

function hasPeekedRounds(page: SessionRoundsResultMsg | undefined): page is SessionRoundsResultMsg {
  return page !== undefined && page.error === undefined && Array.isArray(page.rounds) && page.rounds.length > 0;
}

export function useRoundHistory(
  sessionId: string,
  controller: Controller,
  live: readonly SessionEventMsg[],
  cached?: CachedTranscript,
  openAttempt = 0,
  onEmptyIndex?: () => void,
): RoundHistoryState | undefined {
  const store = useOptionalStoreApi();
  const contextId = useOptionalSessionState((state) => state.active.contextId, undefined);
  const scope = roundHistoryViewKey(contextId ?? "", sessionId);
  const readRounds = controller.readSessionRounds;
  const readOpening = controller.readOpeningRounds;
  const vendor = useOptionalSessionState((state) => state.sessions.get(sessionId)?.vendor, undefined);
  const cachedIndex = cached?.rounds !== undefined;
  const [index, setIndex] = useState<{ scope: string; rounds: readonly SessionRoundSummaryMsg[]; watermark: number } | undefined>(() => {
    const peeked = controller.peekSessionRounds?.(sessionId, RECENT_INDEX_CURSOR);
    if (hasPeekedRounds(peeked)) {
      return { scope, rounds: peeked.rounds, watermark: -1 };
    }
    const peekedOpening = controller.peekSessionRounds?.(sessionId, "recent:opening");
    if (hasPeekedRounds(peekedOpening) && isCanonicalOpeningReply(peekedOpening)) {
      return { scope, rounds: peekedOpening.rounds, watermark: -1 };
    }
    return undefined;
  });
  const [openingIndex, setOpeningIndex] = useState<typeof index>(() => {
    if (cachedIndex) return undefined;
    const peeked = controller.peekSessionRounds?.(sessionId, "recent:opening");
    if (hasPeekedRounds(peeked) && !isCanonicalOpeningReply(peeked)) {
      return { scope, rounds: peeked.rounds, watermark: -1 };
    }
    return undefined;
  });
  const [fallback, setFallback] = useState<string>();
  const [start, setStart] = useState<string>();
  const [details, setDetails] = useState<ReadonlyMap<string, Detail>>(new Map());
  const [loading, setLoading] = useState<ReadonlySet<string>>(new Set());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const generation = useRef(0);
  const held = useRef(details);
  held.current = details;
  const pending = useRef(new Set<string>());
  const liveRef = useRef(live);
  liveRef.current = live;
  const versions = useRef(new Map<string, SessionRoundSummaryMsg>());
  const visible = useRef(new Set<string>());
  const revision = live.filter((event) => event.event.kind === "user_message" || event.event.kind === "assistant_text" || event.event.kind === "state_update" || (event.event.kind === "status" &&
    ["result", "task_complete", "turn_complete", "turn/completed", "turn_aborted"].includes(String((event.event.data as { phase?: unknown } | undefined)?.phase)))).at(-1)?.seq;
  const revisionRef = useRef(revision);
  revisionRef.current = revision;
  /** Tracks whether the latest render's reconciled `liveEvents` actually contain a revision event beyond the canonical index. */
  const liveRevisionStateRef = useRef<{ followingLatest: boolean; hasLiveRevision: boolean }>({
    followingLatest: false,
    hasLiveRevision: false,
  });

  const cachedIndexRef = useRef(cachedIndex);
  cachedIndexRef.current = cachedIndex;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const resetKeyRef = useRef({ scope, controller, openAttempt });
  useEffect(() => {
    const prev = resetKeyRef.current;
    if (prev.scope === scope && prev.controller === controller && prev.openAttempt === openAttempt) {
      return () => { generation.current += 1; };
    }
    resetKeyRef.current = { scope, controller, openAttempt };
    generation.current += 1;
    const targetSessionId = sessionIdRef.current;
    const peekedCanonical = controller.peekSessionRounds?.(targetSessionId, RECENT_INDEX_CURSOR);
    const peekedOpening = controller.peekSessionRounds?.(targetSessionId, "recent:opening");
    const canonicalSeed = hasPeekedRounds(peekedCanonical)
      ? peekedCanonical
      : hasPeekedRounds(peekedOpening) && isCanonicalOpeningReply(peekedOpening)
        ? peekedOpening
        : undefined;
    setIndex(canonicalSeed !== undefined
      ? { scope, rounds: canonicalSeed.rounds, watermark: -1 }
      : undefined);
    setOpeningIndex(!cachedIndexRef.current && canonicalSeed === undefined && hasPeekedRounds(peekedOpening)
      ? { scope, rounds: peekedOpening.rounds, watermark: -1 }
      : undefined);
    setFallback(undefined);
    setStart(undefined);
    setDetails((cache) => (cache.size === 0 ? cache : new Map()));
    setLoading((cache) => (cache.size === 0 ? cache : new Set()));
    setErrors((cache) => (cache.size === 0 ? cache : new Map()));
    pending.current.clear();
    versions.current.clear();
    return () => { generation.current += 1; };
  }, [scope, controller, openAttempt]);

  useEffect(() => {
    if (readRounds === undefined) return;
    const read = readRounds.bind(controller);
    let cancelled = false;
    let busy = false;
    let disabled = false;
    let needsRefresh = false;
    let loadedRevision = revisionRef.current;
    let deferred: { revision: typeof loadedRevision; publish: () => void } | undefined;
    let displayed = false;
    let backfilling = false;
    let openingProbeSent = false;
    /**
     * When a failed index read may be tried again, and the interval between tries after each
     * failure in a row.
     *
     * A failure is retried (see the `catch` below), but not every half second: a daemon that is down
     * for a minute would otherwise be asked a hundred and twenty times for a page of history nobody
     * is waiting on. The first retry is quick — the ordinary case is a restart that is back in a
     * second or two — and the wait doubles from there, capped so a pane left open through a long
     * outage still notices when the daemon returns.
     */
    let retryAt = 0;
    let retryDelay = 1_000;
    async function load(seededFirst?: SessionRoundsResultMsg, canRestart = true) {
      if (cancelled || busy || disabled || pending.current.size > 0) return;
      if (Date.now() < retryAt) return;
      if (deferred !== undefined) {
        const completed = deferred;
        deferred = undefined;
        if (completed.revision === revisionRef.current) {
          completed.publish();
          return;
        }
      }
      busy = true;
      needsRefresh = false;
      const requestedRevision = revisionRef.current;
      loadedRevision = requestedRevision;
      let restart = false;
      // A prefetched opening reply started before this panel mounted, so stamp `-1` rather than
      // mount-time `live.at(-1)?.seq` so `replaySeam` always inspects live events that arrived in between.
      const watermark = seededFirst !== undefined ? -1 : (liveRef.current.at(-1)?.seq ?? -1);
      try {
        let cursor: string | undefined = RECENT_INDEX_CURSOR;
        let count = 0;
        let shownThisRead = false;
        const pages: SessionRoundSummaryMsg[][] = [];
        const visited = new Set<string>();
        const publish = (rounds: SessionRoundSummaryMsg[]) => {
          const previous = versions.current;
          const nextVersions = new Map<string, SessionRoundSummaryMsg>();
          for (let i = 0; i < rounds.length; i += 1) {
            const round = rounds[i]!;
            nextVersions.set(round.id, round);
          }
          versions.current = nextVersions;
          setIndex({ scope, rounds, watermark });
          setDetails((cache) => {
            if (cache.size === 0) return cache;
            const next = new Map(cache);
            for (const id of next.keys()) {
              if (!sameRoundSummary(previous.get(id), nextVersions.get(id))) next.delete(id);
            }
            return next.size === cache.size ? cache : next;
          });
          displayed = true;
        };
        // The real controller rejects error replies; older adapters can return them directly.
        async function readPage(cursor: string | undefined, fastOpen = false) {
          const page = await (fastOpen ? read(sessionId, undefined, cursor, true) : read(sessionId, undefined, cursor));
          if (page.error !== undefined) throw new Error(page.error);
          return page;
        }
        let first: SessionRoundsResultMsg;
        if (seededFirst !== undefined) {
          openingProbeSent = true;
          first = seededFirst;
        } else {
          try {
            // Retry a lost first page quickly once; a genuinely slow daemon still gets the regular deadline.
            const probe = !openingProbeSent;
            openingProbeSent = true;
            first = await readPage(cursor, probe);
          } catch (error) {
            if (cancelled || !/\binvalid round index cursor\b/i.test(String(error))) throw error;
            cursor = undefined;
            first = await readPage(cursor);
          }
        }
        const backwards = first.cursor?.startsWith(RECENT_INDEX_CURSOR) === true;
        let page = first;
        for (;;) {
          if (cancelled) return;
          pages.push(page.rounds);
          count += page.rounds.length;
          if (count > 100_000) throw new Error("round index exceeds the client limit");
          if (page.hasMore && (page.cursor === undefined || page.cursor === cursor || visited.has(page.cursor))) {
            throw new Error("round index did not advance");
          }
          if (backwards && pages.length === 1 && (!displayed || backfilling) && pending.current.size === 0
            && page.hasMore && page.rounds.length > 0) {
            publish(page.rounds);
            shownThisRead = true;
            backfilling = true;
          }
          if (!page.hasMore || page.cursor === undefined) break;
          cursor = page.cursor;
          visited.add(cursor);
          page = await readPage(cursor);
        }
        const rounds = (backwards ? pages.reverse() : pages).flat();
        retryAt = 0;
        retryDelay = 1_000;
        const publishCompleted = () => {
          backfilling = false;
          if (rounds.length > 0) {
            publish(rounds);
          } else {
            displayed = false;
            versions.current.clear();
            setIndex(undefined);
            setOpeningIndex(undefined);
            setFallback(scope);
            onEmptyIndex?.();
          }
        };
        // Older pages can extend the opening page while details for that same page load.
        // A replacement index waits so it can keep detail reads tied to their original rounds.
        if (pending.current.size > 0 && !shownThisRead) {
          deferred = { revision: requestedRevision, publish: publishCompleted };
          return;
        }
        publishCompleted();
      } catch (error) {
        if (!cancelled) {
          const sentence = String(error);
          const indexChanged = /\bround index changed; reload the index\b/i.test(sentence);
          if (indexChanged && canRestart) {
            needsRefresh = true;
            restart = true;
            return;
          }
          // Backfill failure does not turn a successfully opened conversation into a spinner.
          // A refresh refusal still retires the old index, as before.
          if (!indexChanged && !(backfilling && /timeout|timed out|connection|disconnect/i.test(sentence))) {
            displayed = false;
            backfilling = false;
            versions.current.clear();
            setIndex(undefined);
            setFallback(scope);
          }
          // A failure the connection caused is retried, not remembered. The pane was open when the
          // socket went - a daemon restart is the ordinary case - and latching `disabled` here left
          // the round index off for the life of the pane, so the reader kept the plain window and a
          // rebuilt daemon was never asked again. The interval above retries it: `loadedRevision` is
          // already this revision, so the retry comes from `needsRefresh`, which a failure sets.
          disabled = /unsupported|unknown command/i.test(sentence);
          needsRefresh = !disabled;
          retryAt = Date.now() + retryDelay;
          retryDelay = Math.min(retryDelay * 2, 30_000);
        }
      } finally {
        busy = false;
        if (restart) void load(undefined, false);
      }
    }
    // Give the bounded reply a head start without making compatibility or a lost packet
    // block the canonical read. The provisional view never supplies detail or branch IDs.
    let previewHeadStart: ReturnType<typeof setTimeout> | undefined;
    const alreadyHasCanonical = hasPeekedRounds(controller.peekSessionRounds?.(sessionId, RECENT_INDEX_CURSOR));
    if (!alreadyHasCanonical && (vendor === "codex" || vendor === "claude" || vendor === "gemini") && readOpening !== undefined && !cachedIndex) {
      let seededCanonical = false;
      previewHeadStart = setTimeout(() => {
        previewHeadStart = undefined;
        void load();
      }, OPENING_CANONICAL_HEAD_START_MS);
      void readOpening.call(controller, sessionId).then((page) => {
        if (cancelled) return;
        if (isCanonicalOpeningReply(page)) {
          seededCanonical = true;
          if (previewHeadStart !== undefined) {
            clearTimeout(previewHeadStart);
            previewHeadStart = undefined;
          }
          if (!displayed) {
            if (!busy) {
              void load(page);
            } else {
              // The 100ms head-start timer already launched `load()` on a high-RTT link; paint
              // the canonical opening page immediately instead of waiting for that second RTT.
              setIndex({ scope, rounds: page.rounds, watermark: -1 });
            }
          }
          return;
        }
        if (!displayed && hasPeekedRounds(page)) {
          setOpeningIndex({ scope, rounds: page.rounds, watermark: -1 });
        }
      }).catch(() => {
        // Older engines do not implement the preview cursor. The full index still opens.
      }).finally(() => {
        if (!cancelled && !seededCanonical && previewHeadStart !== undefined) {
          clearTimeout(previewHeadStart);
          previewHeadStart = undefined;
          void load();
        }
      });
    } else {
      void load();
    }
    const timer = setInterval(() => {
      if (busy) return;
      if (needsRefresh || deferred !== undefined) {
        void load();
        return;
      }
      if (loadedRevision !== revisionRef.current) {
        // On a cold open, `session.attach` initial replay often lands right after the canonical
        // index finishes (`loadedRevision === undefined`), moving `revisionRef.current` even when
        // every replayed event is deduplicated against the index (`hasLiveRevision === false`).
        // Absorbing only that initial replay avoids re-fetching the entire round index 500ms after
        // every cold open without ever suppressing a subsequent live turn.
        if (displayed && !backfilling && loadedRevision === undefined
          && liveRevisionStateRef.current.followingLatest && !liveRevisionStateRef.current.hasLiveRevision) {
          loadedRevision = revisionRef.current;
          return;
        }
        void load();
      }
    }, 500);
    return () => { cancelled = true; clearInterval(timer); clearTimeout(previewHeadStart); };
  }, [sessionId, scope, controller, readRounds, readOpening, vendor, cachedIndex, openAttempt, onEmptyIndex]);

  /** Fetch every page before replacing the preview, so the reader never sees an incomplete round. */
  const readDetails = useCallback((id: string) => {
    if (readRounds === undefined) return;
    const cached = held.current.get(id);
    if (pending.current.has(id) || cached !== undefined) return;
    const token = generation.current;
    const version = versions.current.get(id);
    const stillCurrent = () => generation.current === token &&
      sameRoundSummary(versions.current.get(id), version) && visible.current.has(id);
    pending.current.add(id);
    setLoading((cache) => new Set(cache).add(id));
    setErrors((cache) => { const next = new Map(cache); next.delete(id); return next; });
    void (async () => {
      const pages: SessionEventMsg[][] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined = FORWARD_DETAIL_CURSOR;
      let forward = true;
      for (;;) {
        const page: SessionRoundsResultMsg = await readRounds.call(controller, sessionId, id, cursor);
        if (!stillCurrent()) return undefined;
        // Older engines reject the forward entry cursor. Their pages can still be loaded
        // automatically and published in chronological order once the read is complete.
        if (cursor === FORWARD_DETAIL_CURSOR && page.error === "invalid round detail cursor") {
          cursor = undefined;
          forward = false;
          continue;
        }
        if (page.error !== undefined) throw new Error(page.error);
        pages.push(page.events.map((event) => frame(sessionId, event)));
        if (!page.hasMore) break;
        if (page.cursor === undefined || page.cursor === cursor || seenCursors.has(page.cursor)) {
          throw new Error("round details did not advance");
        }
        seenCursors.add(page.cursor);
        cursor = page.cursor;
      }
      return (forward ? pages : pages.reverse()).flat();
    })().then((events) => {
      if (events === undefined || !stillCurrent()) return;
      setDetails((cache) => {
        if (!stillCurrent()) return cache;
        return new Map(cache).set(id, { events });
      });
    }).catch((error: unknown) => {
      if (generation.current === token && sameRoundSummary(versions.current.get(id), version) && visible.current.has(id)) setErrors((cache) => new Map(cache).set(id, String(error)));
    }).finally(() => {
      if (generation.current !== token) return;
      pending.current.delete(id);
      setLoading((cache) => { const next = new Set(cache); next.delete(id); return next; });
    });
  }, [sessionId, controller, readRounds]);
  const expand = useCallback((id: string) => readDetails(id), [readDetails]);
  const retry = useCallback((id: string) => readDetails(id), [readDetails]);

  const fresh = index?.scope === scope ? index : undefined;
  const initialReplay = useRef({ scope, controller, watermark: live.at(-1)?.seq ?? -1 });
  if (initialReplay.current.scope !== scope || initialReplay.current.controller !== controller) {
    initialReplay.current = { scope, controller, watermark: live.at(-1)?.seq ?? -1 };
  }
  const initialWatermark = initialReplay.current.watermark;
  const current = useMemo(() => fresh ?? (cached?.rounds === undefined ? (openingIndex?.scope === scope ? openingIndex : undefined) : {
    scope, rounds: cached.rounds, watermark: initialWatermark,
  }), [fresh, cached, openingIndex, scope, initialWatermark]);
  const showingCache = fresh === undefined && current !== undefined;
  const showingOpening = showingCache && current === openingIndex;
  const pinned = start === undefined ? -1 : current?.rounds.findIndex(({ id }) => id === start) ?? -1;
  const begin = pinned < 0 ? Math.max(0, (current?.rounds.length ?? 0) - ROUND_PREVIEW_WINDOW) : pinned;
  const visibleIds = current?.rounds.slice(begin, begin + ROUND_PREVIEW_WINDOW).map((round) => round.id).join("\n");
  visible.current = new Set(visibleIds?.split("\n") ?? []);
  useEffect(() => {
    const visible = new Set(visibleIds?.split("\n") ?? []);
    setDetails((cache) => {
      if ([...cache.keys()].every((id) => visible.has(id))) return cache;
      return new Map([...cache].filter(([id]) => visible.has(id)));
    });
  }, [visibleIds]);

  const baseHistory = useMemo(() => {
    const allRounds = current?.rounds ?? [];
    const visible = allRounds.slice(begin, begin + ROUND_PREVIEW_WINDOW);
    const summaries = new Map<string, SessionRoundSummaryMsg>();
    const byId = new Map<string, SessionRoundSummaryMsg>();
    const rounds: RoundStub[] = new Array<RoundStub>(allRounds.length);
    for (let position = 0; position < allRounds.length; position += 1) {
      const round = allRounds[position]!;
      byId.set(round.id, round);
      summaries.set(roundMessageKey(sessionId, round.head.seq), round);
      if (round.prompt !== undefined) summaries.set(roundMessageKey(sessionId, round.prompt.seq), round);
      if (round.response !== undefined) summaries.set(roundMessageKey(sessionId, round.response.seq), round);
      if (round.responses !== undefined) {
        for (const ev of round.responses) summaries.set(roundMessageKey(sessionId, ev.seq), round);
      }
      if (round.notices !== undefined) {
        for (const ev of round.notices) summaries.set(roundMessageKey(sessionId, ev.seq), round);
      }
      rounds[position] = {
        key: round.id,
        index: position,
        prompt: String((round.prompt?.event.data as { text?: unknown } | undefined)?.text ?? ""),
        outcome: round.outcome,
      };
    }
    const historyEvents = visible.flatMap((round) => detailEvents(round, sessionId, details.get(round.id)));
    const replayPreviews = [...historyEvents, ...visible.flatMap((round) => roundPreviewEvents(round, sessionId))];
    const loaded = new Set(details.keys());
    return { visible, summaries, byId, rounds, historyEvents, replayPreviews, loaded };
  }, [current, begin, sessionId, details]);

  const view = useMemo(() => {
    if (readRounds === undefined || (current === undefined && fallback === scope)) return undefined;
    const { visible, summaries, byId, rounds: baseRounds, historyEvents, replayPreviews, loaded } = baseHistory;
    let rounds = baseRounds;
    let events: SessionEventMsg[] = historyEvents;
    let liveEvents: readonly SessionEventMsg[] = EMPTY_EVENTS;
    // Reconcile the attach ring against the canonical index, not the presentation-only suffix.
    if (!showingOpening && showingCache && current !== undefined) {
      // The initial replay belongs to the old run. Keep genuine updates received after this copy.
      const boundary = current.rounds.at(-1)?.endedAt;
      liveEvents = live.filter((event) => event.seq > current.watermark &&
        (boundary === undefined || event.ts >= boundary) &&
        !(event.event.kind === "status" && (event.event.data as { phase?: string } | undefined)?.phase === "informational") &&
        !replayPreviews.some((preview) => duplicatesPreview(event, preview)));
      if (liveEvents.length > 0) events = [...historyEvents, ...liveEvents];
    } else if (!showingOpening && current !== undefined && visible.at(-1)?.id === current.rounds.at(-1)?.id) {
      const boundary = current.rounds.at(-1)!.endedAt;
      const latest = current.rounds.at(-1)!;
      const seam = replaySeam(latest, sessionId, live, current.watermark);
      const ambiguous = ambiguousReplaySeam(latest, sessionId, live);
      const promptPosition = latest.prompt === undefined ? -1 : live.findIndex((event) => duplicatesPreview(event, frame(sessionId, latest.prompt!)));
      const followingPrompt = live.findIndex((event, position) => position > promptPosition && opensRound(event));
      liveEvents = seam >= 0 ? live.slice(seam + 1) : live.filter((event, position) =>
        (followingPrompt >= 0 && position >= followingPrompt) || ((event.ts >= boundary || event.seq > current.watermark) &&
        ((ambiguous && event.event.kind === "assistant_text") || event.seq > current.watermark || !replayPreviews.some((preview) => duplicatesPreview(event, preview)))));
      if (liveEvents.length > 0) {
        events = [...historyEvents, ...liveEvents];
        let appendedRounds: RoundStub[] | undefined;
        for (const event of liveEvents) {
          if (opensRound(event)) {
            appendedRounds ??= baseRounds.slice();
            appendedRounds.push({ key: roundMessageKey(sessionId, event.seq), index: appendedRounds.length,
              prompt: String((event.event.data as { text?: unknown } | undefined)?.text ?? ""), outcome: undefined });
          }
        }
        if (appendedRounds !== undefined) rounds = appendedRounds;
      }
    }
    return { cached: showingCache, initialLoading: current === undefined, events, historyEvents, liveEvents, rounds, summaries, byId, loading, errors,
      loaded,
      expand: showingCache ? () => {} : expand, retry: showingCache ? () => {} : retry,
      hasLater: begin + ROUND_PREVIEW_WINDOW < rounds.length,
      advance: () => { if (!showingCache) setStart(rounds[Math.min(Math.max(0, rounds.length - ROUND_PREVIEW_WINDOW), begin + ROUND_PREVIEW_WINDOW / 2)]?.key); },
      reveal: (position: number) => { if (!showingCache) setStart(rounds[Math.max(0, Math.min(position, rounds.length - ROUND_PREVIEW_WINDOW))]?.key); },
      followLatest: () => setStart(undefined),
      extend: () => { if (!showingCache) setStart(rounds[Math.max(0, begin - ROUND_PREVIEW_WINDOW / 2)]?.key); },
    };
  }, [baseHistory, current, showingCache, showingOpening, fallback, scope, readRounds, sessionId, begin, live, loading, errors, expand, retry]);
  const latestRoundComplete = fresh?.rounds.at(-1)?.complete === true;
  liveRevisionStateRef.current = {
    followingLatest: fresh !== undefined && !showingCache && (view?.hasLater === false),
    hasLiveRevision: (view?.liveEvents ?? EMPTY_EVENTS).some((event) => {
      if (event.event.kind === "user_message" || event.event.kind === "assistant_text") return true;
      if (event.event.kind === "state_update") {
        // Ignore a bare daemon-synthetic `{ state: "idle" }` without a `stopReason` emitted when
        // a mirror tailer materialises on cold attach ONLY when the latest indexed round is already
        // complete; if the latest round is still in-progress (`complete === false`), a bare idle
        // transition is a genuine turn completion and must trigger a round-index refresh.
        const data = event.event.data as { state?: unknown; stopReason?: unknown } | undefined;
        return !latestRoundComplete || data?.state !== "idle" || typeof data?.stopReason === "string";
      }
      return event.event.kind === "status"
        && ["result", "task_complete", "turn_complete", "turn/completed", "turn_aborted"].includes(String((event.event.data as { phase?: unknown } | undefined)?.phase));
    }),
  };
  useEffect(() => {
    if (fresh === undefined || contextId === undefined) return;
    // A reply received during the request is not represented by this index yet.
    if (liveRef.current.some((event) => event.seq > fresh.watermark &&
      ["user_message", "assistant_text", "state_update"].includes(event.event.kind))) return;
    const rounds = fresh.rounds.slice(-ROUND_PREVIEW_WINDOW);
    controller.cacheTranscriptView?.(sessionId, contextId, {
      takenAt: Date.now(), events: rounds.flatMap((round) => roundPreviewEvents(round, sessionId)), rounds,
    });
  }, [controller, sessionId, contextId, fresh]);
  const viewEvents = view?.events;
  const reviewEvents = view?.historyEvents;
  const initialLoading = view?.initialLoading;
  useEffect(() => {
    if (store === undefined || contextId === undefined || initialLoading === true || showingCache) return;
    const key = roundHistoryViewKey(contextId, sessionId);
    const views = new Map(store.getState().roundHistoryViews);
    if (viewEvents === undefined) {
      if (views.delete(key)) store.setState({ roundHistoryViews: views });
      return;
    }
    const merged = mergeRoundReviewEvents(views.get(key) ?? EMPTY_EVENTS, reviewEvents ?? EMPTY_EVENTS, current?.rounds ?? [], sessionId);
    if (views.get(key) === merged) return;
    views.delete(key);
    views.set(key, merged);
    if (views.size > 8) views.delete(views.keys().next().value!);
    store.setState({ roundHistoryViews: views });
  }, [store, contextId, sessionId, viewEvents, reviewEvents, current?.rounds, initialLoading, showingCache]);
  return view;
}
