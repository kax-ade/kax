/**
 * How long an invite has left, in words.
 *
 * The relay sets the TTL (15 minutes by default) and reports only the instant, so the *useful* half
 * - "you have a few minutes to send this" - has to be computed here. Pure, and takes `now`, so the
 * boundaries are testable and a scenario can render a fixed one.
 *
 * Rounds **down** to the minute and says "less than a minute" rather than "1 minute" below the
 * threshold: a code reported as good for a minute that dies in twenty seconds is worse than one
 * reported as nearly gone. An unparseable or past instant is "expired", for the same reason.
 */
export function expiresInWords(expiresAt: string, now: number): string {
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return "expiry unknown";
  const remaining = at - now;
  if (remaining <= 0) return "expired";
  const minutes = Math.floor(remaining / 60_000);
  if (minutes < 1) return "expires in less than a minute";
  if (minutes === 1) return "expires in 1 minute";
  if (minutes < 60) return `expires in ${minutes} minutes`;
  const hours = Math.floor(minutes / 60);
  return hours === 1 ? "expires in 1 hour" : `expires in ${hours} hours`;
}
