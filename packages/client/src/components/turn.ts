import { t } from "../i18n/index.js";

/**
 * How long the advisory turn lease has left, as text.
 *
 * ## Why a countdown and not a clock
 *
 * This used to render `expiresAt` as a wall-clock `HH:MM` taken from `getUTCHours()`, and its own test
 * pinned that ("does not use local timezone formatting"). UTC is the right choice for a *test* and the
 * wrong one for a *reader*: a user in UTC+8 was shown a time eight hours off their own clock, so
 * "lease until 09:35" for a lease with four minutes left read as a lease that had run out five hours
 * ago. A countdown has no timezone to get wrong, and it answers the question the indicator is there
 * for - how long before the keyboard frees up - without arithmetic.
 *
 * ## Why `now` is a parameter
 *
 * So this stays pure and the *caller* owns the tick. A countdown that does not advance is a stale
 * number dressed as a live one, and a module that read the clock itself could not be tested for the
 * boundaries that matter (a minute rolling over, a lease already gone) without faking time globally.
 *
 * Coarse below a minute deliberately: `expiresAt` is display-only (`§3b`, and the daemon's own timer
 * is the authority), so a seconds-precise readout would imply a precision the advisory token does not
 * have. Minutes above 60 s, seconds below it, and "expired" past the deadline - the last of which is a
 * real state, not an impossible one: the release arrives as its own `turn` event, and between the
 * deadline and that event the honest thing to say is that the lease is up.
 *
 * ## Why `t` is called here rather than read at module scope
 *
 * A string resolved when this module loads would be frozen in whatever language was active then,
 * which for the default English catalog is *always* -- the lookup has to happen per call, on the
 * same tick the value is rendered.
 */
export function formatLeaseRemaining(expiresAt: string, now: number): string | undefined {
  const deadline = Date.parse(expiresAt);
  // Unparseable rather than absent: `expiresAt` is a protocol string and a daemon that sends a
  // placeholder (several tests do) must not put "NaNm" on screen. Saying nothing is the honest answer.
  if (Number.isNaN(deadline)) return undefined;
  const remaining = deadline - now;
  if (remaining <= 0) return t("session.turn.expired");
  const seconds = Math.ceil(remaining / 1000);
  if (seconds < 60) return t("session.turn.secondsLeft", { count: seconds });
  return t("session.turn.minutesLeft", { count: Math.ceil(seconds / 60) });
}
