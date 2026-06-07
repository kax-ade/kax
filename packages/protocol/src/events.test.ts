import { describe, it, expect } from "vitest";
import { SessionEvent, EventKind, DaemonEvent } from "./events.js";

describe("EventKind", () => {
  it("accepts known kinds and rejects others", () => {
    expect(EventKind.safeParse("assistant_text").success).toBe(true);
    expect(EventKind.safeParse("explosion").success).toBe(false);
  });
});

describe("SessionEvent", () => {
  it("parses a valid event with opaque data", () => {
    const msg = {
      type: "session.event",
      sessionId: "s-1",
      seq: 42,
      ts: "2026-06-07T10:00:00Z",
      event: { kind: "assistant_text", data: { text: "hello" } },
    };
    expect(SessionEvent.parse(msg)).toEqual(msg);
  });

  it("rejects a negative seq", () => {
    const r = SessionEvent.safeParse({
      type: "session.event",
      sessionId: "s-1",
      seq: -1,
      ts: "2026-06-07T10:00:00Z",
      event: { kind: "status", data: null },
    });
    expect(r.success).toBe(false);
  });
});

describe("DaemonEvent", () => {
  it("discriminates session.event by type", () => {
    const parsed = DaemonEvent.parse({
      type: "session.event",
      sessionId: "s-1",
      seq: 0,
      ts: "2026-06-07T10:00:00Z",
      event: { kind: "status", data: {} },
    });
    expect(parsed.type).toBe("session.event");
  });
});
