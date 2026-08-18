import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { DaemonEventMsg, OrgTree, ProjectInfo, SessionSummary, WorktreeInfo } from "@cadre/protocol";
import { emptyContext, selectActiveRelayAccount } from "./context.js";
import { createSessionStore } from "./store.js";
// The consumer of `liveEventAt`, so the store tests can assert the *row* a provenance decision
// produces rather than only the map behind it.
import { lastActivityAt } from "../components/session-list.js";
import { BUILTIN_THEMES } from "../theme/builtins/index.js";
import { DEFAULT_FONTS } from "../theme/fonts.js";

const summary: SessionSummary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude",
  cwd: "/x",
  name: "x",
  status: "running",
  startedAt: "2026-06-08T10:00:00Z",
  lastSeq: -1,
  state: "alive" as const,
};

const project: ProjectInfo = {
  projectId: "p-1",
  machineId: "m-1",
  name: "cadre",
  path: "/repo",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: {
      isolation: "worktree",
      branches: true,
      aheadBehind: true,
      merge: true,
      fileStatus: true,
      stage: true,
      needsConnection: false,
    },
  },
  defaultRef: "main",
  health: "ok",
};

const worktree: WorktreeInfo = {
  worktreeId: "w-1",
  projectId: "p-1",
  ref: "feat/x",
  path: "/wt/feat-x",
  isPrimary: false,
  status: { state: "clean", changedFiles: 0 },
  lastActivityAt: "2026-06-24T10:00:00Z",
};

function ev(seq: number, text: string, sessionId = "s-1"): DaemonEventMsg {
  return { type: "session.event", sessionId, seq, ts: "2026-06-08T10:00:00Z", event: { kind: "assistant_text", data: { text } } };
}

