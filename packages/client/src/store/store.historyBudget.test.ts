import { describe, expect, it, vi } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";

/*
  The budgets are shrunk to a few hundred bytes so the store's own wiring can be driven without
  allocating the real 24 MiB / 96 MiB. `historyEvictions` and the rest stay real: only the two
  numbers move, which is what makes this a test of `applyHistoryPage` rather than of a stand-in.
*/
vi.mock("./historyBudget.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./historyBudget.js")>();
  return { ...real, HISTORY_SESSION_MAX_BYTES: 400, HISTORY_TOTAL_MAX_BYTES: 1000 };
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
      store.getState().applyHistoryPage("a", { events: [event("a", 1, 390)], cursor: "a", hasMore: true });
      vi.setSystemTime(2_000);
      store.getState().applyHistoryPage("b", { events: [event("b", 1, 390)], cursor: "b", hasMore: true });
      // `a` is opened again, so `b` is now the least recently viewed.
      vi.setSystemTime(3_000);
      store.getState().touchHistory("a");
      vi.setSystemTime(4_000);
      store.getState().applyHistoryPage("c", { events: [event("c", 1, 390)], cursor: "c", hasMore: true });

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
      store.getState().applyHistoryPage(id, { events: [event(id, 1, 390)], cursor: id, hasMore: true });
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
    expect(historyEvictions(history, "keep", 1500)).toEqual(["old"]);
    expect(historyEvictions(history, "keep", 1000)).toEqual(["old", "mid"]);
    expect(historyEvictions(history, "keep", 2000)).toEqual([]);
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
});
