import { useEffect, useState } from "react";

/**
 * How often a list re-dates itself. Half a minute, so "just now" is never more than ~30s stale at
 * the one boundary a person is watching; every coarser boundary (m -> h -> d) is far enough away
 * that the same tick lands well inside it.
 */
export const CLOCK_INTERVAL_MS = 30_000;

/**
 * A wall clock that ticks while it is mounted.
 *
 * `relativeTime` is computed during render, so with nothing subscribed changing -- the idle sidebar,
 * which is most of the time -- a row that said "just now" still said it hours later. One timer for
 * the whole list, not one per row, and it is bound to the mounted list: a hidden list runs no timer
 * at all.
 *
 * Its own module because two surfaces date rows now. It lived in `ChatList` while that was the only
 * one, and the archive page inheriting the same staleness bug -- its times froze until some
 * unrelated store value changed -- is what says the timer belongs beside neither of them.
 */
export function useClock(intervalMs: number = CLOCK_INTERVAL_MS): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
