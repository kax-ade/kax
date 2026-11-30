import { describe, it, expect } from "vitest";
import { SessionEvent, EventKind, DaemonEvent, OUT_OF_BAND_SEQ, SessionState, SessionSummary, Presence, PresenceViewer, SessionActivityState, SlashCommand, SlashCommandRefusal, StateUpdateData, StopReason, stateFromLegacyClass, takeoverKind } from "./events.js";
import { openEnumMembers } from "./open-enum.js";
import { ClientCommand } from "./commands.js";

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
    expect(SessionEvent.parse({ ...msg, vendorTimestamp: true }).vendorTimestamp).toBe(true);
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

  /** #977: what started a session, and whether a script or an agent did. */
  it("carries the spawn source and the automated flag, keeping a source this build does not know", () => {
    const base = {
      sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "/x",
      status: "ended", startedAt: "2026-09-26T10:00:00Z", lastSeq: -1,
    };
    const run = SessionSummary.parse({ ...base, spawnSource: "claude-sdk", spawnSourceDetail: "sdk-cli", automated: true });
    expect(run.spawnSource).toBe("claude-sdk");
    expect(run.spawnSourceDetail).toBe("sdk-cli");
    expect(run.automated).toBe(true);
    // Open: a newer daemon's source parses, rather than failing the whole roster.
    expect(SessionSummary.parse({ ...base, spawnSource: "gemini-app" }).spawnSource).toBe("gemini-app");
    // Absent is "not automated" and "nothing said" - never a guess.
    const bare = SessionSummary.parse(base);
    expect(bare.automated).toBeUndefined();
    expect(bare.spawnSource).toBeUndefined();
  });

  it("names the session a subagent was started from, and nothing when it was not", () => {
    const base = {
      sessionId: "s-child", machineId: "m-1", vendor: "codex", cwd: "/x",
      status: "running", startedAt: "2026-09-02T10:00:00Z", lastSeq: -1,
    };
    const child = SessionSummary.parse({ ...base, parentSessionId: "s-parent", parentToolCallId: "toolu_01" });
    expect(child.parentSessionId).toBe("s-parent");
    expect(child.parentToolCallId).toBe("toolu_01");
    expect(SessionSummary.parse(base).parentSessionId).toBeUndefined();
    expect(SessionSummary.parse(base).parentToolCallId).toBeUndefined();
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

/**
 * §3b's lifecycle vocabulary. Modelled on ACP v2's `state_update` and verified against
 * `schema/v2/schema.json` (blob `de043e9…`, repo HEAD `7b160ae…`) rather than from the design's
 * prose: v2 puts `stopReason` on the **idle** variant alone, and reserves `_`-prefixed values for
 * implementation-specific extensions — which is where CADRE's four causes live.
 */
describe("state_update", () => {
  it("is a kind of its own rather than a status phase", () => {
    expect(EventKind.safeParse("state_update").success).toBe(true);
  });

  it("carries a state, and a stop reason only when it settles", () => {
    expect(StateUpdateData.parse({ state: "running" })).toEqual({ state: "running" });
    expect(StateUpdateData.parse({ state: "requires_action" })).toEqual({ state: "requires_action" });
    expect(StateUpdateData.parse({ state: "idle", stopReason: "end_turn" }))
      .toEqual({ state: "idle", stopReason: "end_turn" });
  });

  /**
   * Both taxonomies are open, per §3c — and this is not decoration. v2's own `StateUpdate` has an
   * `other` arm for "custom or future session state" and its `StopReason` has one too, so a peer
   * speaking a later variant of the idea is a case the protocol already anticipates.
   */
  it("preserves a state and a stop reason this build does not know", () => {
    expect(StateUpdateData.parse({ state: "_compacting", stopReason: "_disk_full" }))
      .toEqual({ state: "_compacting", stopReason: "_disk_full" });
  });

  it("refuses a state that is not a non-empty string", () => {
    expect(StateUpdateData.safeParse({}).success).toBe(false);
    expect(StateUpdateData.safeParse({ state: "" }).success).toBe(false);
    expect(StateUpdateData.safeParse({ state: 7 }).success).toBe(false);
  });

  /**
   * **The invariant the schema does not carry, asserted so the tolerance is a decision rather
   * than an accident.** An independent review noticed that the test above only parses valid
   * examples, so nothing recorded what the schema does with the two shapes CADRE never emits: a
   * reason on a state that is not a stop, and an idle without one. It accepts both.
   *
   * Left accepting them, deliberately. Rejecting would need a cross-field `.refine()`, and this
   * package's refinements are documented as **not surviving into the JSON Schema artifact** — so
   * the Rust and Go peers would not enforce it and the three languages would disagree about which
   * messages are legal, which is a worse defect than a field a reader can ignore. The obligation
   * is therefore enforced at the emitter, where one implementation can carry it:
   * `crates/cadre-protocol/src/lifecycle.rs` never produces either shape, and
   * `every_idle_edge_carries_a_reason_and_no_other_edge_does` is the fence.
   */
  it("tolerates the two shapes CADRE never emits, because a refinement would not reach every peer", () => {
    expect(StateUpdateData.parse({ state: "running", stopReason: "end_turn" }))
      .toEqual({ state: "running", stopReason: "end_turn" });
    expect(StateUpdateData.parse({ state: "idle" })).toEqual({ state: "idle" });
  });

  /**
   * The four CADRE-native reasons are `_`-prefixed and v2's five are not, which is exactly the
   * split §3c asks for: our extensions cannot collide with a value ACP standardises later.
   */
  it("knows v2's five stop reasons and namespaces its own", () => {
    const members = openEnumMembers(StopReason);
    expect(members).toEqual([
      "end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled",
      "_error", "_exited", "_stopped", "_rebound",
    ]);
    for (const member of members!.slice(5)) expect(member.startsWith("_")).toBe(true);
    for (const member of members!.slice(0, 5)) expect(member.startsWith("_")).toBe(false);
  });

  it("knows v2's three states", () => {
    expect(openEnumMembers(SessionActivityState)).toEqual(["running", "requires_action", "idle"]);
  });
});

describe("SessionCommands", () => {
  const base = { type: "session.commands" as const, sessionId: "s1" };

  it("carries CADRE and vendor commands through the union", () => {
    const msg = {
      ...base,
      commands: [
        { name: "goal", source: "cadre" },
        { name: "compact", source: "vendor", description: "Compact the context", argumentHint: "" },
      ],
    };
    expect(DaemonEvent.parse(msg)).toEqual(msg);
  });

  /**
   * The two absences are the wire's shape decision (§5.1): a `cadre` command's label and hint come
   * from the client's own catalogue, because a daemon-authored English sentence cannot be
   * translated into the zh-CN this app also ships.
   */
  it("lets a cadre command carry no prose at all", () => {
    expect(SlashCommand.parse({ name: "diff", source: "cadre" }))
      .toEqual({ name: "diff", source: "cadre" });
  });

  /**
   * A refusal is an enum the client localises, not a sentence — and an **open** one, so a daemon
   * that learns a new reason does not break the client that has not.
   */
  it("degrades an unknown refusal rather than throwing", () => {
    expect(openEnumMembers(SlashCommandRefusal)).toEqual(["vendorLacksCapability"]);
    const parsed = SlashCommand.parse({ name: "model", source: "cadre", refusal: "somethingNewer" });
    expect(parsed.refusal).toBe("somethingNewer");
  });

  it("requires a name and a known source", () => {
    expect(SlashCommand.safeParse({ name: "", source: "cadre" }).success).toBe(false);
    expect(SlashCommand.safeParse({ name: "goal", source: "plugin" }).success).toBe(false);
  });

  /**
   * A draft has no session to attach to, so it asks by machine, vendor and folder and is answered
   * with the same list a session would be — replied under its request id, never broadcast.
   */
  it("answers a draft's commands.list under its request id", () => {
    const ask = { type: "commands.list", machineId: "local", vendor: "claude", cwd: "C:\\repo", requestId: "r-1" };
    expect(ClientCommand.parse(ask)).toEqual(ask);
    expect(ClientCommand.safeParse({ ...ask, cwd: undefined }).success).toBe(false);
    const answer = {
      type: "commands.list.result",
      requestId: "r-1",
      vendor: "claude",
      cwd: "C:\\repo",
      commands: [{ name: "goal", source: "cadre" }, { name: "compact", source: "vendor", description: "x" }],
    };
    expect(DaemonEvent.parse(answer)).toEqual(answer);
  });

  /** An empty list is meaningful — it is how a client's menu is told there is nothing left. */
  it("accepts an empty list", () => {
    expect(DaemonEvent.parse({ ...base, commands: [] })).toEqual({ ...base, commands: [] });
  });
});
