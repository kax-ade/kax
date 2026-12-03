import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PERMISSION_MODES } from "@cadre/protocol";
import type { DaemonEventMsg, OrgTree, ProjectInfo, SessionEventMsg, SessionSummary, WorktreeInfo } from "@cadre/protocol";
import { emptyContext, selectActiveServer } from "./context.js";
import { MAX_DRAFT_TEXT } from "./drafts.js";
import { createSessionStore, DEFAULT_KEYBINDINGS, RECENT_SEARCH_LIMIT } from "./store.js";
import { recallSession } from "./selectionMemory.js";
import { SESSION_SIDEBAR_DEFAULT_WIDTH, SESSION_SIDEBAR_MAX_WIDTH, SESSION_SIDEBAR_MIN_WIDTH } from "./sessionSidebar.js";
import { LOCAL_MACHINE } from "./controller.js";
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
    store.getState().applyHistoryPage("s-1", { events: [], cursor: "c-1", hasMore: true });
    store.getState().applyHistoryPage("s-2", { events: [], cursor: "c-2", hasMore: true });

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
    // The paged-in history went with the live stream, and the other machine's did not. Drop the
    // `ctx.history.delete` and only this pair goes red - which is the point: it was the one map in
    // the loop that had been forgotten, and nothing else here noticed.
    expect(store.getState().history.has("s-1")).toBe(false);
    expect(store.getState().history.has("s-2")).toBe(true);
  });

  /**
   * **What the leaked slice actually did**, rather than only that a key was left behind.
   *
   * A `sessionId` belongs to the transcript, not to the connection, so a machine that drops off the
   * pool and comes back brings its sessions back under the same ids. With the slice still in the
   * store, the first render of the returned session read a `hasMore` no page had reported -- so
   * `SessionPanel` drew "earlier history is above this line" over a transcript nothing had been
   * fetched for, or `Controller.loadOlderHistory` short-circuited on a stale `false` and turned
   * scroll-up paging into a no-op that never sends a frame.
   *
   * Asserted on the flags a returning session would be misled by, not on `has`, because that is
   * the state the reader would have seen.
   */
  it("does not hand a returning session the history its predecessor was paged with", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary] });
    store.getState().applyHistoryPage("s-1", {
      // `seq` counts transcript bytes on this path, not ring positions - see `SessionHistorySlice`.
      events: [ev(4000, "paged in from the file") as SessionEventMsg],
      cursor: "4000:s-1",
      hasMore: true,
    });
    expect(store.getState().history.get("s-1")?.hasMore).toBe(true);

    store.getState().removeMachineSessions("m-1");
    // The machine comes back with the same session, as it does: nothing has paged history for it.
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary] });

    const held = store.getState().history.get("s-1");
    expect(held?.hasMore).toBeUndefined();
    expect(held?.cursor).toBeUndefined();
    expect(held?.events).toBeUndefined();
  });

  /**
   * **The in-flight half of the same leak: a page that lands *after* the machine has gone.**
   *
   * `removeMachineSessions` cannot reach into the future. `Controller.loadOlderHistory` files its
   * pending request under a `requestId` and records no machine, so a `session.history.result`
   * already on the wire when the pool drops the machine still arrives, still correlates, and still
   * calls `applyHistoryPage`. Before the roster guard that resurrected the slice into the map the
   * removal had just emptied - and the same `sessionId` coming back is the *ordinary* case, so the
   * returning session adopted it.
   *
   * Three assertions, because "the key is absent" alone is satisfied by too many implementations:
   *
   * 1. nothing is held for the session, and
   * 2. **nothing published** - the guard returns before any draft is taken, which a write-then-
   *    delete would not, and a publish notifies every mounted selector synchronously; and
   * 3. the session coming back on the next `session.list.result` still holds nothing, which is the
   *    state the reader would actually have seen.
   *
   * Delete the `sessions.has` guard in `applyHistoryPage` and 1 and 3 go red; move it inside the
   * `patchContext` mutator and 2 does.
   */
  it("drops a history page that lands after its machine left the pool", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary] });
    store.getState().removeMachineSessions("m-1");

    let publishes = 0;
    const stop = store.subscribe(() => { publishes += 1; });
    store.getState().applyHistoryPage("s-1", {
      events: [ev(4000, "paged in from the file") as SessionEventMsg],
      cursor: "4000:s-1",
      hasMore: true,
    });
    stop();

    expect(store.getState().history.has("s-1")).toBe(false);
    expect(publishes).toBe(0);

    store.getState().applyEvent({ type: "session.list.result", sessions: [summary] });
    expect(store.getState().history.get("s-1")).toBeUndefined();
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
    const at = (ts: string, seq = 0, sessionId = "s-1", vendorTimestamp?: boolean): SessionEventMsg => ({
      type: "session.event", sessionId, seq, ts, vendorTimestamp, event: { kind: "assistant_text", data: { text: "x" } },
    });

    it("records an event that arrives while the session is alive", () => {
      const store = createSessionStore();
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
      store.getState().applyEvent(at("2026-06-08T10:05:00.000Z"));

      expect(store.getState().liveEventAt.get("s-1")).toBe("2026-06-08T10:05:00.000Z");
    });

    /**
     * The defect this rule was widened for: a mirrored conversation that is live-updating showed the
     * time of its last *user* message, for the whole length of the answer.
     *
     * Nothing else moved the row. The client cannot date a session it is not executing from its own
     * stream, and for a mirror it is usually not attached at all, so the row waited for the next
     * roster push — which in practice is Claude rewriting its `ai-title` after each human turn. Since
     * #463 a tailed line carries the vendor's own instant, so an occupied session's events make
     * exactly the claim `modifiedAt` makes; excluding them was the whole of the bug.
     */
    it("records vendor time for an event that arrives while the session is occupied", () => {
      const store = createSessionStore();
      const mirror: SessionSummary = { ...summary, state: "occupied", modifiedAt: "2026-06-15T09:00:00.000Z" };
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary: mirror });
      store.getState().applyEvent(at("2026-06-15T09:30:00.000Z", 0, "s-1", true));

      expect(store.getState().liveEventAt.get("s-1")).toBe("2026-06-15T09:30:00.000Z");
      // And the row follows it, which is what the sidebar shows.
      expect(lastActivityAt(
        store.getState().sessions.get("s-1")!,
        store.getState().transcripts,
        store.getState().liveEventAt,
      )).toBe("2026-06-15T09:30:00.000Z");
    });

    it("does not record an event for a session nothing is running", () => {
      const store = createSessionStore();
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...summary, state: "dead" },
      });
      store.getState().applyEvent(at("2026-06-15T09:30:00.000Z"));

      expect(store.getState().liveEventAt.has("s-1")).toBe(false);
    });

    /**
     * A mirror's replay: `session.attach` asks from seq 0, so opening one re-delivers the whole
     * transcript. With the state guard widened to `occupied`, the seq is the only thing keeping #206
     * out — and it is enough, because the roster's `lastSeq` already covers every replayed line. A
     * take-over afterwards must not promote any of it either.
     */
    it("does not record an occupied session's first-attach replay, nor a later take-over", () => {
      const store = createSessionStore();
      const mirror: SessionSummary = {
        ...summary, state: "occupied", modifiedAt: "2026-06-15T09:00:00.000Z", lastSeq: 2,
      };
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary: mirror });
      for (const seq of [0, 1, 2]) store.getState().applyEvent(at("2026-06-15T09:29:00.000Z", seq, "s-1", true));
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created", summary: { ...mirror, state: "alive" },
      });

      expect(store.getState().liveEventAt.has("s-1")).toBe(false);
    });

    // An event already held is not new evidence, whatever stamp it is re-delivered with. A reconnect
    // re-attaches from the last seq held, inclusive, so this is ordinary rather than exceptional.
    it("does not record a re-delivered replay of an event it already holds", () => {
      const store = createSessionStore();
      store.getState().applyEvent({
        type: "session.list.result",
        sessions: [{ ...summary, lastSeq: 2 }],
      });
      store.getState().applyEvent(at("2026-06-15T09:20:00.000Z", 3));
      store.getState().applyEvent(at("2026-06-15T09:45:00.000Z", 3));

      expect(store.getState().liveEventAt.get("s-1")).toBe("2026-06-15T09:20:00.000Z");
      expect(store.getState().transcripts.get("s-1")).toHaveLength(1);
    });

    // The same rule on the batch path, which is a separate statement of it and used to be a
    // separate `alive` test: a batch that carried an occupied session's events would otherwise date
    // the row differently from the same events arriving one at a time.
    it("applies the same rule on the batch path", () => {
      const store = createSessionStore();
      store.getState().applyEvent({
        type: "session.list.result",
        sessions: [{ ...summary, state: "occupied", lastSeq: 2 }],
      });
      store.getState().applySessionEvents([
        at("2026-06-15T09:10:00.000Z", 1, "s-1", true),
        at("2026-06-15T09:30:00.000Z", 3, "s-1", true),
        at("2026-06-15T11:00:00.000Z", 4),
      ]);

      expect(store.getState().liveEventAt.get("s-1")).toBe("2026-06-15T09:30:00.000Z");
    });

    /**
     * A first attach to a mirror backfills from `EOF - backfill_bytes`, so its events carry seqs the
     * roster has never seen, and the seq guard cannot help. The tail's own `status` markers (a
     * rewind, a lane change, `spawned`) carry the daemon's clock rather than a vendor stamp, so for
     * an occupied session they must not date the row. Raised by an independent review.
     */
    it("does not record an occupied session's clock-stamped events, even normal messages", () => {
      const store = createSessionStore();
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...summary, state: "occupied", modifiedAt: "2026-06-15T09:00:00.000Z" },
      });
      const kinded = (kind: "status" | "transcript_line", seq: number): DaemonEventMsg => ({
        type: "session.event", sessionId: "s-1", seq, ts: "2026-06-15T12:00:00.000Z",
        event: { kind, data: { phase: "spawned" } },
      });
      store.getState().applyEvent(kinded("status", 0));
      store.getState().applyEvent(at("2026-06-15T12:15:00.000Z", 1));
      store.getState().applySessionEvents([kinded("transcript_line", 2) as SessionEventMsg]);

      expect(store.getState().liveEventAt.has("s-1")).toBe(false);
    });

    // An alive session is one a binding of ours executes, so its clock *is* the event's instant.
    it("still records a status event for an alive session", () => {
      const store = createSessionStore();
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
      store.getState().applyEvent({
        type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-15T12:00:00.000Z",
        event: { kind: "status", data: { phase: "busy" } },
      });

      expect(store.getState().liveEventAt.get("s-1")).toBe("2026-06-15T12:00:00.000Z");
    });

    // The batch path decides the watermark before it inserts, so it has to ask on its own whether
    // the event is already held. A re-delivery carrying a different stamp must not move the row.
    it("does not record a batch re-delivery of an event it already holds", () => {
      const store = createSessionStore();
      store.getState().applyEvent({ type: "session.list.result", sessions: [{ ...summary, lastSeq: 2 }] });
      store.getState().applyEvent(at("2026-06-15T09:20:00.000Z", 3));
      store.getState().applySessionEvents([at("2026-06-15T09:45:00.000Z", 3) as SessionEventMsg]);

      expect(store.getState().liveEventAt.get("s-1")).toBe("2026-06-15T09:20:00.000Z");
    });

    it("uses the first inserted event when a batch repeats a sequence number", () => {
      const store = createSessionStore();
      store.getState().applyEvent({ type: "session.list.result", sessions: [{ ...summary, lastSeq: 2 }] });
      const first = at("2026-06-15T09:20:00.000Z", 3);
      store.getState().applySessionEvents([first, at("2026-06-15T09:45:00.000Z", 3)]);

      expect(store.getState().liveEventAt.get("s-1")).toBe(first.ts);
      expect(store.getState().transcripts.get("s-1")).toEqual([first]);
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
     * back; the `dead` summary arrives afterwards, and relay lag can put those in either order.
     * Nothing else clears this map and transcripts survive a reconnect, so before retraction the
     * mis-recorded stamp was permanent.
     *
     * Corrections away from `alive` may retract the stamp. An `occupied` refresh of a previously
     * occupied session keeps the watermark because it was qualified by vendor time.
     */
    it("retracts a watermark when a later roster snapshot says the session is gone", () => {
      const store = createSessionStore();
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...summary, state: "alive", modifiedAt: "2026-06-08T10:00:00.000Z", lastSeq: -1 },
      });
      store.getState().applyEvent(at("2026-06-15T09:30:00.000Z", 0));
      expect(store.getState().liveEventAt.get("s-1")).toBe("2026-06-15T09:30:00.000Z");

      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...summary, state: "dead", modifiedAt: "2026-06-08T10:00:00.000Z", lastSeq: 0 },
      });

      expect(store.getState().liveEventAt.has("s-1")).toBe(false);
    });

    it("keeps a vendor witness across occupied roster refreshes", () => {
      const store = createSessionStore();
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...summary, state: "occupied", modifiedAt: "2026-06-08T10:00:00.000Z", lastSeq: -1 },
      });
      store.getState().applyEvent(at("2026-06-15T09:30:00.000Z", 0, "s-1", true));

      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...summary, state: "occupied", modifiedAt: "2026-06-08T10:00:00.000Z", lastSeq: 0 },
      });

      expect(store.getState().liveEventAt.get("s-1")).toBe("2026-06-15T09:30:00.000Z");
    });

    it("retracts an alive witness when the roster corrects the session to occupied", () => {
      const store = createSessionStore();
      store.getState().applyEvent({ type: "session.list.result", sessions: [summary] });
      store.getState().applyEvent(at("2026-06-15T09:30:00.000Z", 0));
      expect(store.getState().liveEventAt.has("s-1")).toBe(true);

      store.getState().applyEvent({
        type: "session.list.result", sessions: [{ ...summary, state: "occupied", lastSeq: 0 }],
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
     * A genuine event that arrives *ahead* of the lifecycle summary announcing that the session
     * started is never made a witness, and nothing promotes it later - the repair would be
     * indistinguishable from #206's laundering. The cost is bounded: the row reads the daemon's
     * `modifiedAt`, a real observation, and the next roster message - which carries a `modifiedAt`
     * the daemon advanced for that very event - corrects it.
     */
    it("leaves a witness that arrived before its live summary unpromoted, and lets the roster repair it", () => {
      const store = createSessionStore();
      const gone: SessionSummary = { ...summary, state: "dead", modifiedAt: "2026-06-15T09:10:00.000Z" };
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary: gone });
      store.getState().applyEvent(at("2026-06-15T09:31:00.000Z", 0));
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...gone, state: "occupied", lastSeq: 0 },
      });

      // Not promoted: the roster said `dead` when it landed, and no later message may overrule it.
      expect(store.getState().liveEventAt.has("s-1")).toBe(false);
      expect(lastActivityAt(store.getState().sessions.get("s-1")!, store.getState().transcripts, store.getState().liveEventAt))
        .toBe("2026-06-15T09:10:00.000Z");

      // The daemon advanced `modified_at` for that same event when it emitted it, so the next roster
      // snapshot carries the answer and the row catches up without any local guesswork.
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...gone, state: "occupied", lastSeq: 0, modifiedAt: "2026-06-15T09:31:00.000Z" },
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
    expect(state.userId).toMatch(/^local-/);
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

  it("selects the active relay server and applies registry events", () => {
    const store = createSessionStore();
    const server = {
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    };
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().setActiveScope({ contextId: server.serverId });
    expect(selectActiveServer(store.getState())?.userId).toBe("u-1");
    expect(store.getState().contexts.get(server.serverId)?.kind).toBe("relay");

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

/**
 * A `localStorage` the test owns outright, so that "was storage written?" is answerable.
 *
 * **Spying on the ambient one is not portable, and the two runtimes disagree.** Under Node 22 (CI)
 * `globalThis.localStorage` is absent, so `vitest.setup.ts` leaves jsdom's own - a `Proxy`-wrapped
 * `Storage` whose `defineProperty` trap treats a definition as a *stored key*, which is what a spy
 * installs, so neither the instance nor `Storage.prototype` records the call. Under Node 26 (local)
 * the global is a warning accessor that reads as `undefined`, so the setup file substitutes a plain
 * object literal, which inherits from nothing and defeats a `Storage.prototype` spy instead.
 *
 * So each target works in exactly one runtime, and a test picking either passes locally and fails on
 * CI or the reverse. That is how these three shipped red: two failed on CI, and the one asserting
 * that storage is *not* touched passed everywhere for the wrong reason.
 *
 * Replacing the global sidesteps the question - `loadSettings`/`saveSettings` look `localStorage` up
 * by name on every call, so they reach this object whatever the runtime would otherwise provide.
 */
function recordedStorage(seed: Record<string, string> = {}) {
  const data: Record<string, string> = { ...seed };
  const setItem = vi.fn((key: string, value: string) => { data[key] = value; });
  const storage = {
    setItem,
    getItem: (key: string) => data[key] ?? null,
    removeItem: (key: string) => { delete data[key]; },
    clear: () => { for (const key of Object.keys(data)) delete data[key]; },
    key: (index: number) => Object.keys(data)[index] ?? null,
    get length() { return Object.keys(data).length; },
  } as unknown as Storage;
  // `defineProperty`, not assignment: under Node 26 the global is an accessor with no setter, and a
  // plain write would be swallowed - leaving the test measuring the runtime's storage after all.
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  return {
    setItem,
    restore: () => {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    },
  };
}

describe("multi-relay settings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("persists servers and pinnedWorkspaces across stores", () => {
    const server = {
      serverId: "https://relay.test#u-1",
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
      relayOnly: true,
    };
    const pin = { serverId: server.serverId, workspaceId: "w-1" };

    const store = createSessionStore();
    store.getState().addServer(server);
    store.getState().pinWorkspace(pin);

    const restored = createSessionStore();
    expect(restored.getState().servers).toEqual([server]);
    expect(restored.getState().pinnedWorkspaces).toEqual([pin]);
  });

  /**
   * Signing in at a second address for an account already here **updates** its row.
   *
   * This is the forward half of §1.2, and the load-time collapse is the backward half: without
   * this, every sign-in at the other URL would write a second row, and the collapse would have to
   * keep undoing it. `deriveServerId` keys on `relayUrl + userId`, so the incoming row arrives with
   * a *different* id and the stored one has to win -- it is what the pins and `lastContextId` point
   * at, and honouring the incoming id would orphan every workspace that account had pinned.
   */
  it("updates the existing row when the same account arrives at another url", () => {
    const upk = "L5umaE06hNRWxlIoSon0AKo95XIf4oQP/jCrLJk8jnI=";
    const first = {
      serverId: "http://localhost:3000#u-1",
      relayUrl: "http://localhost:3000",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Ada",
      recoveryPublicKey: upk,
      usk: "root",
    };

    const store = createSessionStore();
    store.getState().addServer(first);
    store.getState().pinWorkspace({ serverId: first.serverId, workspaceId: "w-1" });
    store.getState().addServer({
      ...first,
      serverId: "http://localhost:8880#u-1",
      relayUrl: "http://localhost:8880",
    });

    const { servers, pinnedWorkspaces } = store.getState();
    expect(servers).toHaveLength(1);
    expect(servers[0]?.serverId).toBe("http://localhost:3000#u-1");
    // The address just used is what the row now records -- it is the one that answered.
    expect(servers[0]?.relayUrl).toBe("http://localhost:8880");
    // And the pin is untouched, which is the whole reason the stored id is kept.
    expect(pinnedWorkspaces).toEqual([{ serverId: "http://localhost:3000#u-1", workspaceId: "w-1" }]);
  });

  /**
   * A merge must not blank a root the stored row has.
   *
   * The cross-URL clause opened this: a sign-in at a second address can legitimately reach the
   * recovery-code prompt and be dismissed, arriving with no `usk`, and a plain spread would replace
   * a working root with nothing. Not a token to re-fetch -- the account root, whose only copy on
   * this machine was that field.
   */
  it("keeps the stored root when the incoming row has none", () => {
    const upk = "L5umaE06hNRWxlIoSon0AKo95XIf4oQP/jCrLJk8jnI=";
    const stored = {
      serverId: "http://localhost:3000#u-1",
      relayUrl: "http://localhost:3000",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Ada",
      recoveryPublicKey: upk,
      usk: "root",
      recoverySecretKey: "root",
    };

    const store = createSessionStore();
    store.getState().addServer(stored);
    store.getState().addServer({
      ...stored,
      serverId: "http://localhost:8880#u-1",
      relayUrl: "http://localhost:8880",
      usk: undefined,
      recoverySecretKey: undefined,
    });

    expect(store.getState().servers).toHaveLength(1);
    expect(store.getState().servers[0]?.usk).toBe("root");
  });

  /*
   * And it *must* blank it when the keys disagree, which is the other half of the same rule. A
   * stored root under a superseded `recoveryPublicKey` is stale -- `dropAStaleInheritedRoot`
   * discards it upstream for that reason, and preserving it here would put it straight back, giving
   * the account a root that opens none of its archives while every local check reports success.
   */
  it("drops the stored root when the account's recovery key has changed", () => {
    const stored = {
      serverId: "https://relay.test#u-1",
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Ada",
      recoveryPublicKey: "L5umaE06hNRWxlIoSon0AKo95XIf4oQP/jCrLJk8jnI=",
      usk: "old-root",
      recoverySecretKey: "old-root",
    };

    const store = createSessionStore();
    store.getState().addServer(stored);
    store.getState().addServer({
      ...stored,
      recoveryPublicKey: "5dc35fmmk4uBIQAfDTw2u4FkTvQrd20HV5oGbEslO4c=",
      usk: undefined,
      recoverySecretKey: undefined,
    });

    expect(store.getState().servers).toHaveLength(1);
    expect(store.getState().servers[0]?.usk).toBeUndefined();
  });

  /*
   * A refresh token is replaceable, and blanking one is still not free: the route that just ran may
   * not have supplied one, and losing the stored one costs a re-authentication prompt at some later
   * moment for nothing gained. Raised in review beside the root, on the weaker rule that an absent
   * incoming field never overwrites a stored one.
   */
  it("keeps the stored refresh token when the incoming row has none", () => {
    const upk = "L5umaE06hNRWxlIoSon0AKo95XIf4oQP/jCrLJk8jnI=";
    const stored = {
      serverId: "http://localhost:3000#u-1",
      relayUrl: "http://localhost:3000",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Ada",
      recoveryPublicKey: upk,
      refreshToken: "rt",
    };

    const store = createSessionStore();
    store.getState().addServer(stored);
    store.getState().addServer({
      ...stored,
      serverId: "http://localhost:8880#u-1",
      relayUrl: "http://localhost:8880",
      refreshToken: undefined,
    });

    expect(store.getState().servers[0]?.refreshToken).toBe("rt");
  });

  // But a *fresh* one replaces it. Preserving on presence rather than on absence would pin the row
  // to the first token it ever saw, which is the opposite failure and a slower one to notice.
  it("takes a newer refresh token over the stored one", () => {
    const upk = "L5umaE06hNRWxlIoSon0AKo95XIf4oQP/jCrLJk8jnI=";
    const stored = {
      serverId: "https://relay.test#u-1",
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Ada",
      recoveryPublicKey: upk,
      refreshToken: "old",
    };

    const store = createSessionStore();
    store.getState().addServer(stored);
    store.getState().addServer({ ...stored, refreshToken: "new" });

    expect(store.getState().servers[0]?.refreshToken).toBe("new");
  });

  /**
   * The collapse has to reach the list a **packaged desktop** actually runs on.
   *
   * `resolveCredentials` reads `~/.cadre` and `createSessionStore`'s `servers` option overrides the
   * settings copy wholesale, so a collapse applied only inside `loadSettings` would fix the one
   * path where this bug is least likely to be seen -- and the machine store keys accounts on
   * `(relayUrl, userId)` too, so it holds the duplicate pair and re-materialises it every launch.
   */
  it("collapses the injected server list, not only the stored one", () => {
    const upk = "L5umaE06hNRWxlIoSon0AKo95XIf4oQP/jCrLJk8jnI=";
    const base = {
      userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Ada", recoveryPublicKey: upk,
    };
    localStorage.setItem("cadre.settings", JSON.stringify({
      pinnedWorkspaces: [{ serverId: "http://localhost:8880#u-1", workspaceId: "w-1" }],
      lastContextId: "http://localhost:8880#u-1",
    }));

    const store = createSessionStore({
      servers: [
        { ...base, serverId: "http://localhost:8880#u-1", relayUrl: "http://localhost:8880" },
        { ...base, serverId: "http://localhost:3000#u-1", relayUrl: "http://localhost:3000", usk: "root" },
      ],
    });

    const state = store.getState();
    expect(state.servers).toHaveLength(1);
    expect(state.servers[0]?.usk).toBe("root");
    // The pin and the restored context, which came from the settings blob rather than from the
    // injected list, still have to move with the row that was dropped.
    expect(state.pinnedWorkspaces).toEqual([{ serverId: "http://localhost:8880#u-1", workspaceId: "w-1" }]);
    expect(state.lastContextId).toBe("http://localhost:8880#u-1");
  });

  // A second *person* on the same relay is not the same account and still lands beside the first.
  // The cross-URL clause must not widen into "anything with a recovery key I have seen".
  it("still adds a second identity on one relay as its own row", () => {
    const store = createSessionStore();
    const base = {
      relayUrl: "https://relay.test",
      publicKey: "pk",
      secretKey: "sk",
      recoveryPublicKey: "L5umaE06hNRWxlIoSon0AKo95XIf4oQP/jCrLJk8jnI=",
    };
    store.getState().addServer({ ...base, serverId: "https://relay.test#u-1", userId: "u-1", displayName: "Ada" });
    store.getState().addServer({ ...base, serverId: "https://relay.test#u-2", userId: "u-2", displayName: "Bob" });

    expect(store.getState().servers).toHaveLength(2);
  });

  /**
   * The repair path for the pins that already exist.
   *
   * A pin is the rail's offline fallback and used to be two ids, so a disconnected rail named every
   * workspace by its cuid and drew a column of identical "CM" bubbles. Writing the name down is
   * only half a fix: nothing else in the client ever revisits a pin, so a pin written before this
   * existed would stay nameless forever unless the roster teaches it.
   */
  it("teaches an existing nameless pin its name when a roster arrives, and persists it", () => {
    const server = {
      serverId: "https://relay.test#u-1",
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    };
    const store = createSessionStore();
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().pinWorkspace({ serverId: server.serverId, workspaceId: "w-1" });

    store.getState().setOrgTree({
      workspaces: [{
        workspaceId: "w-1",
        name: "test2",
        role: "owner",
        createdAt: "2026-08-25T00:00:00.000Z",
        projects: [],
      }],
    }, server.serverId);

    expect(store.getState().pinnedWorkspaces)
      .toEqual([{ serverId: server.serverId, workspaceId: "w-1", name: "test2" }]);
    // Survives the window, which is the point: the name is wanted on a boot with no connection.
    expect(createSessionStore().getState().pinnedWorkspaces)
      .toEqual([{ serverId: server.serverId, workspaceId: "w-1", name: "test2" }]);
  });

  /**
   * An upsert that fires on a no-op is a publish nobody asked for: `pinWorkspace` runs from a
   * render path, and rebuilding the array unconditionally would notify every subscriber and rewrite
   * settings.json each time. Re-pinning the same pin must be silent, and re-pinning with a name
   * must not be.
   */
  it("publishes nothing when a pin is re-pinned unchanged", () => {
    const server = {
      serverId: "https://relay.test#u-1",
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    };
    const store = createSessionStore();
    store.getState().addServer(server);
    store.getState().pinWorkspace({ serverId: server.serverId, workspaceId: "w-1", name: "test2" });

    const publishes = vi.fn();
    const unsubscribe = store.subscribe(publishes);
    store.getState().pinWorkspace({ serverId: server.serverId, workspaceId: "w-1", name: "test2" });
    // A caller with no name to offer must not blank the one the roster taught, either.
    store.getState().pinWorkspace({ serverId: server.serverId, workspaceId: "w-1" });
    expect(publishes).not.toHaveBeenCalled();

    store.getState().pinWorkspace({ serverId: server.serverId, workspaceId: "w-1", name: "test2 renamed" });
    expect(publishes).toHaveBeenCalled();
    unsubscribe();

    expect(store.getState().pinnedWorkspaces)
      .toEqual([{ serverId: server.serverId, workspaceId: "w-1", name: "test2 renamed" }]);
  });

  /**
   * The other half of the same problem: a caller that pins without a name, on a server whose roster
   * is already loaded. `registry.tsx` does exactly this, and before the lookup below the pin took no
   * name at all - so the repair pass, which had already run, never came back for it.
   */
  it("fills a missing pin name from the roster already in hand", () => {
    const server = {
      serverId: "https://relay.test#u-1",
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    };
    const store = createSessionStore();
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().setOrgTree({
      workspaces: [{
        workspaceId: "w-1",
        name: "test2",
        role: "owner",
        createdAt: "2026-08-25T00:00:00.000Z",
        projects: [],
      }],
    }, server.serverId);

    store.getState().pinWorkspace({ serverId: server.serverId, workspaceId: "w-1" });

    expect(store.getState().pinnedWorkspaces)
      .toEqual([{ serverId: server.serverId, workspaceId: "w-1", name: "test2" }]);
  });

  /**
   * A roster that is short is not a departure. Only `forgetServer` unpins, so a workspace the tree
   * does not mention keeps both its pin and the last name it was known by.
   */
  it("leaves a pin the roster does not mention alone", () => {
    const server = {
      serverId: "https://relay.test#u-1",
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    };
    const store = createSessionStore();
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().pinWorkspace({ serverId: server.serverId, workspaceId: "w-1", name: "test2" });

    store.getState().setOrgTree({ workspaces: [] }, server.serverId);

    expect(store.getState().pinnedWorkspaces)
      .toEqual([{ serverId: server.serverId, workspaceId: "w-1", name: "test2" }]);
  });

  it("migrates a legacy relayUser into servers[0]", () => {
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

    // The upgraded row carries the derived `serverId`, which is what a context is keyed by now.
    const migrated = { ...legacy, serverId: "https://relay.test#u-1" };
    expect(store.getState().servers).toEqual([migrated]);
    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect(persisted.servers).toEqual([migrated]);
    expect(persisted.relayUser).toBeUndefined();
  });

  /**
   * The #194-era blob: the list under `relayAccounts`, its rows keyed by `accountId`. There is no
   * account any more - the local workspace needs no identity at all - so the key becomes `servers`
   * and the field `serverId`. The *value* carries over untouched, because an `accountId` was already
   * `relayUrl#userId`, which is what `deriveServerId` still mints; a re-derivation here would be a
   * no-op today and a silent data loss the moment the backend issues opaque ids.
   *
   * Both pin shapes appear in one blob because they can: an install could hold pins written before
   * and after #194. The `accountId`-keyed pin carries over as-is, the older `relayUrl`-keyed one is
   * rewritten to the id of the row on that relay.
   */
  it("migrates relayAccounts into servers, keeping ids and both pin shapes", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      relayAccounts: [
        // Two identities on one server, which is the case #194 introduced the id for.
        { accountId: "https://relay.test#u-1", relayUrl: "https://relay.test", userId: "u-1", publicKey: "pk1", secretKey: "sk1", displayName: "Yihao" },
        { accountId: "https://relay.test#u-2", relayUrl: "https://relay.test", userId: "u-2", publicKey: "pk2", secretKey: "sk2", displayName: "Yihao (review)" },
        { accountId: "https://other.test#u-3", relayUrl: "https://other.test", userId: "u-3", publicKey: "pk3", secretKey: "sk3", displayName: "Ada" },
      ],
      pinnedWorkspaces: [
        { accountId: "https://relay.test#u-2", workspaceId: "w-2" },
        { relayUrl: "https://other.test", workspaceId: "w-3" },
      ],
      lastContextId: "https://relay.test#u-2",
    }));

    const state = createSessionStore().getState();

    expect(state.servers).toEqual([
      { serverId: "https://relay.test#u-1", relayUrl: "https://relay.test", userId: "u-1", publicKey: "pk1", secretKey: "sk1", displayName: "Yihao" },
      { serverId: "https://relay.test#u-2", relayUrl: "https://relay.test", userId: "u-2", publicKey: "pk2", secretKey: "sk2", displayName: "Yihao (review)" },
      { serverId: "https://other.test#u-3", relayUrl: "https://other.test", userId: "u-3", publicKey: "pk3", secretKey: "sk3", displayName: "Ada" },
    ]);
    expect(state.pinnedWorkspaces).toEqual([
      { serverId: "https://relay.test#u-2", workspaceId: "w-2" },
      { serverId: "https://other.test#u-3", workspaceId: "w-3" },
    ]);
    // An `accountId` *is* a context id, so this one needed no translation to keep resolving.
    expect(state.lastContextId).toBe("https://relay.test#u-2");

    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect(persisted.servers).toEqual(state.servers);
    // Retired, not left beside `servers`: two lists in storage is one that gets read and one that
    // silently rots, and the next join would write only to the new one.
    expect(persisted.relayAccounts).toBeUndefined();
  });

  /**
   * The state this machine is actually in, and the reason the empty case is not a shortcut: an
   * install that has never joined a server still has `"relayAccounts":[]`. Nothing moves, but the
   * key has to go, or every later boot re-reads a name this version does not write.
   */
  it("retires an empty relayAccounts list", () => {
    const { setItem, restore } = recordedStorage({
      "cadre.settings": JSON.stringify({ relayAccounts: [], pinnedWorkspaces: [] }),
    });
    try {
      const state = createSessionStore().getState();

      expect(state.servers).toEqual([]);
      expect(setItem).toHaveBeenCalledTimes(1);
      const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
      expect(persisted.relayAccounts).toBeUndefined();
      expect(persisted.servers).toEqual([]);
    } finally {
      restore();
    }
  });

  /**
   * A blob holding **both** keys, which no version of this app writes: `saveSettings` replaces the
   * whole file and each version writes only its own name for the list, so this is hand-edited
   * storage or the residue of some future partial writer.
   *
   * It merges rather than picking a winner. `servers` is newer and goes first, but a membership only
   * the old key knows about carries a secret key that exists nowhere else, and dropping it to honour
   * a key that never mentioned it would lock the user out of that server with no way back. The rows
   * are matched by identity - relay plus user, `addServer`'s own rule - so a membership named under
   * both keys stays one row, under the newer key's id.
   */
  it("merges a stale relayAccounts list into servers instead of dropping it", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      servers: [
        { serverId: "opaque-new", relayUrl: "https://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Yihao" },
      ],
      relayAccounts: [
        // The same membership under its old name: one row, and the id `servers` gave it.
        { accountId: "https://relay.test#u-1", relayUrl: "https://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Yihao" },
        { accountId: "https://stale.test#u-9", relayUrl: "https://stale.test", userId: "u-9", publicKey: "pk9", secretKey: "sk9", displayName: "Stale" },
      ],
      pinnedWorkspaces: [{ accountId: "https://stale.test#u-9", workspaceId: "w-9" }],
    }));

    const state = createSessionStore().getState();

    expect(state.servers.map((server) => server.serverId)).toEqual(["opaque-new", "https://stale.test#u-9"]);
    expect(state.pinnedWorkspaces).toEqual([{ serverId: "https://stale.test#u-9", workspaceId: "w-9" }]);
    // And the key goes, so the next boot has one list to read rather than two.
    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect(persisted.relayAccounts).toBeUndefined();
  });

  /**
   * The upgrade every install that predates #194 arrives with: servers keyed by nothing, pins
   * naming a `relayUrl`, and a `lastContextId` that *is* a relay url. All three have to land on the
   * same derived server id, or a restart puts the user somewhere they have never been - a pin with
   * no group in the rail, and a boot that falls back to the local daemon.
   */
  it("migrates legacy servers, pins and lastContextId onto derived server ids", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      servers: [
        { relayUrl: "https://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Yihao" },
        { relayUrl: "https://other.test", userId: "u-2", publicKey: "pk2", secretKey: "sk2", displayName: "Ada" },
      ],
      pinnedWorkspaces: [
        { relayUrl: "https://relay.test", workspaceId: "w-1" },
        { relayUrl: "https://other.test", workspaceId: "w-2" },
      ],
      lastContextId: "https://other.test",
    }));

    const state = createSessionStore().getState();

    expect(state.servers.map((server) => server.serverId))
      .toEqual(["https://relay.test#u-1", "https://other.test#u-2"]);
    expect(state.pinnedWorkspaces).toEqual([
      { serverId: "https://relay.test#u-1", workspaceId: "w-1" },
      { serverId: "https://other.test#u-2", workspaceId: "w-2" },
    ]);
    expect(state.lastContextId).toBe("https://other.test#u-2");

    // Written back, so the next load is not a second migration of the same blob.
    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as {
      servers: { serverId: string }[];
      pinnedWorkspaces: unknown[];
      lastContextId: string;
    };
    expect(persisted.servers.map((server) => server.serverId))
      .toEqual(["https://relay.test#u-1", "https://other.test#u-2"]);
    expect(persisted.pinnedWorkspaces).toEqual([
      { serverId: "https://relay.test#u-1", workspaceId: "w-1" },
      { serverId: "https://other.test#u-2", workspaceId: "w-2" },
    ]);
    expect(persisted.lastContextId).toBe("https://other.test#u-2");
  });

  /**
   * The fifth upgrade, and §1.2 of the multi-machine identity design: one account reached at two
   * addresses is one account.
   *
   * The exact blob a real machine was found holding -- a vite dev port and the gateway in front of
   * the same services, same `userId`, same `recoveryPublicKey`, and the second row holding no root.
   * `deriveServerId` keys on `relayUrl + userId`, so the URL difference alone had manufactured two
   * local accounts, two contexts and two transcript pools, only one of which could open anything.
   */
  it("collapses one account reached at two urls, moving its pins and last context", () => {
    const upk = "L5umaE06hNRWxlIoSon0AKo95XIf4oQP/jCrLJk8jnI=";
    localStorage.setItem("cadre.settings", JSON.stringify({
      servers: [
        // Rootless first, deliberately: the survivor has to be chosen by *which one holds the root*
        // rather than by list order, or the collapse would keep the half-identity.
        {
          serverId: "http://localhost:8880#u-1", relayUrl: "http://localhost:8880", userId: "u-1",
          publicKey: "pk", secretKey: "sk", displayName: "Ada", recoveryPublicKey: upk,
        },
        {
          serverId: "http://localhost:3000#u-1", relayUrl: "http://localhost:3000", userId: "u-1",
          publicKey: "pk", secretKey: "sk", displayName: "Ada", recoveryPublicKey: upk,
          usk: "root", recoverySecretKey: "root",
        },
      ],
      pinnedWorkspaces: [{ serverId: "http://localhost:8880#u-1", workspaceId: "w-1", name: "Design" }],
      lastContextId: "http://localhost:8880#u-1",
    }));

    const state = createSessionStore().getState();

    expect(state.servers).toHaveLength(1);
    expect(state.servers[0]?.usk).toBe("root");
    // The *first* row's id survives, so the pin already filed under it never had to move.
    expect(state.servers[0]?.serverId).toBe("http://localhost:8880#u-1");
    expect(state.pinnedWorkspaces).toEqual([
      { serverId: "http://localhost:8880#u-1", workspaceId: "w-1", name: "Design" },
    ]);
    expect(state.lastContextId).toBe("http://localhost:8880#u-1");

    // Written back, or every boot would re-collapse the same blob and the duplicate would keep
    // reappearing in whatever else still reads storage directly.
    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as {
      servers: { serverId: string; usk?: string }[];
    };
    expect(persisted.servers).toHaveLength(1);
    expect(persisted.servers[0]?.usk).toBe("root");
  });

  // Two genuinely different accounts on two relays must not be folded together, whatever else they
  // share. `sameAccount` needs a matching recovery key precisely so that a relay cannot claim
  // another's `userId` and be handed its row.
  it("keeps two accounts that share a user id but not a recovery key", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      servers: [
        {
          serverId: "https://a.test#u-1", relayUrl: "https://a.test", userId: "u-1",
          publicKey: "pk", secretKey: "sk", displayName: "Ada",
          recoveryPublicKey: "L5umaE06hNRWxlIoSon0AKo95XIf4oQP/jCrLJk8jnI=",
        },
        {
          serverId: "https://b.test#u-1", relayUrl: "https://b.test", userId: "u-1",
          publicKey: "pk", secretKey: "sk", displayName: "Ada",
          recoveryPublicKey: "5dc35fmmk4uBIQAfDTw2u4FkTvQrd20HV5oGbEslO4c=",
        },
      ],
    }));

    expect(createSessionStore().getState().servers).toHaveLength(2);
  });

  // Dropped rather than kept pointing at nothing - the same "treat as absent" rule `bootConnect`
  // applies to a `lastContextId` whose server is gone. A pin the rail cannot group is a workspace
  // nobody can reach and nobody can unpin.
  it("drops a legacy pin whose relay has no server", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      servers: [
        { relayUrl: "https://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Yihao" },
      ],
      pinnedWorkspaces: [
        { relayUrl: "https://relay.test", workspaceId: "w-1" },
        { relayUrl: "https://signed-out.test", workspaceId: "w-9" },
      ],
      lastContextId: "https://signed-out.test",
    }));

    const state = createSessionStore().getState();

    expect(state.pinnedWorkspaces).toEqual([{ serverId: "https://relay.test#u-1", workspaceId: "w-1" }]);
    // Left as it was: unresolvable, and `bootConnect` already treats an unmatched id as absent.
    expect(state.lastContextId).toBe("https://signed-out.test");
  });

  /*
   * A blob this version wrote: nothing to upgrade, and **nothing written**.
   *
   * Spied rather than compared, because comparing the JSON cannot see the difference: a rewrite of
   * the same settings produces an equal blob, so an unconditional `saveSettings` would pass a
   * content assertion. The `upgraded` guard exists to keep the derived ids and rewritten pins from
   * being re-derived on every launch, and the only observable it has is that storage is not touched.
   */
  it("leaves an already-migrated blob untouched", () => {
    const settings = {
      servers: [
        { serverId: "acct-opaque", relayUrl: "https://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Yihao" },
      ],
      pinnedWorkspaces: [{ serverId: "acct-opaque", workspaceId: "w-1" }],
      lastContextId: "acct-opaque",
      // What this version writes (#944). A blob without it predates #944, and is written back once
      // with its upgrade moment -- see `store.config.test.ts`.
      localKeptFolders: [],
    };
    // Seeded through the fixture rather than written, so the store's writes are the only ones counted.
    const { setItem, restore } = recordedStorage({ "cadre.settings": JSON.stringify(settings) });
    try {
      const state = createSessionStore().getState();

      // The stored id is preserved verbatim, not re-derived: it is opaque, and the backend will hand
      // out ids that `deriveServerId` would never produce.
      expect(state.servers).toEqual(settings.servers);
      expect(state.pinnedWorkspaces).toEqual(settings.pinnedWorkspaces);
      expect(state.lastContextId).toBe("acct-opaque");
      expect(JSON.parse(localStorage.getItem("cadre.settings") ?? "{}")).toEqual(settings);
      expect(setItem).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  // And the other side of the guard: a blob that *did* need upgrading is written back, so the derived
  // ids outlive this launch rather than being re-derived on the next one.
  it("writes back a blob it upgraded", () => {
    const { setItem, restore } = recordedStorage({
      "cadre.settings": JSON.stringify({
        servers: [
          { relayUrl: "https://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Yihao" },
        ],
        pinnedWorkspaces: [],
      }),
    });
    try {
      createSessionStore();

      expect(setItem).toHaveBeenCalledTimes(1);
      const written = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as { servers: { serverId: string }[] };
      expect(written.servers[0]?.serverId).toBe("https://relay.test#u-1");
    } finally {
      restore();
    }
  });

  /**
   * Signing in again as someone you already are: an update, not a new server. It has to keep the
   * **stored** id, because that id is what the pins and `lastContextId` point at - honouring the
   * incoming one would leave the row intact and every pinned workspace orphaned.
   */
  it("addServer replaces the same user on the same relay, keeping the stored id", () => {
    const store = createSessionStore();
    const stored = {
      serverId: "acct-opaque",
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    };
    store.getState().addServer(stored);
    store.getState().pinWorkspace({ serverId: stored.serverId, workspaceId: "w-1" });

    // A re-sign-in: same person, same relay, fresh keys, and an id derived rather than remembered.
    store.getState().addServer({
      ...stored,
      serverId: "https://relay.test#u-1",
      publicKey: "pk-2",
      secretKey: "sk-2",
      displayName: "Yihao Yang",
    });

    expect(store.getState().servers).toEqual([
      { ...stored, publicKey: "pk-2", secretKey: "sk-2", displayName: "Yihao Yang" },
    ]);
    expect(store.getState().pinnedWorkspaces).toEqual([{ serverId: "acct-opaque", workspaceId: "w-1" }]);
  });

  /**
   * When the id and the identity name *different* stored rows, the identity wins.
   *
   * They cannot disagree while every id comes from `deriveServerId` - the relay/user pair *is* the
   * id - so this is about the ids the relay will hand out. Resolving by id first would overwrite the
   * row for `u-1`, and every workspace `u-1` had pinned, with `u-2`'s keys and name, while `u-2`'s own
   * row sat untouched beside it: one identity in two rows, and one row holding somebody else's pins.
   */
  it("addServer resolves an id/identity disagreement by identity", () => {
    const store = createSessionStore();
    const base = { relayUrl: "https://relay.test", publicKey: "pk", secretKey: "sk" };
    store.getState().addServer({ ...base, serverId: "acct-1", userId: "u-1", displayName: "Yihao" });
    store.getState().addServer({ ...base, serverId: "acct-2", userId: "u-2", displayName: "Wei" });
    store.getState().pinWorkspace({ serverId: "acct-1", workspaceId: "w-1" });

    // `u-2` signing in again, arriving with the id that belongs to `u-1`'s row.
    store.getState().addServer({ ...base, serverId: "acct-1", userId: "u-2", displayName: "Wei Zhang" });

    const servers = store.getState().servers;
    expect(servers.map((server) => [server.serverId, server.userId]))
      .toEqual([["acct-1", "u-1"], ["acct-2", "u-2"]]);
    expect(servers.find((server) => server.serverId === "acct-2")?.displayName).toBe("Wei Zhang");
    expect(servers.find((server) => server.serverId === "acct-1")?.displayName).toBe("Yihao");
    expect(store.getState().pinnedWorkspaces).toEqual([{ serverId: "acct-1", workspaceId: "w-1" }]);
  });

  // The other half of the dedupe: a different person on the same server is a different server,
  // which is the whole shape #194 exists to support.
  it("addServer keeps a second user on the same relay beside the first", () => {
    const store = createSessionStore();
    const base = { relayUrl: "https://relay.test", publicKey: "pk", secretKey: "sk", displayName: "Yihao" };
    store.getState().addServer({ ...base, serverId: "https://relay.test#u-1", userId: "u-1" });
    store.getState().addServer({ ...base, serverId: "https://relay.test#u-2", userId: "u-2" });

    expect(store.getState().servers.map((a) => a.serverId))
      .toEqual(["https://relay.test#u-1", "https://relay.test#u-2"]);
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

  it("ensureContextForServer builds the context from the server's identity", () => {
    const store = createSessionStore();
    const server = {
      serverId: "https://relay.test#u-1",
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
      deviceId: "d-1",
    };

    store.getState().ensureContextForServer(server);

    const context = store.getState().contexts.get(server.serverId);
    expect(context?.kind).toBe("relay");
    expect(context?.identity).toMatchObject({ userId: "u-1", publicKey: "pk", secretKey: "sk", deviceId: "d-1" });
    // The relay is a field of the context now, not its key: `selectActiveEndpoint` has nowhere else
    // to read the address from once the server behind a context is signed out.
    expect(context?.relayUrl).toBe("https://relay.test");
  });

  /**
   * The defect #194 is really about. Joining a server means creating an server there, so a server
   * can hold two of yours - and while contexts were keyed by relay url the second server resolved
   * to the *first* one's context: one org tree, one session roster, one transcript pool for two
   * identities, each overwriting the other's.
   */
  it("gives two servers on one relay two contexts", () => {
    const store = createSessionStore();
    const base = { relayUrl: "https://relay.test", publicKey: "pk", secretKey: "sk", displayName: "Yihao" };
    const first = { ...base, serverId: "https://relay.test#u-1", userId: "u-1" };
    const second = { ...base, serverId: "https://relay.test#u-2", userId: "u-2" };

    store.getState().ensureContextForServer(first);
    store.getState().ensureContextForServer(second);

    const contexts = store.getState().contexts;
    expect(contexts.get(first.serverId)?.identity?.userId).toBe("u-1");
    expect(contexts.get(second.serverId)?.identity?.userId).toBe("u-2");
    expect(contexts.get(first.serverId)).not.toBe(contexts.get(second.serverId));

    // And they hold their own state: a session on one is not a session on the other. Asserted on
    // both sides, because `patchContext` returns early for a key it cannot find - so "the second
    // context is empty" is also what a patch that reached *nothing* looks like.
    store.getState().patchContext(first.serverId, (ctx) => { ctx.sessions.set(summary.sessionId, summary); });
    expect(store.getState().contexts.get(first.serverId)?.sessions.get(summary.sessionId)).toBe(summary);
    expect(store.getState().contexts.get(second.serverId)?.sessions.size).toBe(0);
  });

  /**
   * "Ensure", not "create": the second call must be a no-op on an existing context.
   *
   * `requireActiveServer` calls this on the way into **every** relay command, so without the
   * early return each one silently swaps a fresh `emptyContext` in for the live one. What goes
   * with it is not cosmetic: the `accessToken` the login flow put on the identity (the persisted
   * server has no token - it is minted at runtime), and every session, machine, project and
   * transcript the connection has accumulated. The symptom is a re-authentication, or an empty
   * chat list, at whatever moment the user next used a workspace action.
   *
   * Nothing else covered this, in either direction.
   */
  it("ensureContextForServer leaves a live context alone, tokens and all", () => {
    const store = createSessionStore();
    const server = {
      serverId: "https://relay.test#u-1",
      relayUrl: "https://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    };
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    // The state a connected relay context holds and the persisted server does not.
    store.getState().patchContext(server.serverId, (ctx) => {
      ctx.identity!.accessToken = "tok-1";
      ctx.connection = "connected";
      ctx.sessions.set(summary.sessionId, summary);
    });

    store.getState().ensureContextForServer(server);

    const after = store.getState().contexts.get(server.serverId)!;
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

  it("defaults to alaya-lab / system and exposes setters", () => {
    const store = createSessionStore();
    expect(store.getState().themeId).toBe("alaya-lab");
    expect(store.getState().themeMode).toBe("system");
    expect(store.getState().fonts).toEqual({ display: "Geologica", body: "Geologica", mono: "JetBrains Mono" });
    // No user themes until the disk answers; the built-ins are not stored here at all.
    expect(store.getState().userThemes).toEqual([]);

    store.getState().setUserThemes(BUILTIN_THEMES);
    store.getState().setThemeId("warm-refined");
    store.getState().setThemeMode("dark");

    expect(store.getState().userThemes).toHaveLength(BUILTIN_THEMES.length);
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

  it("persists the session column's width and hidden state across store instances", () => {
    const store = createSessionStore();
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_DEFAULT_WIDTH);
    expect(store.getState().sessionSidebarHidden).toBe(false);
    store.getState().setSessionSidebarWidth(400);
    store.getState().setSessionSidebarHidden(true);
    const next = createSessionStore().getState();
    expect(next.sessionSidebarWidth).toBe(400);
    expect(next.sessionSidebarHidden).toBe(true);
  });

  it("persists the workspace rail's auto-hide, and only for a literal true", () => {
    const store = createSessionStore();
    expect(store.getState().workspaceRailAutoHide).toBe(false);
    store.getState().setWorkspaceRailAutoHide(true);
    expect(createSessionStore().getState().workspaceRailAutoHide).toBe(true);
    store.getState().setWorkspaceRailAutoHide(false);
    expect(createSessionStore().getState().workspaceRailAutoHide).toBe(false);
    localStorage.setItem("cadre.settings", JSON.stringify({ workspaceRailAutoHide: "yes" }));
    expect(createSessionStore().getState().workspaceRailAutoHide).toBe(false);
  });

  it("holds the session column's width inside its bounds, on the way in and on the way out", () => {
    const store = createSessionStore();
    store.getState().setSessionSidebarWidth(10);
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_MIN_WIDTH);
    store.getState().setSessionSidebarWidth(9999);
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_MAX_WIDTH);
    store.getState().setSessionSidebarWidth(333.6);
    expect(store.getState().sessionSidebarWidth).toBe(334);

    // A hand-edited document: an out-of-range width, a width that is not a number, a truthy string.
    localStorage.setItem("cadre.settings", JSON.stringify({ sessionSidebarWidth: 5000, sessionSidebarHidden: "yes" }));
    expect(createSessionStore().getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_MAX_WIDTH);
    expect(createSessionStore().getState().sessionSidebarHidden).toBe(false);
    localStorage.setItem("cadre.settings", JSON.stringify({ sessionSidebarWidth: "wide" }));
    expect(createSessionStore().getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_DEFAULT_WIDTH);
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
    expect(store.getState().keybindings).toEqual({
      navBack: "Alt+ArrowLeft",
      navForward: "Alt+ArrowRight",
      openSearch: "Ctrl+Shift+F",
      closeSession: DEFAULT_KEYBINDINGS.closeSession,
      toggleSidebar: DEFAULT_KEYBINDINGS.toggleSidebar,
      toggleRailAutoHide: DEFAULT_KEYBINDINGS.toggleRailAutoHide,
      enhancePrompt: DEFAULT_KEYBINDINGS.enhancePrompt,
    });
    const rebound = { navBack: "Ctrl+[", navForward: "Ctrl+]", openSearch: "Ctrl+Shift+P", closeSession: "Ctrl+w", toggleSidebar: "Ctrl+b", toggleRailAutoHide: "Alt+r", enhancePrompt: "Alt+e" };
    store.getState().setKeybindings(rebound);
    expect(createSessionStore().getState().keybindings).toEqual(rebound);
  });

  /**
   * The upgrade path, which is the whole reason `loadKeybindings` exists.
   *
   * Every install that predates a binding has the older shape on disk, and a bare spread would give
   * that member the value `undefined` while its type still says `string` - so the dispatcher would
   * compare each keystroke against nothing and the new shortcut would be dead on exactly the
   * machines that have been running longest, with nothing on screen to say why.
   */
  it("fills a binding an older install never stored, keeping the ones it did", () => {
    localStorage.setItem(
      "cadre.settings",
      JSON.stringify({ keybindings: { navBack: "Ctrl+9", navForward: "Ctrl+0" } }),
    );
    expect(createSessionStore().getState().keybindings).toEqual({
      navBack: "Ctrl+9",
      navForward: "Ctrl+0",
      openSearch: "Ctrl+Shift+F",
      closeSession: DEFAULT_KEYBINDINGS.closeSession,
      toggleSidebar: DEFAULT_KEYBINDINGS.toggleSidebar,
      toggleRailAutoHide: DEFAULT_KEYBINDINGS.toggleRailAutoHide,
      enhancePrompt: DEFAULT_KEYBINDINGS.enhancePrompt,
    });
  });

  it("ignores a stored binding that is not a usable string", () => {
    localStorage.setItem(
      "cadre.settings",
      JSON.stringify({ keybindings: { navBack: "", navForward: 7, openSearch: null } }),
    );
    expect(createSessionStore().getState().keybindings).toEqual(DEFAULT_KEYBINDINGS);
  });
});

describe("recent searches", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("keeps the newest first, without duplicates, and persists", () => {
    const store = createSessionStore();
    store.getState().rememberSearch("deploy");
    store.getState().rememberSearch("from:me relay");
    store.getState().rememberSearch("deploy");
    expect(store.getState().recentSearches).toEqual(["deploy", "from:me relay"]);
    expect(createSessionStore().getState().recentSearches).toEqual(["deploy", "from:me relay"]);
  });

  it("ignores an empty query and caps the list", () => {
    const store = createSessionStore();
    store.getState().rememberSearch("   ");
    expect(store.getState().recentSearches).toEqual([]);
    for (let i = 0; i < RECENT_SEARCH_LIMIT + 5; i += 1) store.getState().rememberSearch(`q${i}`);
    expect(store.getState().recentSearches).toHaveLength(RECENT_SEARCH_LIMIT);
    expect(store.getState().recentSearches[0]).toBe(`q${RECENT_SEARCH_LIMIT + 4}`);
  });

  it("drops junk out of a stored list rather than rendering it", () => {
    localStorage.setItem(
      "cadre.settings",
      JSON.stringify({ recentSearches: ["deploy", 7, "", "  deploy  ", null, "relay"] }),
    );
    expect(createSessionStore().getState().recentSearches).toEqual(["deploy", "relay"]);
  });

  it("clears", () => {
    const store = createSessionStore();
    store.getState().rememberSearch("deploy");
    store.getState().clearRecentSearches();
    expect(store.getState().recentSearches).toEqual([]);
    expect(createSessionStore().getState().recentSearches).toEqual([]);
  });
});

describe("lastContextId persistence", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  function persisted(): Record<string, unknown> {
    return JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
  }

  // What is persisted is the *server* id, not the relay: two servers on one server are two
  // contexts, so a relay url could not say which of them to restore.
  const server = {
    serverId: "https://relay.test#u",
    relayUrl: "https://relay.test",
    userId: "u",
    publicKey: "p",
    secretKey: "s",
    displayName: "U",
  };

  it("is undefined on a fresh store", () => {
    expect(createSessionStore().getState().lastContextId).toBeUndefined();
  });

  it("setActiveScope persists the context id into cadre.settings", () => {
    const store = createSessionStore();
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);

    store.getState().setActiveScope({ contextId: server.serverId, workspaceId: "w-1" });

    expect(store.getState().lastContextId).toBe(server.serverId);
    expect(persisted().lastContextId).toBe(server.serverId);
    // Only the context id is persisted; the workspace is re-derived from pins.
    expect(persisted().workspaceId).toBeUndefined();
    expect(createSessionStore().getState().lastContextId).toBe(server.serverId);
  });

  it("removeContext of the active context persists the 'local' fallback", () => {
    const store = createSessionStore();
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().setActiveScope({ contextId: server.serverId });

    store.getState().removeContext(server.serverId);

    expect(store.getState().active.contextId).toBe("local");
    expect(store.getState().lastContextId).toBe("local");
    expect(persisted().lastContextId).toBe("local");
  });

  it("removeContext of a non-active context leaves lastContextId alone", () => {
    const store = createSessionStore();
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().setActiveScope({ contextId: "local" });

    store.getState().removeContext(server.serverId);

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

/**
 * Closing a new chat's tab, and what the sidebar highlights while it is open.
 *
 * **Closing is the discard**, whatever the draft holds. `draftIsDurable` -- "it has a folder" -- is
 * still the rule at the *persistence* boundary, deciding which drafts the settings document is worth
 * writing; it is no longer the rule for surviving a tab. It was, until the composer's discard button
 * went: that button was the only way to be rid of a draft that had a folder, so keeping the old rule
 * without it would have left a sidebar row nothing could remove, reachable only by sending the
 * message it stood in for.
 *
 * `activeDraftMachineId` is the other half -- the marker that lets the sidebar light up the row for
 * whatever the editor area is actually showing, without a draft id ever reaching `activeSessionId`
 * and from there the wire.
 */
describe("drafts: durability and the active marker", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("throws away a folderless draft when its tab closes", () => {
    const store = createSessionStore();
    store.getState().setDraft("m-1", { text: "typed, but nowhere to run" });

    store.getState().closeDraft("m-1");

    expect(store.getState().drafts["m-1"]).toBeUndefined();
  });

  /** A folder does not buy a draft a second life. The pane is what it lasts for. */
  it("throws away a draft with a folder too", () => {
    const store = createSessionStore();
    store.getState().setDraft("m-1", { path: "C:/work/cadre", text: "keep me" });

    store.getState().closeDraft("m-1");

    expect(store.getState().drafts["m-1"]).toBeUndefined();
  });

  /**
   * And it is gone from the settings document as well, which is the half that is easy to miss.
   *
   * A durable draft is *written down*, so dropping it from memory alone would be a chat that is gone
   * until the next launch and then back -- the one shape of bug that survives every amount of closing
   * it. `closeDraft` used to skip `saveSettings` on the grounds that nothing durable could change; it
   * is what changes now.
   */
  it("takes a closed draft out of the persisted settings too", () => {
    createSessionStore().getState().setDraft("m-1", { path: "C:/work/cadre", text: "keep me" });
    const store = createSessionStore();
    expect(store.getState().drafts["m-1"]).toBeDefined();

    store.getState().closeDraft("m-1");

    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect(persisted.drafts).toEqual({});
    expect(createSessionStore().getState().drafts["m-1"]).toBeUndefined();
  });

  it("puts the highlight out when the draft it was on closes", () => {
    const store = createSessionStore();
    store.getState().setDraft("m-1", { path: "C:/work/cadre" });
    store.getState().setActiveDraft("m-1");

    store.getState().closeDraft("m-1");

    expect(store.getState().activeDraftMachineId).toBeUndefined();
  });

  it("leaves another machine's marker alone", () => {
    const store = createSessionStore();
    store.getState().setDraft("m-1", {});
    store.getState().setDraft("m-2", {});
    store.getState().setActiveDraft("m-2");

    store.getState().closeDraft("m-1");

    expect(store.getState().activeDraftMachineId).toBe("m-2");
  });

  it("clears the marker when the draft is discarded outright", () => {
    const store = createSessionStore();
    store.getState().setDraft("m-1", { path: "C:/work/cadre" });
    store.getState().setActiveDraft("m-1");

    store.getState().discardDraft("m-1");

    expect(store.getState().activeDraftMachineId).toBeUndefined();
  });

  /**
   * The two selections compete for one highlight, and a session restore has to win: coming back to a
   * project must light the session it remembers, not a draft left over from wherever the reader was.
   */
  it("drops the draft marker when a project's session selection is restored", () => {
    const store = createSessionStore();
    store.getState().setDraft("m-1", {});
    store.getState().setActiveDraft("m-1");

    store.getState().setActiveProjectKey("p-1");

    expect(store.getState().activeDraftMachineId).toBeUndefined();
  });

  it("persists a draft with a folder", () => {
    createSessionStore().getState().setDraft("m-1", { path: "C:/work/cadre", text: "keep me" });

    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect((persisted.drafts as Record<string, unknown>)["m-1"]).toMatchObject({ path: "C:/work/cadre" });
    expect(createSessionStore().getState().drafts["m-1"]).toMatchObject({ text: "keep me" });
  });

  it.each(PERMISSION_MODES)("restores a draft's %s permission mode from settings", (permissionMode) => {
    const store = createSessionStore();
    store.getState().setDraft("m-1", { path: "/work/cadre" });
    store.getState().setDraft("m-1", { permissionMode });

    expect(createSessionStore().getState().drafts["m-1"].permissionMode).toBe(permissionMode);
  });

  /**
   * The other side of the same rule, and the one that makes "quit it and it disappears" true across a
   * restart rather than only within a run: a folderless draft is filtered out at the persistence
   * boundary, so there is nothing to come back to even if the tab were never closed.
   */
  it("does not persist a draft with no folder", () => {
    createSessionStore().getState().setDraft("m-1", { text: "typed, but nowhere to run" });

    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect(persisted.drafts).toEqual({});
    expect(createSessionStore().getState().drafts["m-1"]).toBeUndefined();
  });

  /**
   * **The cap is on the document, not on the composer** (#438).
   *
   * These are two different numbers on purpose. The store's copy is what the controlled textarea
   * renders and what `send` delivers, so cutting it lost text the person had just pasted, silently.
   * The document's copy is bounded because the whole thing is rewritten on every write. The
   * composer says so when the two differ; nothing here is allowed to.
   */
  it("keeps the whole typed text in the store while writing a bounded copy to the document", () => {
    const pasted = "x".repeat(MAX_DRAFT_TEXT + 4096);
    const store = createSessionStore();
    store.getState().setDraft("m-1", { path: "C:/work/cadre", text: pasted });

    expect(store.getState().drafts["m-1"].text).toBe(pasted);

    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    const written = (persisted.drafts as Record<string, { text: string }>)["m-1"];
    expect(written.text).toHaveLength(MAX_DRAFT_TEXT);
  });

  /**
   * The other direction of the same rule: a document written by a build with a bigger cap comes back
   * whole. A load-time slice would make whichever build is *older* the one that eats the tail.
   */
  it("rehydrates a draft longer than this build's cap without cutting it", () => {
    const written = "y".repeat(MAX_DRAFT_TEXT * 2);
    localStorage.setItem(
      "cadre.settings",
      JSON.stringify({ drafts: { "m-1": { machineId: "m-1", path: "C:/work/cadre", text: written } } }),
    );

    expect(createSessionStore().getState().drafts["m-1"].text).toBe(written);
  });

  /**
   * ...and the next write shortens it, deliberately. Pinned so the trade-off is a decision rather
   * than a surprise: raised by an independent review of #438, and argued out in `persistableDrafts`.
   *
   * The store keeps the text whole for the session, so the message still *sends* whole. What the
   * document cannot do is stay over a cap it does not know how to come back down from.
   */
  it("shortens an over-cap draft it inherited at the next write, whatever caused the write", () => {
    const written = "y".repeat(MAX_DRAFT_TEXT * 2);
    localStorage.setItem(
      "cadre.settings",
      JSON.stringify({ drafts: { "m-1": { machineId: "m-1", path: "C:/work/cadre", text: written } } }),
    );
    const store = createSessionStore();

    // Nothing to do with drafts at all: the settings document is rewritten whole either way.
    store.getState().setThemeMode("dark");

    expect(store.getState().drafts["m-1"].text).toBe(written);
    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect((persisted.drafts as Record<string, { text: string }>)["m-1"].text).toHaveLength(MAX_DRAFT_TEXT);
  });

  /**
   * The way in, not only the way out. A build shipped before the durability rule wrote folderless
   * drafts into this document, and nothing rewrites the whole map on load, so an unfiltered load
   * would bring a legacy entry back on every launch -- a sidebar row for a machine whose new chat was
   * closed months ago.
   */
  it("drops a folderless draft a previous build had already written", () => {
    localStorage.setItem(
      "cadre.settings",
      JSON.stringify({
        drafts: {
          "m-1": { machineId: "m-1", path: "C:/work/cadre", text: "keep me" },
          "m-2": { machineId: "m-2", text: "written before the rule existed" },
        },
      }),
    );

    const drafts = createSessionStore().getState().drafts;

    expect(Object.keys(drafts)).toEqual(["m-1"]);
  });

  it("persists the last created chat's project and folder after its draft is gone", () => {
    const store = createSessionStore();
    const location = { projectKey: "p-1", path: "C:/work/cadre" };
    store.getState().setDraft("m-1", location);
    store.getState().rememberChatLocation("local-m-1", location);
    store.getState().discardDraft("m-1");
    expect(store.getState().drafts["m-1"]).toBeUndefined();
    expect(createSessionStore().getState().lastChatLocations["local-m-1"]).toEqual(location);
  });

  it("does not replace the saved location when a different draft is canceled", () => {
    const store = createSessionStore();
    const location = { projectKey: "p-1", path: "C:/work/cadre" };
    store.getState().rememberChatLocation("local-m-1", location);
    store.getState().setDraft("m-1", { projectKey: "p-2", path: "C:/work/notes" });
    store.getState().closeDraft("m-1");
    expect(store.getState().lastChatLocations["local-m-1"]).toEqual(location);
  });

  /** The marker is window state: which pane is open says nothing worth carrying to the next launch. */
  it("does not persist the active draft marker", () => {
    const store = createSessionStore();
    store.getState().setDraft("m-1", { path: "C:/work/cadre" });
    store.getState().setActiveDraft("m-1");

    expect(createSessionStore().getState().activeDraftMachineId).toBeUndefined();
  });
});

/**
 * The publish an unchanged roster frame no longer causes.
 *
 * `session.lifecycle` is broadcast per conversation as titles land, and the protocol explicitly
 * invites duplicates — a client "must treat a `session.lifecycle` that changes nothing but this as a
 * real update rather than a duplicate" — while a reconnect re-lists the roster wholesale. Each
 * publish clones the `sessions` map and invalidates every selector over it, so at roster size the
 * redundant ones are not free.
 *
 * Pinned here rather than left to the e2e timing guard because that guard measures a *cost*; these
 * measure the *decision*, and the second case is the one that matters — an early-out that skipped
 * too much would leave a stale row on screen, which no stopwatch would notice.
 */
describe("redundant roster frames", () => {
  const lifecycle = (s: SessionSummary): DaemonEventMsg => ({
    type: "session.lifecycle", sessionId: s.sessionId, change: "created", summary: s,
  });
  /** The summary the roster is actually holding for `s-1`. */
  const heldIn = (store: ReturnType<typeof createSessionStore>): SessionSummary | undefined =>
    store.getState().contexts.get(store.getState().active.contextId)?.sessions.get("s-1");

  it("publishes nothing for a summary identical to the one already held", () => {
    const store = createSessionStore();
    store.getState().applyEvent(lifecycle(summary));
    // The seed has to have landed, or this case would also pass with `session.lifecycle` handling
    // removed altogether — a publish count of zero over an empty roster proves nothing.
    // (Raised by an independent review.)
    expect(heldIn(store)).toEqual(summary);

    let publishes = 0;
    const stop = store.subscribe(() => { publishes += 1; });
    // A *different object* carrying the same values: identity cannot be what makes this work, or a
    // frame off the wire (always freshly parsed) would never hit the early-out.
    store.getState().applyEvent(lifecycle({ ...summary }));
    stop();

    expect(publishes).toBe(0);
  });

  it("still publishes when any field differs, including one that was absent", () => {
    const store = createSessionStore();
    store.getState().applyEvent(lifecycle(summary));

    for (const changed of [
      { ...summary, name: "renamed" },
      { ...summary, status: "ended" as const },
      { ...summary, modifiedAt: "2026-06-08T11:00:00Z" },
    ]) {
      let publishes = 0;
      const stop = store.subscribe(() => { publishes += 1; });
      store.getState().applyEvent(lifecycle(changed));
      stop();

      expect(publishes, `a changed summary must publish: ${JSON.stringify(changed)}`).toBe(1);
      // And the roster must actually hold the new value, not merely have published.
      expect(heldIn(store)).toEqual(changed);
      // Restore, so each case starts from the same held summary.
      store.getState().applyEvent(lifecycle(summary));
    }
  });

  /**
   * An **explicitly `undefined`** optional field is not the same as an absent one.
   *
   * The case the comparison's presence check exists for, and the only one that exercises it: a
   * value-only comparison reads `undefined` from both objects and calls them equal, so the frame
   * would be skipped and the held summary would keep the old *shape* — observable to
   * `Object.keys`, `"modifiedAt" in summary`, and anything that spreads it.
   *
   * Unreachable from the socket, because JSON carries no `undefined`; reachable from a test or an
   * in-process producer, which is what this is. Delete the `Object.hasOwn` line in `sameSummary`
   * and this goes red while every other case here stays green.
   */
  it("distinguishes an absent optional field from one explicitly set to undefined", () => {
    const store = createSessionStore();
    const absent: SessionSummary = { ...summary };
    const explicit: SessionSummary = { ...summary, modifiedAt: undefined };
    expect(Object.hasOwn(explicit, "modifiedAt")).toBe(true);
    expect(Object.hasOwn(absent, "modifiedAt")).toBe(false);

    store.getState().applyEvent(lifecycle(absent));
    let publishes = 0;
    const stop = store.subscribe(() => { publishes += 1; });
    store.getState().applyEvent(lifecycle(explicit));
    stop();

    expect(publishes).toBe(1);
    // And the *shape* is now the incoming one. Asserting only the publish would leave the point of
    // the presence check — which object shape the roster ends up holding — unstated.
    expect(Object.hasOwn(heldIn(store) ?? {}, "modifiedAt")).toBe(true);
  });
});

/**
 * `LOCAL_MACHINE.name` is a **label for a context**, not a name for a machine, and it must never
 * reach {@link SettingsState.machineNames}.
 *
 * `machineNames` is global, persisted, and keyed by machine id — a cache of what the *relay roster*
 * last called each box, consulted by `nameFor` whenever the roster has nothing to say. The local
 * context writes into that same cache from `connectLocal` (the `"local"` seed) and from
 * `daemon.info.result` (the seed re-keyed to the cuid the daemon adopted), and in both cases the
 * only name it has is the hardcoded placeholder. Two things went wrong because of it:
 *
 * - `machineNames["local"] = "This machine"`, which no roster ever overwrites, so every off-roster
 *   row for the pre-binding seed id renders as a machine called "This machine"; and
 * - `machineNames[<cuid>] = "This machine"`, which *races* the relay roster's own push of the real
 *   hostname for the same id — last writer wins, which is what made it intermittent.
 */
describe("the remembered machine names", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("does not record the local context's placeholder under the seed id", () => {
    const store = createSessionStore();

    store.getState().setMachines([LOCAL_MACHINE], "local");

    expect(store.getState().machineNames).toEqual({});
  });

  it("does not let the local row's placeholder overwrite the roster's real name for one box", () => {
    const store = createSessionStore();
    // The relay roster speaks first and says what the box is actually called.
    store.getState().setMachines(
      [{ machineId: "m-1", name: "DESKTOP-GKK8GOB", online: true, lastSeenAt: "", capabilities: [] }],
      "relay-1",
    );
    expect(store.getState().machineNames).toEqual({ "m-1": "DESKTOP-GKK8GOB" });

    // Then `daemon.info.result` re-keys the local seed to the cuid the daemon adopted — the same
    // box, carrying the placeholder. It must not win.
    store.getState().setMachines([{ ...LOCAL_MACHINE, machineId: "m-1" }], "local");

    expect(store.getState().machineNames).toEqual({ "m-1": "DESKTOP-GKK8GOB" });
  });

  /**
   * The write-site fix cannot reach a document already on disk, and this is the entry no roster can
   * ever correct — `"local"` is not an id any relay hands out. Taken verbatim from a real
   * `~/.cadre/gui/settings.json` that had been poisoned this way.
   */
  it("drops a placeholder a previous build already persisted under the seed id", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      machineNames: { "cmt1ikuzw0002sfsu8fv5nd51": "DESKTOP-GKK8GOB", local: "This machine" },
    }));

    expect(createSessionStore().getState().machineNames)
      .toEqual({ "cmt1ikuzw0002sfsu8fv5nd51": "DESKTOP-GKK8GOB" });
  });
});