describe("session store", () => {
  it("adds and removes sessions from lifecycle events", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
    expect(store.getState().sessions.get("s-1")?.status).toBe("running");

    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "ended",
      summary: { ...summary, status: "ended" },
    });
    expect(store.getState().sessions.get("s-1")?.status).toBe("ended");
  });

  it("keeps every out-of-band error, in arrival order, after the stream", () => {
    const store = createSessionStore();
    const err = (message: string): DaemonEventMsg => ({
      // The daemon stamps per-connection replies with a negative seq: they answer *this* connection
      // rather than describing the session, and are in no replay ring.
      type: "session.event",
      sessionId: "s-1",
      seq: -1,
      ts: "2026-06-08T10:00:00Z",
      event: { kind: "error", data: { message } },
    });
    store.getState().applyEvent(ev(0, "hello"));
    store.getState().applyEvent(err("someone else holds the keyboard"));
    store.getState().applyEvent(err("someone else holds the keyboard"));
    store.getState().applyEvent(ev(1, "still going"));

    const held = store.getState().transcripts.get("s-1") ?? [];
    // Two refusals are two events. Deduplicating them told a user refused twice that they were
    // refused once, which is how the second keystroke looked like it had been accepted.
    expect(held.map((e) => e.event.kind)).toEqual(["assistant_text", "error", "error", "assistant_text"]);
    // And a negative seq must not sort to the front: an error above the first message reads as
    // though the session opened by failing.
    expect(held[0]?.event.kind).toBe("assistant_text");
  });

  /**
   * **A re-delivered event must not publish a store state.**
   *
   * `patchContext` used to `reproject` unconditionally, so an event the transcript already held -
   * which every resume produces deliberately, since `Session.buffered(fromSeq)` is inclusive, and
   * which a `fromSeq: 0` attach produced by the thousand - still allocated a new `contexts` Map and
   * notified every subscriber. Those subscribers are not cheap: one of them refreshes every open
   * tab's label, and it runs synchronously inside the socket's message handler. N duplicate frames
   * meant N notification cascades and a window that stopped repainting until they drained.
   *
   * The state object's identity is the assertion that matters. Zustand publishes a fresh one per
   * `set`, so an unchanged identity is proof no `set` happened - not merely that nothing looked
   * different afterwards.
   */
  it("does not publish a store update for a transcript event it already holds", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
    store.getState().applyEvent(ev(0, "hello"));

    const before = store.getState();
    let notifies = 0;
    const unsubscribe = store.subscribe(() => notifies++);
    store.getState().applyEvent(ev(0, "hello"));
    unsubscribe();

    expect(notifies).toBe(0);
    expect(store.getState()).toBe(before);
    expect(store.getState().transcripts.get("s-1")).toHaveLength(1);
  });

  /** The other half: the guard must not swallow a real event. */
  it("still publishes for a transcript event it has not seen", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
    store.getState().applyEvent(ev(0, "hello"));

    let notifies = 0;
    const unsubscribe = store.subscribe(() => notifies++);
    store.getState().applyEvent(ev(1, "still going"));
    unsubscribe();

    expect(notifies).toBe(1);
    expect(store.getState().transcripts.get("s-1")).toHaveLength(2);
  });

  it("populates sessions from session.list.result", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary] });
    expect(store.getState().sessions.size).toBe(1);
  });

  it("merges session.list.result across machines", () => {
    const store = createSessionStore();
    const other: SessionSummary = { ...summary, sessionId: "s-2", machineId: "m-2", vendor: "codex" };
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary] });
    store.getState().applyEvent({ type: "session.list.result", sessions: [other] });
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [{ ...summary, status: "ended", lastSeq: 3 }],
    });

    expect([...store.getState().sessions.keys()].sort()).toEqual(["s-1", "s-2"]);
    expect(store.getState().sessions.get("s-1")?.status).toBe("ended");
    expect(store.getState().sessions.get("s-2")?.machineId).toBe("m-2");
  });

  it("removeMachineSessions prunes only the target machine's session data", () => {
    const store = createSessionStore();
    const other: SessionSummary = { ...summary, sessionId: "s-2", machineId: "m-2", vendor: "codex" };
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary, other] });
    store.getState().applyEvent(ev(0, "a", "s-1"));
    store.getState().applyEvent(ev(0, "b", "s-2"));
    store.getState().applyEvent({ type: "presence", sessionId: "s-1", viewers: [{ userId: "u-1", name: "Alice" }] });
    store.getState().applyEvent({ type: "presence", sessionId: "s-2", viewers: [{ userId: "u-2", name: "Bob" }] });
    store.getState().applyEvent({ type: "turn", sessionId: "s-1", holder: { userId: "u-1", name: "Alice" }, expiresAt: "2026-06-09T00:01:00.000Z" });
    store.getState().applyEvent({ type: "turn", sessionId: "s-2", holder: { userId: "u-2", name: "Bob" }, expiresAt: "2026-06-09T00:01:00.000Z" });

    store.getState().removeMachineSessions("m-1");

    expect(store.getState().sessions.has("s-1")).toBe(false);
    expect(store.getState().sessions.has("s-2")).toBe(true);
    expect(store.getState().transcripts.has("s-1")).toBe(false);
    expect(store.getState().transcripts.has("s-2")).toBe(true);
    expect(store.getState().presence.has("s-1")).toBe(false);
    expect(store.getState().presence.has("s-2")).toBe(true);
    expect(store.getState().turns.has("s-1")).toBe(false);
    expect(store.getState().turns.has("s-2")).toBe(true);
    expect(store.getState().liveEventAt.has("s-1")).toBe(false);
    expect(store.getState().liveEventAt.has("s-2")).toBe(true);
  });

  /**
   * An event's provenance is settled when it arrives (#206).
   *
   * The store is the only place that can record it: whether a binding of ours was executing the
   * conversation is a fact about the *moment* the event landed, and by the time a row is drawn the
   * state may have changed. Everything `lastActivityAt` does rests on this map, so all three cases
   * are pinned here rather than inferred from the roster later.
   */
  describe("event provenance", () => {
    const at = (ts: string, seq = 0, sessionId = "s-1"): DaemonEventMsg => ({
      type: "session.event", sessionId, seq, ts, event: { kind: "assistant_text", data: { text: "x" } },
    });

    it("records an event that arrives while the session is alive", () => {
      const store = createSessionStore();
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
      store.getState().applyEvent(at("2026-06-08T10:05:00.000Z"));

      expect(store.getState().liveEventAt.get("s-1")).toBe("2026-06-08T10:05:00.000Z");
    });

    // A mirror's replay: stamped with the clock at the moment the tailer read each line, and no
    // witness to anything. A take-over afterwards must not promote it.
    it("does not record a replay that arrives while the session is occupied, nor a later take-over", () => {
      const store = createSessionStore();
      const mirror: SessionSummary = { ...summary, state: "occupied" };
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary: mirror });
      store.getState().applyEvent(at("2026-06-08T10:05:00.000Z"));
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created", summary: { ...mirror, state: "alive" },
      });

      expect(store.getState().liveEventAt.has("s-1")).toBe(false);
    });

    // `session.attach` asks from seq 0, so opening a taken-over mirror again re-delivers the whole
    // reader-stamped replay - this time with the session `alive`. An event already held is not new
    // evidence, whatever state it arrives into.
    it("does not record a re-delivered replay of an event it already holds", () => {
      const store = createSessionStore();
      const mirror: SessionSummary = { ...summary, state: "occupied" };
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary: mirror });
      store.getState().applyEvent(at("2026-06-08T10:05:00.000Z"));
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created", summary: { ...mirror, state: "alive" },
      });
      store.getState().applyEvent(at("2026-06-08T10:05:00.000Z"));

      expect(store.getState().liveEventAt.has("s-1")).toBe(false);
      expect(store.getState().transcripts.get("s-1")).toHaveLength(1);
    });

    // Monotonic: a straggler arriving out of order cannot walk the watermark backwards.
    it("keeps the newest live timestamp when events arrive out of order", () => {
      const store = createSessionStore();
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
      store.getState().applyEvent(at("2026-06-08T10:06:00.000Z", 1));
      store.getState().applyEvent(at("2026-06-08T10:05:00.000Z", 0));

      expect(store.getState().liveEventAt.get("s-1")).toBe("2026-06-08T10:06:00.000Z");
    });

    /**
     * A **first** attach to a session that is *already* alive, which the already-held rule does not
     * cover: nothing is held yet, so every reader stamp is new.
     *
     * A peer that carries a mirror's replay ring across a take-over publishes exactly this: `alive`,
     * a `modifiedAt` that is still the transcript's mtime (a replay does not re-emit, so it never
     * advanced it), and a ring of lines stamped when the tailer read them. The seq is what gives it
     * away - the roster already knew about these events and declined to date the session from them.
     */
    it("does not record a replay the roster's lastSeq has already accounted for", () => {
      const store = createSessionStore();
      store.getState().applyEvent({
        type: "session.list.result",
        sessions: [{ ...summary, state: "alive", modifiedAt: "2026-06-08T10:00:00.000Z", lastSeq: 2 }],
      });
      for (const seq of [0, 1, 2]) store.getState().applyEvent(at("2026-06-15T09:30:00.000Z", seq));

      expect(store.getState().liveEventAt.has("s-1")).toBe(false);
      expect(store.getState().transcripts.get("s-1")).toHaveLength(3);
    });

    // The other side of that boundary: the first event past `lastSeq` is the binding's own work.
    it("records an event past the roster's lastSeq", () => {
      const store = createSessionStore();
      store.getState().applyEvent({
        type: "session.list.result",
        sessions: [{ ...summary, state: "alive", modifiedAt: "2026-06-08T10:00:00.000Z", lastSeq: 2 }],
      });
      store.getState().applyEvent(at("2026-06-15T09:30:00.000Z", 3));

      expect(store.getState().liveEventAt.get("s-1")).toBe("2026-06-15T09:30:00.000Z");
    });

    /**
     * A watermark recorded against a roster that turned out to be wrong is not a witness.
     *
     * The client's roster still said `alive` while the machine had already handed the conversation
     * back; the `occupied` summary arrives afterwards, and relay lag can put those in either order.
     * Nothing else clears this map and transcripts survive a reconnect, so before retraction the
     * mis-recorded stamp was permanent.
     */
    it("retracts a watermark when a later roster snapshot says the session is not alive", () => {
      const store = createSessionStore();
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...summary, state: "alive", modifiedAt: "2026-06-08T10:00:00.000Z", lastSeq: -1 },
      });
      store.getState().applyEvent(at("2026-06-15T09:30:00.000Z", 0));
      expect(store.getState().liveEventAt.get("s-1")).toBe("2026-06-15T09:30:00.000Z");

      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...summary, state: "occupied", modifiedAt: "2026-06-08T10:00:00.000Z", lastSeq: 0 },
      });

      expect(store.getState().liveEventAt.has("s-1")).toBe(false);
    });

    it("retracts through a roster listing too, and leaves an alive session's witness alone", () => {
      const store = createSessionStore();
      const other: SessionSummary = { ...summary, sessionId: "s-2" };
      store.getState().applyEvent({ type: "session.list.result", sessions: [summary, other] });
      store.getState().applyEvent(at("2026-06-15T09:30:00.000Z", 0, "s-1"));
      store.getState().applyEvent(at("2026-06-15T09:31:00.000Z", 0, "s-2"));

      store.getState().applyEvent({
        type: "session.list.result",
        sessions: [{ ...summary, state: "dead" }, other],
      });

      expect(store.getState().liveEventAt.has("s-1")).toBe(false);
      expect(store.getState().liveEventAt.get("s-2")).toBe("2026-06-15T09:31:00.000Z");
    });

    /**
     * The limitation this design accepts, pinned so it is a decision rather than a surprise.
     *
     * A genuine event that arrives *ahead* of the lifecycle summary announcing the session is alive
     * is never made a witness, and nothing promotes it later - the repair would be indistinguishable
     * from #206's laundering. The cost is bounded: the row reads the daemon's `modifiedAt`, a real
     * observation, and the next roster message - which carries a `modifiedAt` the daemon advanced for
     * that very event - corrects it.
     */
    it("leaves a witness that arrived before its alive summary unpromoted, and lets the roster repair it", () => {
      const store = createSessionStore();
      const occupied: SessionSummary = { ...summary, state: "occupied", modifiedAt: "2026-06-15T09:10:00.000Z" };
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary: occupied });
      store.getState().applyEvent(at("2026-06-15T09:31:00.000Z", 0));
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...occupied, state: "alive", lastSeq: 0 },
      });

      // Not promoted: the state said `occupied` when it landed, and no later message may overrule it.
      expect(store.getState().liveEventAt.has("s-1")).toBe(false);
      expect(lastActivityAt(store.getState().sessions.get("s-1")!, store.getState().transcripts, store.getState().liveEventAt))
        .toBe("2026-06-15T09:10:00.000Z");

      // The daemon advanced `modified_at` for that same event when it emitted it, so the next roster
      // snapshot carries the answer and the row catches up without any local guesswork.
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...occupied, state: "alive", lastSeq: 0, modifiedAt: "2026-06-15T09:31:00.000Z" },
      });
      expect(lastActivityAt(store.getState().sessions.get("s-1")!, store.getState().transcripts, store.getState().liveEventAt))
        .toBe("2026-06-15T09:31:00.000Z");
    });
  });

  it("appends transcript events ordered and deduped by seq", () => {
    const store = createSessionStore();
    store.getState().applyEvent(ev(0, "a"));
    store.getState().applyEvent(ev(1, "b"));
    store.getState().applyEvent(ev(1, "b-dup")); // duplicate seq ignored
    const transcript = store.getState().transcripts.get("s-1") ?? [];
    expect(transcript.map((e) => e.seq)).toEqual([0, 1]);
  });

  it("orders out-of-order replay by seq", () => {
    const store = createSessionStore();
    store.getState().applyEvent(ev(2, "c"));
    store.getState().applyEvent(ev(0, "a"));
    store.getState().applyEvent(ev(1, "b"));
    const transcript = store.getState().transcripts.get("s-1") ?? [];
    expect(transcript.map((e) => e.seq)).toEqual([0, 1, 2]);
  });

  it("does not auto-select a created session (selection is the controller's job)", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "created",
      summary,
    });
    expect(store.getState().activeSessionId).toBeUndefined();
  });
});

