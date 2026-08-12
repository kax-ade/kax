import { describe, it, expect } from "vitest";
import { SessionEvent, EventKind, DaemonEvent, OUT_OF_BAND_SEQ, SessionState, SessionSummary, Presence, PresenceViewer, stateFromLegacyClass, takeoverKind } from "./events.js";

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
  state: "alive" as const,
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

describe("SessionState", () => {
  it("accepts the three states and rejects others", () => {
    expect(SessionState.safeParse("dead").success).toBe(true);
    expect(SessionState.safeParse("alive").success).toBe(true);
    expect(SessionState.safeParse("occupied").success).toBe(true);
    expect(SessionState.safeParse("human-started").success).toBe(false);
  });
});

describe("SessionSummary.state", () => {
  /**
   * **Defaults to `dead`, reversing the cautious default this test used to assert.**
   *
   * The old assertion encoded the original rule — unknown takes the cautious branch — which was
   * overruled: being wrong toward `occupied` blocks a legitimate user with no recourse, while being
   * wrong toward `dead` risks a second writer that divergence detection already watches for.
   *
   * It is doubly wrong here, because an absent `state` does not mean "nothing can be seen running
   * it". It means *this peer does not speak the field*. Answering a protocol mismatch with
   * `occupied` presents it to the user as a running process they must stop, and makes every session
   * from an older daemon permanently read-only. A peer that sends the legacy `class` never reaches
   * this default — `withDerivedState` maps it first, and the case below covers that.
   */
  it("defaults to dead when a peer omits it, rather than to an unstoppable occupant", () => {
    const parsed = SessionSummary.parse({
      sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "/x",
      status: "running", startedAt: "2026-06-08T10:00:00Z", lastSeq: -1,
    });
    expect(parsed.state).toBe("dead");
    // The second axis is *absent*, not defaulted: "did not report" and "reported no" are different
    // statements, and both mean the same to a reader - an absent claim is not a claim. Which is why
    // every consumer tests `tracked === true` and never `!tracked`.
    expect(parsed.tracked).toBeUndefined();
  });

  /**
   * Design §8's migration, both ways. The mapping *is* the test of the model: an old class that
   * cannot be expressed as a state would mean the model is missing something.
   */
  it("maps a pre-liveness daemon's class onto a state", () => {
    const legacy = (cls: string, status: string) => SessionSummary.parse({
      sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "/x",
      status, startedAt: "2026-06-08T10:00:00Z", lastSeq: -1, class: cls,
    });
    expect(legacy("human-started", "running").state).toBe("occupied");
    expect(legacy("human-started", "ended").state).toBe("dead");
    expect(legacy("app-managed", "running").state).toBe("alive");
    // The case the old model got backwards: a corpse of a CADRE session read `app-managed` and
    // looked writable. It is `dead`.
    expect(legacy("app-managed", "ended").state).toBe("dead");
    // And `class` does not survive onto the parsed row - one source of truth, not two.
    expect("class" in legacy("app-managed", "running")).toBe(false);
  });

  it("maps the same way through the exported helper", () => {
    expect(stateFromLegacyClass("human-started", "running")).toBe("occupied");
    expect(stateFromLegacyClass("app-managed", "error")).toBe("dead");
    // An unknown class is not a reason to invent liveness: it follows `status` like app-managed.
    expect(stateFromLegacyClass(undefined, "running")).toBe("alive");
  });

  it("prefers a real state over a legacy class when a peer sends both", () => {
    const parsed = SessionSummary.parse({
      sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "/x",
      status: "running", startedAt: "2026-06-08T10:00:00Z", lastSeq: -1,
      class: "human-started", state: "alive",
    });
    expect(parsed.state).toBe("alive");
  });
});

describe("takeoverKind", () => {
  const summary = (state: "dead" | "alive" | "occupied") => ({ state });
  const alice = { userId: "u-alice", name: "Alice" };
  const bob = { userId: "u-bob", name: "Bob" };

  it("answers from the state alone for dead and occupied", () => {
    expect(takeoverKind(summary("dead"), undefined, "u-bob")).toBe("awaken");
    expect(takeoverKind(summary("occupied"), undefined, "u-bob")).toBe("stop-process");
  });

  /**
   * The one case that needs the lease, and the reason the helper exists: a reader must not have to
   * assemble "running, but somebody else has the keyboard" from two stores and get it wrong.
   */
  it("distinguishes a free lease from somebody else's on an alive session", () => {
    expect(takeoverKind(summary("alive"), { holder: null }, "u-bob")).toBe("none");
    expect(takeoverKind(summary("alive"), { holder: bob }, "u-bob")).toBe("none");
    expect(takeoverKind(summary("alive"), { holder: alice }, "u-bob")).toBe("take-lease");
  });

  it("offers nothing for a session it has never heard of", () => {
    expect(takeoverKind(undefined, { holder: alice }, "u-bob")).toBe("none");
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
