import { describe, expect, it } from "vitest";

import { transcriptIsPending } from "./pending.js";

const summary = (over: { lastSeq?: number; state?: string } = {}) =>
  ({ lastSeq: -1, state: "dead", ...over }) as Parameters<typeof transcriptIsPending>[0];

describe("transcriptIsPending", () => {
  /**
   * The case the first version of this rule got wrong, and the one that matters most.
   *
   * A discovered conversation is registered with no tailer and sits at `lastSeq: -1` until the first
   * attach materialises it — measured on a real daemon, which then delivered 297 events in 3ms. The
   * old rule read `lastSeq >= 0` and therefore answered "not pending" for every mirror opened for
   * the first time, so the pane drew nothing at all: the blank screen, with no loading line.
   */
  it("is pending for a mirror the daemon has not materialised yet", () => {
    expect(transcriptIsPending(summary({ lastSeq: -1, state: "dead" }), 0)).toBe(true);
    expect(transcriptIsPending(summary({ lastSeq: -1, state: "occupied" }), 0)).toBe(true);
  });

  it("is pending when the daemon has emitted events none of which are here", () => {
    expect(transcriptIsPending(summary({ lastSeq: 293, state: "occupied" }), 0)).toBe(true);
  });

  /**
   * The other direction, and what stops the line being a permanent lie: a conversation CADRE is
   * running has nothing on disk this pane is missing. If it had events, CADRE would have sent them.
   */
  it("is not pending for a live conversation that simply has nothing in it yet", () => {
    expect(transcriptIsPending(summary({ lastSeq: -1, state: "alive" }), 0)).toBe(false);
  });

  it("is not pending once anything has arrived", () => {
    expect(transcriptIsPending(summary({ lastSeq: 293, state: "occupied" }), 1)).toBe(false);
    expect(transcriptIsPending(summary({ lastSeq: -1, state: "dead" }), 1)).toBe(false);
  });

  it("claims nothing about a session this client has never been told about", () => {
    expect(transcriptIsPending(undefined, 0)).toBe(false);
  });
});
