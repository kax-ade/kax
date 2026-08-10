import { describe, expect, it } from "vitest";
import { formatLeaseRemaining } from "./turn.js";

describe("formatLeaseRemaining", () => {
  const now = Date.parse("2026-06-15T09:30:00.000Z");

  it("counts down rather than naming a wall-clock time", () => {
    // The defect this replaces: `HH:MM` from `getUTCHours()`, so a reader in UTC+8 saw a time eight
    // hours off their own clock and could not tell a live lease from an expired one.
    expect(formatLeaseRemaining("2026-06-15T09:35:00.000Z", now)).toBe("5m left");
    expect(formatLeaseRemaining("2026-06-15T09:30:45.000Z", now)).toBe("45s left");
    expect(formatLeaseRemaining("2026-06-15T09:35:00.000Z", now)).not.toMatch(/\d\d:\d\d/);
  });

  it("rounds up, so a lease never reads as gone while it is still held", () => {
    // Rounding *down* would show "0s left" for a lease with 900ms on it - the same text a released
    // lease would deserve.
    expect(formatLeaseRemaining("2026-06-15T09:30:00.900Z", now)).toBe("1s left");
    expect(formatLeaseRemaining("2026-06-15T09:31:00.001Z", now)).toBe("2m left");
  });

  it("says a lease past its deadline is expired instead of counting up", () => {
    // A real state, not an impossible one: the daemon's release arrives as its own `turn` event, and
    // the gap between the deadline and that event has to say something true.
    expect(formatLeaseRemaining("2026-06-15T09:29:59.000Z", now)).toBe("expired");
    expect(formatLeaseRemaining("2026-06-15T09:30:00.000Z", now)).toBe("expired");
  });

  it("says nothing at all for a deadline it cannot parse", () => {
    // Several tests inject a placeholder and an older daemon sends none; "NaNm left" on screen would
    // be worse than an indicator with no lease on it.
    expect(formatLeaseRemaining("", now)).toBeUndefined();
    expect(formatLeaseRemaining("soon", now)).toBeUndefined();
  });
});