describe("settings persistence", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("persists daemonUrl and restores it in a new store", () => {
    createSessionStore().getState().setDaemonUrl("ws://example:9999");
    expect(createSessionStore().getState().daemonUrl).toBe("ws://example:9999");
  });

  it("persists userId and restores it in a new store", () => {
    createSessionStore().getState().setUserId("alice");
    expect(createSessionStore().getState().userId).toBe("alice");
  });

  it("falls back to defaults when storage is empty", () => {
    const state = createSessionStore().getState();
    expect(state.daemonUrl).toBe("ws://127.0.0.1:7878");
    expect(state.userId).toMatch(/^gui-/);
  });

  it("falls back to defaults on corrupt stored JSON", () => {
    localStorage.setItem("cadre.settings", "{not valid json");
    expect(createSessionStore().getState().daemonUrl).toBe("ws://127.0.0.1:7878");
  });

  /**
   * The layout mode, now that only one of the two can be arrived at.
   *
   * `setLayoutMode` still works, and that is deliberate rather than an oversight:
   * workbench mode is withdrawn from the GUI, not deleted, and the scenarios drive
   * it through exactly this call to keep the retained code exercised.
   *
   * What a *saved* setting can do is the part that changed. An install whose last
   * choice was workbench has no way to leave it once the settings section is gone,
   * so the stored value is not honoured - the same answer an unknown value has
   * always got, for the same reason: a window that enforces nothing, chosen by
   * nobody. This is the assertion that fails if the load path starts trusting
   * storage again.
   *
   * The theme rides along because the override is a fixed key written *after* the
   * spread of everything else: a mistake that reached past its own field would
   * leave the mode right and the rest of the settings gone, which is the failure
   * an assertion about `layoutMode` alone would sit and watch.
   */
  it("defaults the layout mode to buddy and loads no other, whatever was saved", () => {
    expect(createSessionStore().getState().layoutMode).toBe("buddy");

    const store = createSessionStore();
    store.getState().setLayoutMode("workbench");
    expect(store.getState().layoutMode).toBe("workbench");

    for (const saved of ["workbench", "ide"]) {
      localStorage.setItem("cadre.settings", JSON.stringify({ layoutMode: saved, themeId: "warm-refined" }));
      const loaded = createSessionStore().getState();
      expect(loaded.layoutMode).toBe("buddy");
      expect(loaded.themeId).toBe("warm-refined");
    }
  });

  /**
   * The per-session references are window state, not a preference: reopening them
   * is a session switch's job, and a list of files written by one machine has no
   * business waiting in storage for another.
   */
  it("keeps buddy references in memory and does not persist them", () => {
    const store = createSessionStore();
    store.getState().rememberBuddyReferences("s-1", { resources: ["cadre://m/a.ts"], active: "cadre://m/a.ts" });
    expect(store.getState().buddyReferences.get("s-1")).toEqual({
      resources: ["cadre://m/a.ts"],
      active: "cadre://m/a.ts",
    });
    expect(createSessionStore().getState().buddyReferences.size).toBe(0);
  });

  it("does not persist transport mode", () => {
    const store = createSessionStore();
    store.getState().setTransportMode({ mode: "p2p", relayOnly: true });
    expect(store.getState().transportMode).toEqual({ mode: "p2p", relayOnly: true });
    expect(createSessionStore().getState().transportMode).toBeUndefined();
  });
});

