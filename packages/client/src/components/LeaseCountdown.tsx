import { useEffect, useState } from "react";
import { formatLeaseRemaining } from "./turn.js";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";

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
 *
 * ## And nothing while the connection is down
 *
 * This is the one thing in the panel that **manufactures a new claim** out of data that has stopped
 * arriving: the holder's name is what the daemon last said, but the remaining time is computed here,
 * once a second, from a deadline that can no longer be renewed. A lease is extended by the daemon
 * while its holder works, and those renewals are exactly what a dead socket does not carry - so the
 * countdown ran a live lease down to "expired" and then kept saying so, which is not a stale fact but
 * an invented one.
 *
 * The honest answer while disconnected is silence, which is also the state a daemon too old to send
 * `expiresAt` already produces - so the line degrades to "Alice holds the keyboard" rather than to
 * something new the reader has to learn. `SessionPanel` re-renders when the turn is replayed on
 * re-attach (`Manager.attach`), and the countdown comes back with it.
 */
export function LeaseCountdown({ expiresAt }: { expiresAt: string }) {
  const t = useT();
  const live = useSessionState((s) => s.connection === "connected");
  const [now, setNow] = useState(() => Date.now());
  /**
   * Re-read the clock **during the render** the connection comes back in, not in the effect after it.
   *
   * `useEffect` runs after paint, so without this the first frame of a reconnect is drawn from the
   * `now` frozen when the socket died - and after a long outage that is exactly the stale countdown
   * this component stopped rendering in order to avoid. React re-renders immediately when a component
   * sets state during its own render, before anything is committed, which is what makes this a
   * correction rather than a flash. (The standard "adjust state when a prop changes" pattern; the
   * effect below still owns the ticking.)
   */
  const [wasLive, setWasLive] = useState(live);
  if (wasLive !== live) {
    setWasLive(live);
    if (live) setNow(Date.now());
  }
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
  const counting = live && !Number.isNaN(deadline) && deadline > now;
  /**
   * Keyed on `expiresAt` **and** `counting`, both load bearing.
   *
   * - `counting` going false tears the interval down at the moment the lease runs out - or at the
   *   moment the connection does, which is the same argument: a clock nobody can see is a re-render
   *   per second for the life of the window. Going true arms it again when a renewed lease arrives,
   *   or when the connection comes back.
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

  if (!live) return null;
  const text = formatLeaseRemaining(expiresAt, now);
  if (text === undefined) return null;
  // The separator is punctuation joining this to the holder's name in `SessionPanel`, not a phrase,
  // so it stays in the markup rather than becoming a key nobody could translate meaningfully.
  return <span aria-label={t("session.leaseCountdown.aria")}> - {text}</span>;
}