/**
 * The command advertisement behind the composer's `/` menu.
 *
 * Held exactly as `queues` is, and for the same reason: it is what *this connection* last heard
 * from the daemon about one session, so it is replaced wholesale and dropped on disconnect.
 */
describe("session commands", () => {
  const goal = { name: "goal", source: "cadre" } as const;
  const compact = { name: "compact", source: "vendor", description: "Compact" } as const;

  it("holds one session's list and replaces it wholesale", () => {
    const store = createSessionStore();
    store.getState().setCommands("s1", [goal]);
    expect(store.getState().commands.get("s1")).toEqual([goal]);

    store.getState().setCommands("s1", [goal, compact]);
    expect(store.getState().commands.get("s1")).toEqual([goal, compact]);
  });

  /**
   * An empty list is meaningful on the wire, and here it means "offer nothing" rather than "no
   * news" — the same rule `setQueue` follows when it clears the strip.
   */
  it("empties a list rather than keeping the last non-empty one", () => {
    const store = createSessionStore();
    store.getState().setCommands("s1", [goal]);
    store.getState().setCommands("s1", []);
    expect(store.getState().commands.get("s1")).toBeUndefined();
  });

  /** No new Map identity for news that changes nothing — the menu must not re-render per attach. */
  it("is a no-op when the same list arrives again", () => {
    const store = createSessionStore();
    store.getState().setCommands("s1", [goal, compact]);
    const before = store.getState().commands;
    store.getState().setCommands("s1", [{ ...goal }, { ...compact }]);
    expect(store.getState().commands).toBe(before);
  });

  it("keeps sessions apart", () => {
    const store = createSessionStore();
    store.getState().setCommands("s1", [goal]);
    store.getState().setCommands("s2", [compact]);
    expect(store.getState().commands.get("s1")).toEqual([goal]);
    expect(store.getState().commands.get("s2")).toEqual([compact]);
  });

  /**
   * A reconnect must not leave a menu offering what a restarted daemon has not re-advertised: a
   * `cadre` command this client would *dispatch* is worse to be wrong about than a queue entry,
   * because dispatching it acts on the session.
   */
  it("drops everything on disconnect", () => {
    const store = createSessionStore();
    store.getState().setCommands("s1", [goal]);
    store.getState().clearCommands();
    expect(store.getState().commands.size).toBe(0);
  });
});