describe("relay state", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("selects the active relay account and applies registry events", () => {
    const store = createSessionStore();
    const account = {
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    };
    store.getState().addRelayAccount(account);
    store.getState().ensureContextForAccount(account);
    store.getState().setActiveScope({ contextId: account.relayUrl });
    expect(selectActiveRelayAccount(store.getState())?.userId).toBe("u-1");
    expect(store.getState().contexts.get(account.relayUrl)?.kind).toBe("relay");

    store.getState().setMachines([{ machineId: "m-1", name: "dev-box", online: true, lastSeenAt: new Date().toISOString(), capabilities: [] }]);
    store.getState().applyRegistryEvent({ type: "registry.machine.offline", machineId: "m-1" });
    expect(store.getState().machines.get("m-1")?.online).toBe(false);
    store.getState().applyRegistryEvent({
      type: "registry.machine.online",
      machine: { machineId: "m-2", name: "laptop", online: true, lastSeenAt: new Date().toISOString(), capabilities: [] },
    });
    expect(store.getState().machines.get("m-2")?.online).toBe(true);
  });
});

describe("multi-relay settings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("persists relayAccounts and pinnedWorkspaces across stores", () => {
    const account = {
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
      relayOnly: true,
    };
    const pin = { relayUrl: "https://relay.test", workspaceId: "w-1" };

    const store = createSessionStore();
    store.getState().addRelayAccount(account);
    store.getState().pinWorkspace(pin);

    const restored = createSessionStore();
    expect(restored.getState().relayAccounts).toEqual([account]);
    expect(restored.getState().pinnedWorkspaces).toEqual([pin]);
  });

  it("migrates a legacy relayUser into relayAccounts[0]", () => {
    const legacy = {
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
      relayOnly: true,
    };
    localStorage.setItem("cadre.settings", JSON.stringify({ relayUser: legacy }));

    const store = createSessionStore();

    expect(store.getState().relayAccounts).toEqual([legacy]);
    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect(persisted.relayAccounts).toEqual([legacy]);
    expect(persisted.relayUser).toBeUndefined();
  });
});

