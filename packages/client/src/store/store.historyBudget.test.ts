import { describe, expect, it, vi } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { emptyContext } from "./context.js";

/*
  The budgets are shrunk to a few hundred bytes so the store's own wiring can be driven without
  allocating the real 24 MiB / 96 MiB. `historyEvictions` and the rest stay real: only the two
  numbers move, which is what makes this a test of `applyHistoryPage` rather than of a stand-in.
*/
vi.mock("./historyBudget.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./historyBudget.js")>();
  return { ...real, HISTORY_SESSION_MAX_BYTES: 400, HISTORY_TOTAL_MAX_BYTES: 800 };
});

const { createSessionStore } = await import("./store.js");
const { historyEvictions } = await import("./historyBudget.js");

function seed(store: ReturnType<typeof createSessionStore>, ids: string[]) {
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: ids.map((sessionId) => ({
      sessionId,
      machineId: "m-1",
      vendor: "claude",
      adapterId: "claude-tail",
      cwd: "/repo",
      state: "alive",
      status: "idle",
      lastSeq: 0,
      createdAt: "2026-10-20T10:00:00.000Z",
      modifiedAt: "2026-10-20T10:00:00.000Z",
    })),
  } as never);
}

/** One event of roughly `size` bytes of JSON. */
function event(sessionId: string, seq: number, size: number): SessionEventMsg {
  return {
    type: "session.event",
    sessionId,
    seq,
    ts: "2026-10-20T10:00:00.000Z",
    event: { kind: "assistant_text", data: { text: "x".repeat(Math.max(0, size - 120)) } },
  } as SessionEventMsg;
}