/**
 * Closing a chat (#975): deselected, and forgotten wherever a restore could find it again - but only
 * the *selection*; nothing about the session itself changes.
 */
describe("deselectSession", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("deselects the chat on screen and persists that, so a reload does not reopen it", () => {
    const store = createSessionStore();
    store.getState().setDerivedProjectKey("project-a");
    store.getState().setActiveSession("s-1");
    store.getState().deselectSession("s-1");
    expect(store.getState().activeSessionId).toBeUndefined();
    const reloaded = createSessionStore().getState();
    expect(JSON.stringify(reloaded.selectionMemory.sessions)).not.toContain("s-1");
  });

  it("does not bring back an older chat remembered before a project was derived", () => {
    const store = createSessionStore();
    const s = () => store.getState();
    // A is chosen while no project is derived yet, B once one is.
    s().setActiveSession("s-a");
    s().setDerivedProjectKey("project-a");
    s().setActiveSession("s-b");
    s().deselectSession("s-b");
    // Closing clears the derived project, which is when the remembered-session hook looks again.
    s().setDerivedProjectKey(undefined);
    expect(recallSession(s().selectionMemory, s().active, undefined)).toBeUndefined();
    expect(recallSession(s().selectionMemory, s().active, "project-a")).toBeUndefined();
  });

  it("keeps another project's last chat, and ignores a chat that is not on screen", () => {
    const store = createSessionStore();
    const s = () => store.getState();
    s().setDerivedProjectKey("project-x");
    s().setActiveSession("s-x");
    s().setDerivedProjectKey("project-y");
    s().setActiveSession("s-y");
    s().deselectSession("s-other");
    expect(s().activeSessionId).toBe("s-y");
    s().deselectSession("s-y");
    expect(recallSession(s().selectionMemory, s().active, "project-x")).toBe("s-x");
  });
});
