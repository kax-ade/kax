import { describe, expect, it } from "vitest";
import { expiresInWords } from "./expiry.js";

/**
 * The relay reports the instant and the app has to report the *useful* half of it, so the boundaries
 * are the whole test: an invite described as good for a minute that dies in twenty seconds is worse
 * than one described as nearly gone, which is why this rounds down at every step.
 */
describe("expiresInWords", () => {
  const now = Date.parse("2026-08-19T12:00:00.000Z");

  it("rounds down to the minute", () => {
    expect(expiresInWords("2026-08-19T12:14:59.000Z", now)).toBe("expires in 14 minutes");
  });

  it("says less than a minute rather than claiming one", () => {
    expect(expiresInWords("2026-08-19T12:00:59.000Z", now)).toBe("expires in less than a minute");
  });

  it("keeps the singular at exactly one minute", () => {
    expect(expiresInWords("2026-08-19T12:01:00.000Z", now)).toBe("expires in 1 minute");
    expect(expiresInWords("2026-08-19T12:02:00.000Z", now)).toBe("expires in 2 minutes");
  });

  // The relay's default TTL is fifteen minutes, so this is the sentence a reader will actually see.
  it("describes the default fifteen-minute invite", () => {
    expect(expiresInWords("2026-08-19T12:15:00.000Z", now)).toBe("expires in 15 minutes");
  });

  it("switches to hours at the hour, singular first", () => {
    expect(expiresInWords("2026-08-19T12:59:59.000Z", now)).toBe("expires in 59 minutes");
    expect(expiresInWords("2026-08-19T13:00:00.000Z", now)).toBe("expires in 1 hour");
    expect(expiresInWords("2026-08-19T14:30:00.000Z", now)).toBe("expires in 2 hours");
  });

  // A code whose instant has passed is dead, and saying so is the point: the alternative is a reader
  // sending a link that will be refused, then hearing about it from the person who tried it.
  it("calls a past instant expired, boundary included", () => {
    expect(expiresInWords("2026-08-19T12:00:00.000Z", now)).toBe("expired");
    expect(expiresInWords("2026-08-19T11:59:00.000Z", now)).toBe("expired");
  });

  // Unparseable is not the same as expired: the code may well be live, and calling it dead would send
  // the reader to mint another one they did not need.
  it("admits when it cannot read the instant", () => {
    expect(expiresInWords("not an instant", now)).toBe("expiry unknown");
    expect(expiresInWords("", now)).toBe("expiry unknown");
  });
});
