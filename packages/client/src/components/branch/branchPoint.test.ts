import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { branchPointFor, parseMessageId } from "./branchPoint.js";

const ev = (seq: number, ts: string): SessionEventMsg => ({
  type: "session.event",
  sessionId: "s:1",
  seq,
  ts,
  event: { kind: "assistant_text", data: { text: "x" } },
});

describe("branchPointFor (#1027)", () => {
  const older = [ev(120, "2026-09-01T00:00:00.000Z"), ev(4096, "2026-09-02T00:00:00.000Z"), ev(9000, "2026-09-10T00:00:00.000Z")];
  const live = [ev(3, "2026-09-05T00:00:00.000Z"), ev(4, "2026-09-06T00:00:00.000Z")];

  it("names a history page's seq as a history point", () => {
    expect(branchPointFor("s:1:4096:0", older, live, "assistant")).toEqual({ space: "history", seq: 4096, side: "assistant" });
  });

  it("names indexed previews as history even when they overlap the ring's timestamps", () => {
    expect(branchPointFor("s:1:9000:0", older, live, "assistant", true)).toEqual({ space: "history", seq: 9000, side: "assistant" });
  });

  it("names a ring seq as a live point", () => {
    expect(branchPointFor("s:1:4:0", older, live, "user")).toEqual({ space: "live", seq: 4, side: "user" });
  });

  it("does not count a history event joinHistory cut as a duplicate of the ring", () => {
    // 9000 is newer than the oldest live event, so it is not on screen as history.
    expect(branchPointFor("s:1:9000:0", older, live, "assistant")).toBeUndefined();
  });

  it("refuses a seq both spaces hold rather than guessing which was clicked", () => {
    const overlap = [ev(3, "2026-09-01T00:00:00.000Z")];
    expect(branchPointFor("s:1:3:0", overlap, live, "assistant")).toBeUndefined();
    expect(branchPointFor("s:1:3:1", overlap, live, "assistant")).toBeUndefined();
  });

  it("reads a time divider's id as the event it precedes", () => {
    expect(branchPointFor("cadre-time:s:1:4", older, live, "assistant")).toEqual({ space: "live", seq: 4, side: "assistant" });
  });

  it("refuses an id makeId did not mint", () => {
    expect(branchPointFor("assistant-7", older, live, "assistant")).toBeUndefined();
    expect(parseMessageId("s:1:12:2")).toEqual({ seq: 12, partIndex: 2 });
  });
});
