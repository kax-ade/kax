import { useEffect, useState } from "react";
import { formatLeaseRemaining } from "./turn.js";

/**
 * How often the countdown re-reads the clock.
 *
 * A second, and only while a lease is on screen. The text is coarse (see `formatLeaseRemaining`), so a
 * slower tick would be cheaper - and would also let the last minute display a number that is up to
 * that interval stale, which for a value whose whole job is "how long left" is the one thing it must
 * not be.
 */
const TICK_MS = 1_000;

/**
 * The turn lease as a live countdown.
 *
 * **Its own component so its own tick is its own re-render.** `SessionPanel` carries the transcript
 * and every viewer row; putting a one-second interval in it would re-render the whole conversation
 * once a second for the sake of one word. This subtree is that word.
 *
 * Renders nothing at all when there is no parseable deadline - which is both a daemon too old to send
 * one and the placeholder several tests inject. A lease indicator that says nothing is correct there;
 * one that says "NaNm left" is not.
 */
export function LeaseCountdown({ expiresAt }: { expiresAt: string }) {
  const [now, setNow] = useState(() => Date.now());
  const deadline = Date.parse(expiresAt);
  /**
   * Whether there is anything left to count.
   *
   * A deadline this cannot parse and one that has already passed both have a *fixed* answer - nothing,
   * and "expired" - so neither needs a clock. Without this the component still mounted for them and
   * ran a one-second interval for the life of the session: invisible in the unparseable case (it
   * renders `null`), pointless in the expired one, and `SessionPanel` mounts it for any truthy
   * `expiresAt` so a daemon sending a placeholder was enough to arm it.
   */
  const counting = !Number.isNaN(deadline) && deadline > now;
  /**
   * Keyed on `expiresAt` **and** `counting`, both load bearing.
   *
   * - `counting` going false tears the interval down at the moment the lease runs out; going true
   *   arms it again when a renewed lease arrives.
   * - `expiresAt` re-reads the clock the instant the deadline changes. That is not belt-and-braces:
   *   `now` is up to one tick stale, and `Math.ceil` turns a sub-second error into a whole *minute*
   *   at the boundary - a lease renewed to exactly 60 s away renders "2m left" off a `now` that is
   *   999 ms old. Codex found that case; the version before it argued the re-read could not change
   *   any output, which was true only away from the m/s boundary.
   *
   * No loop: `setNow` leaves `counting` true (so the deps are unchanged and the effect does not
   * re-run), or makes it false (so the effect re-runs once and returns having cleared the timer).
   */
  useEffect(() => {
    if (!counting) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [expiresAt, counting]);

  const text = formatLeaseRemaining(expiresAt, now);
  if (text === undefined) return null;
  return <span aria-label="turn lease"> - {text}</span>;
}