describe("context pool + active projection", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("seeds a local context as the default active scope", () => {
    const store = createSessionStore();

    expect(store.getState().active.contextId).toBe("local");
    expect(store.getState().contexts.get("local")?.kind).toBe("local");
    expect(store.getState().connection).toBe("disconnected");
  });

  it("projects the selected relay context into top-level slices", () => {
    const store = createSessionStore();
    const relay = emptyContext("relay", "https://relay.test");
    const org: OrgTree = { workspaces: [] };
    relay.connection = "connected";
    relay.org = org;
    relay.sessions.set(summary.sessionId, summary);

    store.getState().upsertContext(relay);
    store.getState().setActiveScope({ contextId: relay.contextId, workspaceId: "w-1" });

    expect(store.getState().active).toEqual({ contextId: "https://relay.test", workspaceId: "w-1" });
    expect(store.getState().connection).toBe("connected");
    expect(store.getState().org).toBe(org);
    expect(store.getState().sessions).toBe(relay.sessions);
    expect(store.getState().sessions.get("s-1")).toBe(summary);
  });

  it("does not reproject patches to inactive contexts until they become active", () => {
    const store = createSessionStore();
    const relay = emptyContext("relay", "https://relay.test");

    store.getState().upsertContext(relay);
    store.getState().patchContext(relay.contextId, (ctx) => {
      ctx.connection = "connected";
      ctx.sessions.set(summary.sessionId, summary);
    });

    expect(store.getState().active.contextId).toBe("local");
    expect(store.getState().connection).toBe("disconnected");
    expect(store.getState().sessions.has("s-1")).toBe(false);

    store.getState().setActiveScope({ contextId: relay.contextId });
    expect(store.getState().connection).toBe("connected");
    expect(store.getState().sessions.get("s-1")).toBe(summary);
  });

  it("ensureContextForAccount builds the context from the account's identity", () => {
    const store = createSessionStore();
    const account = {
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
      deviceId: "d-1",
    };

    store.getState().ensureContextForAccount(account);

    const context = store.getState().contexts.get(account.relayUrl);
    expect(context?.kind).toBe("relay");
    expect(context?.identity).toMatchObject({ userId: "u-1", publicKey: "pk", secretKey: "sk", deviceId: "d-1" });
  });

  /**
   * "Ensure", not "create": the second call must be a no-op on an existing context.
   *
   * `requireActiveRelayAccount` calls this on the way into **every** relay command, so without the
   * early return each one silently swaps a fresh `emptyContext` in for the live one. What goes
   * with it is not cosmetic: the `accessToken` the login flow put on the identity (the persisted
   * account has no token - it is minted at runtime), and every session, machine, project and
   * transcript the connection has accumulated. The symptom is a re-authentication, or an empty
   * chat list, at whatever moment the user next used a workspace action.
   *
   * Nothing else covered this, in either direction.
   */
  it("ensureContextForAccount leaves a live context alone, tokens and all", () => {
    const store = createSessionStore();
    const account = {
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    };
    store.getState().addRelayAccount(account);
    store.getState().ensureContextForAccount(account);
    // The state a connected relay context holds and the persisted account does not.
    store.getState().patchContext(account.relayUrl, (ctx) => {
      ctx.identity!.accessToken = "tok-1";
      ctx.connection = "connected";
      ctx.sessions.set(summary.sessionId, summary);
    });

    store.getState().ensureContextForAccount(account);

    const after = store.getState().contexts.get(account.relayUrl)!;
    expect(after.identity?.accessToken).toBe("tok-1");
    expect(after.connection).toBe("connected");
    expect(after.sessions.get("s-1")).toBe(summary);
  });
});

