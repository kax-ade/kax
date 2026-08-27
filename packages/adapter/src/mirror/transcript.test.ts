import { describe, it, expect } from "vitest";
import { stamped, vendorTimestamp } from "./transcript.js";
import type { NormalizedEvent } from "../types.js";

/**
 * Issue #455: the vendor's own record of when a line happened, which is the only witness an archive
 * has — there is no clock worth asking about a file written months ago on another machine.
 *
 * The twin of `vendor_timestamp`'s suite in `crates/cadre-adapter/src/mirror/transcript.rs`, and
 * the cases are deliberately the same ones: two copies of this mapping drifting is what would make
 * the same conversation read differently in the live mirror and in the archive.
 */
describe("vendorTimestamp", () => {
  it("returns the shape both vendors actually write, unchanged by the round trip", () => {
    // All 10,672 Claude stamps and all 1,271 Codex stamps sampled over 40 real transcripts per
    // vendor were this 24-character `…Z` form, so the common case must come back byte-identical.
    expect(vendorTimestamp({ timestamp: "2026-08-20T12:57:01.144Z" })).toBe("2026-08-20T12:57:01.144Z");
  });

  it("carries an offset stamp as the UTC instant it names", () => {
    // The wire is UTC; the reader's own zone is applied in the UI, by the UI (#447). A host-locale
    // fallback down here would date a message by where the daemon ran rather than by where it is read.
    expect(vendorTimestamp({ timestamp: "2026-08-20T20:57:01.144+08:00" })).toBe("2026-08-20T12:57:01.144Z");
    expect(vendorTimestamp({ timestamp: "2026-08-20T12:57:01Z" })).toBe("2026-08-20T12:57:01.000Z");
  });

  it("treats nothing that is not an instant as one", () => {
    // `Date.parse` would accept several of these; that is why it is not the check on its own.
    for (const rec of [
      {},
      { timestamp: null },
      { timestamp: "" },
      { timestamp: "last tuesday" },
      { timestamp: "2026-13-45T99:99:99Z" },
      { timestamp: 1_755_000_000_000 },
      { timestamp: "2026-08-20" },
      { timestamp: "2026" },
      // No zone at all does not name an instant; whose midnight it is would be a guess.
      { timestamp: "2026-08-20T12:57:01.144" },
      /*
       * A leap second, and the reason it is named here rather than lumped in above. It is the one
       * input where the Rust twin could have disagreed: `chrono` accepts `23:59:60` and writes the
       * `60` back out, while `new Date` here yields `Invalid Date`, so the same archive would read
       * differently in the live mirror and in this page. The wire refuses it too — `SessionEvent`'s
       * Zod `Timestamp` rejects it (measured) — so `None`/`undefined` is the agreed answer and both
       * suites pin it. Raised by an independent review of the first version.
       */
      { timestamp: "2016-12-31T23:59:60.000Z" },
    ]) {
      expect(vendorTimestamp(rec), JSON.stringify(rec)).toBeUndefined();
    }
    expect(vendorTimestamp(null)).toBeUndefined();
    expect(vendorTimestamp("2026-08-20T12:57:01.144Z")).toBeUndefined();
  });
});

describe("stamped", () => {
  const events: NormalizedEvent[] = [
    { kind: "assistant_text", data: { text: "a" } },
    { kind: "tool_call", data: { name: "Bash" } },
  ];

  it("reaches every event one record produced", () => {
    // An assistant record holding text beside a tool call is one thing the vendor timed once.
    expect(stamped(events, "2026-08-20T12:57:01.144Z").map((e) => e.occurredAt)).toEqual([
      "2026-08-20T12:57:01.144Z",
      "2026-08-20T12:57:01.144Z",
    ]);
  });

  it("writes nothing at all when there is no stamp", () => {
    // Not even `occurredAt: undefined` — an unstamped event stays exactly the object it was, which
    // is what keeps every existing `toEqual` in the two normalizer suites honest.
    const out = stamped(events, undefined);
    expect(out).toEqual(events);
    expect(Object.keys(out[0])).toEqual(["kind", "data"]);
  });
});
