import { describe, it, expect } from "vitest";
import { SessionEvent, EventKind, DaemonEvent, OUT_OF_BAND_SEQ, SessionClass, SessionSummary, Presence, PresenceViewer } from "./events.js";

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

  // -1 is OUT_OF_BAND_SEQ: a refusal that answers a command rather than taking a place in the
  // session's stream. It is the *only* negative value, so a renderer can tell "no position" from a
  // corrupt one.
  it("accepts the out-of-band sentinel seq", () => {
    const msg = {
      type: "session.event" as const,
      sessionId: "s-1",
      seq: OUT_OF_BAND_SEQ,
      ts: "2026-06-07T10:00:00Z",
      event: { kind: "error" as const, data: { message: "observer role is read-only" } },
    };
    expect(SessionEvent.parse(msg)).toEqual(msg);
  });

  it("rejects any other negative seq", () => {
    for (const seq of [-2, -100]) {
      const r = SessionEvent.safeParse({
        type: "session.event",
        sessionId: "s-1",
        seq,
        ts: "2026-06-07T10:00:00Z",
        event: { kind: "status", data: null },
      });
      expect(r.success).toBe(false);
    }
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

const summary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude" as const,
  cwd: "/x",
  status: "running" as const,
  startedAt: "2026-06-08T10:00:00Z",
  lastSeq: 3,
  class: "app-managed" as const,
};

describe("SessionListResult", () => {
  it("accepts session.list.result", () => {
    const parsed = DaemonEvent.parse({ type: "session.list.result", sessions: [summary] });
    expect(parsed).toEqual({ type: "session.list.result", sessions: [{ ...summary, name: "" }] });
  });

  it("accepts an empty session list", () => {
    expect(DaemonEvent.parse({ type: "session.list.result", sessions: [] })).toEqual({
      type: "session.list.result",
      sessions: [],
    });
  });
});

describe("SessionClass", () => {
  it("accepts the two classes and rejects others", () => {
    expect(SessionClass.safeParse("app-managed").success).toBe(true);
    expect(SessionClass.safeParse("human-started").success).toBe(true);
    expect(SessionClass.safeParse("nope").success).toBe(false);
  });
});

describe("SessionSummary.class", () => {
  it("defaults to app-managed when omitted", () => {
    const parsed = SessionSummary.parse({
      sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "/x",
      status: "running", startedAt: "2026-06-08T10:00:00Z", lastSeq: -1,
    });
    expect(parsed.class).toBe("app-managed");
  });
});

describe("SessionSummary.modifiedAt", () => {
  // Additive: a daemon older than the field still parses, and a client must be able to tell
  // "not sent" from a real timestamp rather than being handed a default it would show as fact.
  it("is absent, not defaulted, when an older daemon omits it", () => {
    const parsed = SessionSummary.parse({
      sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "/x",
      status: "running", startedAt: "2026-06-08T10:00:00Z", lastSeq: -1,
    });
    expect(parsed.modifiedAt).toBeUndefined();
    expect("modifiedAt" in parsed).toBe(false);
  });

  it("round-trips a timestamp and rejects a non-timestamp", () => {
    const parsed = SessionSummary.parse({ ...summary, modifiedAt: "2026-06-09T11:30:00Z" });
    expect(parsed.modifiedAt).toBe("2026-06-09T11:30:00Z");
    expect(SessionSummary.safeParse({ ...summary, modifiedAt: 17 }).success).toBe(false);
  });
});

describe("SessionLifecycle", () => {
  it("accepts session.lifecycle", () => {
    const parsed = DaemonEvent.parse({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "created",
      summary,
    });
    expect(parsed.type).toBe("session.lifecycle");
  });

  it("rejects an invalid lifecycle change", () => {
    expect(
      DaemonEvent.safeParse({ type: "session.lifecycle", sessionId: "s-1", change: "nope", summary }).success,
    ).toBe(false);
  });
});
describe("presence verified flag (0c)", () => {
  it("accepts viewers with and without verified", () => {
    const legacy = { userId: "u-1", name: "Local" };
    expect(PresenceViewer.parse(legacy)).toEqual(legacy);
    const relay = { userId: "u-2", name: "Remote", verified: true };
    expect(PresenceViewer.parse(relay)).toEqual(relay);
    const msg = { type: "presence", sessionId: "s-1", viewers: [legacy, relay] };
    expect(Presence.parse(msg)).toEqual(msg);
  });
});