describe("mutators target the active context", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("applies project events to their origin context without changing the active local projection", () => {
    const store = createSessionStore();
    const relay = emptyContext("relay", "wss://r");

    store.getState().upsertContext(relay);
    store.getState().applyEvent({ type: "project.list.result", projects: [project] }, relay.contextId);

    expect(store.getState().active.contextId).toBe("local");
    expect(store.getState().projects.size).toBe(0);
    expect(store.getState().contexts.get("local")?.projects.size).toBe(0);
    expect(store.getState().contexts.get(relay.contextId)?.projects.get("p-1")).toBe(project);
  });

  it("projects origin-context projects when that context becomes active", () => {
    const store = createSessionStore();
    const relay = emptyContext("relay", "wss://r");

    store.getState().upsertContext(relay);
    store.getState().applyEvent({ type: "project.list.result", projects: [project] }, relay.contextId);
    store.getState().setActiveScope({ contextId: relay.contextId });

    expect(store.getState().projects.get("p-1")).toBe(project);
  });

  it("applies connection updates to their origin context without changing the active local projection", () => {
    const store = createSessionStore();
    const relay = emptyContext("relay", "wss://r");

    store.getState().upsertContext(relay);
    store.getState().setConnection("connected", undefined, relay.contextId);

    expect(store.getState().connection).toBe("disconnected");
    expect(store.getState().contexts.get(relay.contextId)?.connection).toBe("connected");

    store.getState().setActiveScope({ contextId: relay.contextId });
    expect(store.getState().connection).toBe("connected");
  });

  it("applies session lifecycle events to the active local context", () => {
    const store = createSessionStore();

    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });

    expect(store.getState().sessions.get("s-1")).toBe(summary);
    expect(store.getState().contexts.get("local")?.sessions.get("s-1")).toBe(summary);
  });

  it("sets org on the active relay context and projection", () => {
    const store = createSessionStore();
    const relay = emptyContext("relay", "https://relay.test");
    const org: OrgTree = { workspaces: [] };

    store.getState().upsertContext(relay);
    store.getState().setActiveScope({ contextId: relay.contextId });
    store.getState().setOrgTree(org);

    expect(store.getState().org).toBe(org);
    expect(store.getState().contexts.get(relay.contextId)?.org).toBe(org);
  });

  it("prunes a removed workspace from the active context org", () => {
    const store = createSessionStore();
    const org: OrgTree = {
      workspaces: [
        { workspaceId: "w-1", name: "One", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] },
        { workspaceId: "w-2", name: "Two", role: "member", createdAt: "2026-06-25T00:00:00.000Z", projects: [] },
      ],
    };

    store.getState().setOrgTree(org);
    store.getState().applyOrgEvent({ type: "org", change: "workspace.removed", workspaceId: "w-1" });

    expect(store.getState().org?.workspaces.map((workspace) => workspace.workspaceId)).toEqual(["w-2"]);
    expect(store.getState().contexts.get("local")?.org?.workspaces.map((workspace) => workspace.workspaceId)).toEqual(["w-2"]);
  });
});

describe("theme slice", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("defaults to quiet-editorial / system and exposes setters", () => {
    const store = createSessionStore();
    expect(store.getState().themeId).toBe("quiet-editorial");
    expect(store.getState().themeMode).toBe("system");
    expect(store.getState().availableThemes).toEqual([]);

    store.getState().setAvailableThemes(BUILTIN_THEMES);
    store.getState().setThemeId("warm-refined");
    store.getState().setThemeMode("dark");

    expect(store.getState().availableThemes).toHaveLength(3);
    expect(store.getState().themeId).toBe("warm-refined");
    expect(store.getState().themeMode).toBe("dark");
  });

  it("persists themeId + themeMode across store instances", () => {
    createSessionStore().getState().setThemeId("technical-precision");
    expect(createSessionStore().getState().themeId).toBe("technical-precision");
  });

  it("defaults fonts to DEFAULT_FONTS, sets and persists them", () => {
    const store = createSessionStore();
    expect(store.getState().fonts).toEqual(DEFAULT_FONTS);

    store.getState().setFonts({ display: "Instrument Serif", body: "Figtree", mono: "JetBrains Mono" });
    expect(store.getState().fonts.display).toBe("Instrument Serif");
    expect(createSessionStore().getState().fonts.body).toBe("Figtree");
  });

  it("persists dockLayout across store instances", () => {
    const layout = { grid: { root: "x" }, panels: {} };
    createSessionStore().getState().setDockLayout(layout);
    expect(createSessionStore().getState().dockLayout).toEqual(layout);
  });
});