describe("paged-in history is held within a memory budget", () => {
  it("counts what a page adds, once, and not again for a re-delivered page", () => {
    const store = createSessionStore();
    seed(store, ["s-1"]);
    const page = [event("s-1", 10, 150)];
    store.getState().applyHistoryPage("s-1", { events: page, cursor: "c", hasMore: true });
    const bytes = store.getState().history.get("s-1")?.bytes ?? 0;
    expect(bytes).toBeGreaterThan(100);
    store.getState().applyHistoryPage("s-1", { events: page, cursor: "c", hasMore: true });
    expect(store.getState().history.get("s-1")?.bytes).toBe(bytes);
  });

  it("caps a session that reaches the per-session budget before its start", () => {
    const store = createSessionStore();
    seed(store, ["s-1"]);
    store.getState().applyHistoryPage("s-1", { events: [event("s-1", 10, 300)], cursor: "c1", hasMore: true });
    expect(store.getState().history.get("s-1")?.capped).toBeUndefined();
    store.getState().applyHistoryPage("s-1", { events: [event("s-1", 5, 300)], cursor: "c2", hasMore: true });
    expect(store.getState().history.get("s-1")?.capped).toBe(true);
  });

  it("does not cap a session whose page reached the start, however large", () => {
    const store = createSessionStore();
    seed(store, ["s-1"]);
    store.getState().applyHistoryPage("s-1", { events: [event("s-1", 10, 600)], hasMore: false });
    expect(store.getState().history.get("s-1")?.capped).toBeUndefined();
  });

  it("evicts the least recently viewed session, never the one being read, as a tombstone", () => {
    vi.useFakeTimers();
    try {
      const store = createSessionStore();
      seed(store, ["a", "b", "c"]);
      vi.setSystemTime(1_000);
      store.getState().applyHistoryPage("a", { events: [event("a", 1, 300)], cursor: "a", hasMore: true });
      vi.setSystemTime(2_000);
      store.getState().applyHistoryPage("b", { events: [event("b", 1, 300)], cursor: "b", hasMore: true });
      // `a` is opened again, so `b` is now the least recently viewed.
      vi.setSystemTime(3_000);
      store.getState().touchHistory("a");
      vi.setSystemTime(4_000);
      store.getState().applyHistoryPage("c", { events: [event("c", 1, 300)], cursor: "c", hasMore: true });

      const history = store.getState().history;
      expect(history.get("b")).toMatchObject({ events: [], hasMore: true, evicted: true, bytes: 0 });
      expect(history.get("a")?.events).toHaveLength(1);
      expect(history.get("c")?.events).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops an eviction tombstone when the session is opened again", () => {
    const store = createSessionStore();
    seed(store, ["a", "b", "c"]);
    for (const id of ["a", "b", "c"]) {
      store.getState().applyHistoryPage(id, { events: [event(id, 1, 300)], cursor: id, hasMore: true });
    }
    const evicted = [...store.getState().history].find(([, slice]) => slice.evicted)?.[0];
    expect(evicted).toBeDefined();
    store.getState().touchHistory(evicted!);
    expect(store.getState().history.has(evicted!)).toBe(false);
  });

  it("orders evictions by viewedAt and stops once the rest fits", () => {
    const slice = (bytes: number, viewedAt: number) => ({ events: [], hasMore: true, bytes, viewedAt });
    const history = new Map([
      ["new", slice(500, 30)],
      ["old", slice(500, 10)],
      ["mid", slice(500, 20)],
      ["keep", slice(500, 1)],
    ]);
    expect(historyEvictions(history, "keep", 1500)).toEqual({ evict: ["old"], overBudget: false });
    expect(historyEvictions(history, "keep", 1000)).toEqual({ evict: ["old", "mid"], overBudget: false });
    expect(historyEvictions(history, "keep", 2000)).toEqual({ evict: [], overBudget: false });
    // An open session is never a candidate; with only open ones left, the caller is told to stop.
    expect(historyEvictions(history, "keep", 1000, new Set(["old"]))).toEqual({ evict: ["mid", "new"], overBudget: false });
    expect(historyEvictions(history, "keep", 500, new Set(["old", "mid", "new"]))).toEqual({ evict: [], overBudget: true });
  });

  it("never evicts a session a panel has open; caps the one being read instead", () => {
    const store = createSessionStore();
    seed(store, ["a", "b", "c"]);
    store.getState().setHistoryOpen("a", true);
    store.getState().setHistoryOpen("b", true);
    store.getState().setHistoryOpen("c", true);
    for (const id of ["a", "b", "c"]) {
      store.getState().applyHistoryPage(id, { events: [event(id, 1, 300)], cursor: id, hasMore: true });
    }
    const history = store.getState().history;
    expect([...history.values()].some((slice) => slice.evicted === true)).toBe(false);
    expect(history.get("c")?.capped).toBe(true);
    expect(history.get("a")?.capped).toBeUndefined();
  });

  it("tracks which sessions the background reader is reading, publishing only on a change", () => {
    const store = createSessionStore();
    const before = store.getState().historyReading;
    store.getState().setHistoryReading("s-1", false);
    expect(store.getState().historyReading).toBe(before);
    store.getState().setHistoryReading("s-1", true);
    expect(store.getState().historyReading.has("s-1")).toBe(true);
    store.getState().setHistoryReading("s-1", false);
    expect(store.getState().historyReading.has("s-1")).toBe(false);
  });

  it("drops a page asked for from a cursor the slice no longer ends at", () => {
    const store = createSessionStore();
    seed(store, ["s-1"]);
    store.getState().applyHistoryPage("s-1", { events: [event("s-1", 900, 150)], cursor: "c-900", hasMore: true });
    // The slice was evicted (a tombstone has no cursor) while an older page was in flight.
    store.getState().patchContext(store.getState().active.contextId, (ctx) => {
      ctx.history.set("s-1", { events: [], hasMore: true, bytes: 0, evicted: true });
    });
    store.getState().applyHistoryPage("s-1", { events: [event("s-1", 10, 150)], hasMore: false, before: "c-900" });
    expect(store.getState().history.get("s-1")).toMatchObject({ evicted: true, events: [] });
    // A page for a cursor that is no longer the slice's oldest point is dropped as well.
    store.getState().patchContext(store.getState().active.contextId, (ctx) => { ctx.history.delete("s-1"); });
    store.getState().applyHistoryPage("s-1", { events: [event("s-1", 900, 150)], cursor: "c-new", hasMore: true });
    store.getState().applyHistoryPage("s-1", { events: [event("s-1", 10, 150)], hasMore: false, before: "c-900" });
    expect(store.getState().history.get("s-1")).toMatchObject({ cursor: "c-new", hasMore: true });
    // The page that does continue it is taken.
    store.getState().applyHistoryPage("s-1", { events: [event("s-1", 10, 150)], hasMore: false, before: "c-new" });
    expect(store.getState().history.get("s-1")?.events.map((e) => e.seq)).toEqual([10, 900]);
  });

  it("counts every context's history against the one total", () => {
    vi.useFakeTimers();
    try {
      const store = createSessionStore();
      seed(store, ["a"]);
      vi.setSystemTime(1_000);
      store.getState().applyHistoryPage("a", { events: [event("a", 1, 300)], cursor: "a", hasMore: true });
      // A second context, as a relay workspace would be, with its own sessions.
      store.setState({ contexts: new Map([...store.getState().contexts, ["other", emptyContext("relay", "other")]]) });
      store.getState().patchContext("other", (ctx) => {
        ctx.sessions.set("b", { sessionId: "b", machineId: "m-2" } as never);
        ctx.sessions.set("c", { sessionId: "c", machineId: "m-2" } as never);
      });
      vi.setSystemTime(2_000);
      store.getState().applyHistoryPage("b", { events: [event("b", 1, 300)], cursor: "b", hasMore: true }, "other");
      vi.setSystemTime(3_000);
      store.getState().applyHistoryPage("c", { events: [event("c", 1, 300)], cursor: "c", hasMore: true }, "other");
      // Over the total across both contexts: the oldest-viewed one goes, though it is in the other context.
      expect(store.getState().contexts.get("local")?.history.get("a")?.evicted).toBe(true);
      expect(store.getState().contexts.get("other")?.history.get("c")?.events).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
