import { describe, expect, it } from "vitest";
import type { DaemonEventMsg, SessionEventMsg } from "@cadre/protocol";
import { createSessionStore } from "./store.js";
import { emptyContext } from "./context.js";
import { createMessageMemo } from "../components/transcript/convert.js";

/**
 * What it costs to open a long session.
 *
 * The numbers this pins were missing when the work started: there was no benchmark anywhere in the
 * repo and the largest transcript fixture was thirteen events, so the cost of a `session.attach`
 * replay had only ever been reasoned about. Measured on 2026-08-28, applying events one at a time:
 *
 * | events | wall clock |
 * |--------|------------|
 * |    500 |      92ms  |
 * |  1,000 |     332ms  |
 * |  2,000 |   1,148ms  |
 * |  4,000 |   3,824ms  |
 *
 * Quadratic, and not because any single step is slow: one conversion over the largest session in
 * the local corpus (11,335 events) is 5.1ms. The transcript's conversion is O(held) by construction
 * - tool pairing, orphan detection and id uniqueness all need every event, `Transcript.tsx` - so the
 * cost was entirely the number of times it was asked. Hence the assertions below count **publishes**
 * rather than milliseconds: the publish count is what the conversion count follows from, and it is
 * deterministic where a timing bound would flake under CI load.
 */

function ev(seq: number, sessionId = "s-1"): SessionEventMsg {
  return {
    type: "session.event",
    sessionId,
    seq,
    ts: "2026-06-08T10:00:00Z",
    event: { kind: "assistant_text", data: { text: `chunk ${seq}` } },
  };
}

function countPublishes(run: (store: ReturnType<typeof createSessionStore>) => void): number {
  const store = createSessionStore();
  let publishes = 0;
  const unsubscribe = store.subscribe(() => {
    publishes += 1;
  });
  run(store);
  unsubscribe();
  return publishes;
}

describe("transcript load", () => {
  it("folds a replay burst into one publish", () => {
    const batch = Array.from({ length: 500 }, (_, i) => ev(i));

    const batched = countPublishes((store) => store.getState().applySessionEvents(batch));
    const oneAtATime = countPublishes((store) => {
      for (const event of batch) store.getState().applyEvent(event as DaemonEventMsg);
    });

    // The whole fix, stated as a number: a `session.attach` replays the daemon's ring one frame at a
    // time, and each frame used to allocate a `contexts` Map, a `transcripts` Map, a fresh events
    // array and a projected state object, then run every mounted selector synchronously.
    expect(batched).toBe(1);
    expect(oneAtATime).toBe(500);
  });

  it("holds exactly what applying the same events one at a time would hold", () => {
    // Deliberately not a clean ascending run: an out-of-order arrival, a duplicate that must be
    // dropped, and an out-of-band negative `seq` that must be kept and must not sort to the front.
    const events: SessionEventMsg[] = [
      ev(0),
      ev(2),
      ev(1),
      ev(2),
      { ...ev(-1), event: { kind: "error", data: { message: "refused" } } },
      ev(3),
    ];

    const batchedStore = createSessionStore();
    batchedStore.getState().applySessionEvents(events);

    const sequentialStore = createSessionStore();
    for (const event of events) sequentialStore.getState().applyEvent(event as DaemonEventMsg);

    expect(batchedStore.getState().transcripts.get("s-1")).toEqual(
      sequentialStore.getState().transcripts.get("s-1"),
    );
    // Arrival order for the out-of-band entry, and `seq 3` lands *after* it because 3 is above the
    // -1 now sitting at the end. That is the single-event rule showing through unchanged: a refusal
    // is not a position in the stream, so it neither sorts nor de-duplicates.
    expect(batchedStore.getState().transcripts.get("s-1")?.map((e) => e.seq)).toEqual([0, 1, 2, -1, 3]);
  });

  it("keeps each session's transcript to one array build when a batch spans sessions", () => {
    const batch = [ev(0, "s-1"), ev(0, "s-2"), ev(1, "s-1"), ev(1, "s-2")];
    const store = createSessionStore();
    let publishes = 0;
    const unsubscribe = store.subscribe(() => {
      publishes += 1;
    });
    store.getState().applySessionEvents(batch);
    unsubscribe();

    expect(publishes).toBe(1);
    expect(store.getState().transcripts.get("s-1")?.map((e) => e.seq)).toEqual([0, 1]);
    expect(store.getState().transcripts.get("s-2")?.map((e) => e.seq)).toEqual([0, 1]);
  });

  it("publishes nothing when every event in the batch is already held", () => {
    const batch = Array.from({ length: 10 }, (_, i) => ev(i));
    const store = createSessionStore();
    store.getState().applySessionEvents(batch);

    let publishes = 0;
    const unsubscribe = store.subscribe(() => {
      publishes += 1;
    });
    // A reconnect re-attaches from the last seq held, *inclusive*, so a re-delivered replay is the
    // common case rather than an edge one. Publishing for it is what made a resume cost a
    // notification cascade per frame.
    store.getState().applySessionEvents(batch);
    unsubscribe();

    expect(publishes).toBe(0);
  });

  it("hands back the same array identity when a batch changes nothing", () => {
    const store = createSessionStore();
    store.getState().applySessionEvents([ev(0), ev(1)]);
    const before = store.getState().transcripts.get("s-1");

    store.getState().applySessionEvents([ev(0), ev(1)]);

    // Every consumer downstream - ActivityLine, AgentBoard, permissionBarState, the conversion memo
    // - is memoized on this identity and treats a new array as "something changed".
    expect(store.getState().transcripts.get("s-1")).toBe(before);
  });

  it("writes the batch to the context it names, not to whichever one is active", () => {
    // The controller captures the scope when it *buffers* a frame, because deferring the write to a
    // microtask opens a window `switchContext` can land inside. Reading the active scope at flush
    // time would file a machine's events under whatever the window had moved to - which the
    // synchronous write this replaces got for free.
    const store = createSessionStore();
    const relay = emptyContext("relay", "https://relay.test");
    store.getState().upsertContext(relay);

    store.getState().applySessionEvents([ev(0), ev(1)], relay.contextId);

    expect(store.getState().contexts.get(relay.contextId)?.transcripts.get("s-1")).toHaveLength(2);
    // "local" is still active, and must not have been written to.
    expect(store.getState().transcripts.get("s-1")).toBeUndefined();
  });

  it("converts a whole long transcript in one pass, once the burst is folded", () => {
    // The post-fix shape of the cost, guarded rather than merely recorded: the memo returns its
    // previous result outright when handed the same array, so a publish that changed nothing cannot
    // re-convert. This is the property that makes one publish cost one conversion.
    const events = Array.from({ length: 4000 }, (_, i) => ev(i));
    const memo = createMessageMemo();
    const first = memo(events, "s-1");
    expect(memo(events, "s-1")).toBe(first);
  });
});