describe("phase 3a store state", () => {
  it("defaults a display name and persists setName", () => {
    const store = createSessionStore();
    expect(store.getState().name).toBeTypeOf("string");
    expect(store.getState().name.length).toBeGreaterThan(0);
    store.getState().setName("Alice");
    expect(store.getState().name).toBe("Alice");
  });

  it("applies presence events into the presence map", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [{ userId: "u-1", name: "Alice" }, { userId: "u-2", name: "Bob" }],
    });
    expect(store.getState().presence.get("s-1")).toEqual([
      { userId: "u-1", name: "Alice" },
      { userId: "u-2", name: "Bob" },
    ]);
  });
});

describe("phase 3b turn state", () => {
  it("applies a held turn event into the turns map", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "turn",
      sessionId: "s-1",
      holder: { userId: "u-1", name: "Alice" },
      expiresAt: "2026-06-09T00:01:00.000Z",
    });
    expect(store.getState().turns.get("s-1")).toEqual({
      holder: { userId: "u-1", name: "Alice" },
      expiresAt: "2026-06-09T00:01:00.000Z",
    });
  });

  it("clears the holder on a free turn event", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "turn", sessionId: "s-1", holder: { userId: "u-1", name: "Alice" }, expiresAt: "x" });
    store.getState().applyEvent({ type: "turn", sessionId: "s-1", holder: null, expiresAt: null });
    expect(store.getState().turns.get("s-1")).toEqual({ holder: null, expiresAt: null });
  });
});

describe("phase 3d presence roles", () => {
  it("preserves the role on presence viewers", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [
        { userId: "u-1", name: "Alice", role: "owner" },
        { userId: "u-2", name: "Bob", role: "observer" },
      ],
    });
    expect(store.getState().presence.get("s-1")).toEqual([
      { userId: "u-1", name: "Alice", role: "owner" },
      { userId: "u-2", name: "Bob", role: "observer" },
    ]);
  });
});

describe("project + worktree slice", () => {
  it("project.list.result + project.lifecycle populate the projects map", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [project] });
    expect(store.getState().projects.get("p-1")?.name).toBe("cadre");
    const removed = { ...project, name: "removed-not-shown" };
    store.getState().applyEvent({ type: "project.lifecycle", change: "removed", project: removed });
    expect(store.getState().projects.has("p-1")).toBe(false);
  });

  // `project.list` is broadcast to every pooled client, so with two machines online each answers
  // with only its own projects. A wholesale replace left just the last responder's.
  it("keeps other machines' projects when one machine answers project.list", () => {
    const store = createSessionStore();
    const onA = { ...project, projectId: "p-a", machineId: "m-a", name: "on-a" };
    const onB = { ...project, projectId: "p-b", machineId: "m-b", name: "on-b" };

    store.getState().applyEvent({ type: "project.list.result", projects: [onA] });
    store.getState().applyEvent({ type: "project.list.result", projects: [onB] });

    expect([...store.getState().projects.keys()].sort()).toEqual(["p-a", "p-b"]);
  });

  it("replaces a machine's own projects rather than accumulating them", () => {
    const store = createSessionStore();
    const before = { ...project, projectId: "p-old", machineId: "m-a" };
    const after = { ...project, projectId: "p-new", machineId: "m-a" };

    store.getState().applyEvent({ type: "project.list.result", projects: [before] });
    store.getState().applyEvent({ type: "project.list.result", projects: [after] });

    expect([...store.getState().projects.keys()]).toEqual(["p-new"]);
  });

  it("removeMachineProjects drops a departed machine's projects and their worktrees", () => {
    const store = createSessionStore();
    const onA = { ...project, projectId: "p-a", machineId: "m-a" };
    const onB = { ...project, projectId: "p-b", machineId: "m-b" };
    store.getState().applyEvent({ type: "project.list.result", projects: [onA, onB] });

    store.getState().removeMachineProjects("m-a");

    expect([...store.getState().projects.keys()]).toEqual(["p-b"]);
    expect(store.getState().worktrees.has("p-a")).toBe(false);
  });

  it("project.lifecycle:health updates only the health field", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [project] });
    store.getState().applyEvent({ type: "project.lifecycle", change: "health", project: { ...project, health: "unauthenticated" } });
    expect(store.getState().projects.get("p-1")?.health).toBe("unauthenticated");
  });

  it("worktree.list.result + worktree.lifecycle keep worktrees per project", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [worktree] });
    expect(store.getState().worktrees.get("p-1")?.[0].ref).toBe("feat/x");
    const w2 = { ...worktree, worktreeId: "w-2", ref: "feat/y" };
    store.getState().applyEvent({ type: "worktree.lifecycle", change: "created", worktree: w2 });
    expect(store.getState().worktrees.get("p-1")?.map((w) => w.worktreeId).sort()).toEqual(["w-1", "w-2"]);
    store.getState().applyEvent({ type: "worktree.lifecycle", change: "removed", worktree: w2 });
    expect(store.getState().worktrees.get("p-1")?.map((w) => w.worktreeId)).toEqual(["w-1"]);
  });

  it("worktree.status updates the worktreeStatuses map", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [worktree] });
    store.getState().applyEvent({ type: "worktree.status", worktreeId: "w-1", status: { state: "dirty", changedFiles: 3 } });
    expect(store.getState().worktreeStatuses.get("w-1")?.changedFiles).toBe(3);
  });
});

