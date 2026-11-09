import { useEffect, useRef, useState } from "react";
import type { Controller } from "../../store/controller.js";
import type { CachedTranscript } from "../../store/relaySnapshot.js";

/**
 * **The copy of this conversation the window kept last time, while the daemon's own is on its way.**
 *
 * A first open after a restart used to wait on the daemon for everything: measured on a production
 * build against twelve conversations, the pane was readable 549 ms (median) after the press, while
 * a re-open of the same twelve with their events already held took 153 ms. The difference is the
 * wait for the first replay and history page, and this is what fills it.
 *
 * Asked **once per session, at mount, and only when the pane holds nothing** - a pane that already
 * has events has the real thing, and a stale copy has nothing to add to it. The answer is a stand-in
 * for the history slice, never merged into the store: the daemon numbers its replay ring from 0 on
 * every start, so a cached `seq` names nothing live, and the only key the two share is the vendor's
 * own clock - which is exactly the key `joinHistory` cuts on.
 */
export function useCachedTranscript(
  contextId: string,
  sessionId: string,
  controller: Pick<Controller, "readCachedTranscript" | "readCachedTranscriptView">,
  empty: boolean,
): CachedTranscript | undefined {
  // Keyed by the context too: the same session can be reached through the local daemon and through
  // a relay, and a copy read under one must not be drawn - or land late - under the other.
  const key = `${contextId}\u0000${sessionId}`;
  const [held, setHeld] = useState<{ key: string; view: CachedTranscript }>();
  const read = controller.readCachedTranscript;
  const readView = controller.readCachedTranscriptView;
  // Read through a ref so a pane filling up does not re-run the effect: the question is asked at
  // mount, and an answer that lands after the live events is simply cut away by `joinHistory`.
  const emptyRef = useRef(empty);
  emptyRef.current = empty;
  useEffect(() => {
    if ((read === undefined && readView === undefined) || !emptyRef.current) return;
    let current = true;
    const request = readView !== undefined ? readView(sessionId, contextId) : read!(sessionId, contextId).then(
      (events) => events === undefined ? undefined : { takenAt: 0, events: [...events] },
    );
    void request.then(
      (view) => {
        if (current && view !== undefined) setHeld({ key, view });
      },
      () => {
        // A head start that failed is no head start; the daemon's answer is still coming.
      },
    );
    return () => {
      current = false;
    };
  }, [read, readView, sessionId, contextId, key]);
  return held?.key === key ? held.view : undefined;
}