describe("keybindings slice", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("defaults nav shortcuts and persists setKeybindings", () => {
    const store = createSessionStore();
    expect(store.getState().keybindings).toEqual({ navBack: "Alt+ArrowLeft", navForward: "Alt+ArrowRight" });
    store.getState().setKeybindings({ navBack: "Ctrl+[", navForward: "Ctrl+]" });
    expect(createSessionStore().getState().keybindings).toEqual({ navBack: "Ctrl+[", navForward: "Ctrl+]" });
  });
});

describe("lastContextId persistence", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  function persisted(): Record<string, unknown> {
    return JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
  }

  it("is undefined on a fresh store", () => {
    expect(createSessionStore().getState().lastContextId).toBeUndefined();
  });

  it("setActiveScope persists the context id into cadre.settings", () => {
    const store = createSessionStore();
    const account = { relayUrl: "https://relay.test", userId: "u", publicKey: "p", secretKey: "s", displayName: "U" };
    store.getState().addRelayAccount(account);
    store.getState().ensureContextForAccount(account);

    store.getState().setActiveScope({ contextId: account.relayUrl, workspaceId: "w-1" });

    expect(store.getState().lastContextId).toBe(account.relayUrl);
    expect(persisted().lastContextId).toBe(account.relayUrl);
    // Only the context id is persisted; the workspace is re-derived from pins.
    expect(persisted().workspaceId).toBeUndefined();
    expect(createSessionStore().getState().lastContextId).toBe(account.relayUrl);
  });

  it("removeContext of the active context persists the 'local' fallback", () => {
    const store = createSessionStore();
    const account = { relayUrl: "https://relay.test", userId: "u", publicKey: "p", secretKey: "s", displayName: "U" };
    store.getState().addRelayAccount(account);
    store.getState().ensureContextForAccount(account);
    store.getState().setActiveScope({ contextId: account.relayUrl });

    store.getState().removeContext(account.relayUrl);

    expect(store.getState().active.contextId).toBe("local");
    expect(store.getState().lastContextId).toBe("local");
    expect(persisted().lastContextId).toBe("local");
  });

  it("removeContext of a non-active context leaves lastContextId alone", () => {
    const store = createSessionStore();
    const account = { relayUrl: "https://relay.test", userId: "u", publicKey: "p", secretKey: "s", displayName: "U" };
    store.getState().addRelayAccount(account);
    store.getState().ensureContextForAccount(account);
    store.getState().setActiveScope({ contextId: "local" });

    store.getState().removeContext(account.relayUrl);

    expect(store.getState().lastContextId).toBe("local");
  });
});

/**
 * What a patch is allowed to publish.
 *
 * `patchContext` runs for every inbound frame, and what it replaces is what every consumer's memo
 * dependencies see. Two rules hold it in place: a write that changes nothing publishes nothing,
 * and a write that changes one Map publishes one Map.
 */
describe("patch economy", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("does not notify when the transport info is unchanged by value", () => {
    const store = createSessionStore();
    store.getState().setTransportMode({ mode: "direct" });
    let notifications = 0;
    const unsubscribe = store.subscribe(() => { notifications += 1; });
    // A *fresh object of equal value* - which is what all three transports return, on every event.
    store.getState().setTransportMode({ mode: "direct" });
    expect(notifications).toBe(0);
    store.getState().setTransportMode({ mode: "direct", relayOnly: true });
    expect(notifications).toBe(1);
    store.getState().setTransportMode(undefined);
    expect(notifications).toBe(2);
    unsubscribe();
  });

  it("replaces only the map the patch touched", () => {
    const store = createSessionStore();
    const before = store.getState();
    store.getState().applyEvent(ev(0, "hello"));
    const after = store.getState();

    expect(after.transcripts).not.toBe(before.transcripts);
    for (const key of ["sessions", "projects", "worktrees", "worktreeStatuses", "worktreeFiles", "machines", "presence", "turns"] as const) {
      expect(after[key], key).toBe(before[key]);
    }
  });

  /** Copy-on-write, not write-through: the map a previous state published must never move. */
  it("leaves the map a previous state published alone", () => {
    const store = createSessionStore();
    store.getState().applyEvent(ev(0, "a"));
    const published = store.getState().transcripts;
    const publishedEvents = published.get("s-1");

    store.getState().applyEvent(ev(1, "b"));

    expect(published.get("s-1")).toBe(publishedEvents);
    expect(published.get("s-1")).toHaveLength(1);
    expect(store.getState().transcripts.get("s-1")).toHaveLength(2);
  });

  it("still copies a map a patch assigns wholesale", () => {
    const store = createSessionStore();
    const before = store.getState().machines;
    store.getState().setMachines([{ machineId: "m-1", name: "m", online: true, lastSeenAt: "", capabilities: [] }]);
    expect(store.getState().machines).not.toBe(before);
    expect(before.size).toBe(0);
  });
});
