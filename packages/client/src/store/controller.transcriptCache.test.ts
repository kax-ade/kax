import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";
import type { CachedTranscript, RelaySnapshotStore } from "./relaySnapshot.js";

/**
 * The copy of a conversation kept for the next first open (`scheduleTranscriptWrite`) and read back
 * for it (`readCachedTranscript`).
 *
 * Its own file, with a bare engine and an in-memory snapshot store, because what is under test is
 * which context writes, what it writes, and when - not the transport or the disk.
 */
function makeEngine() {
  const handlers = new Set<(e: any) => void>();
  return {
    send: vi.fn(() => true),
    onEvent(fn: any) {
      handlers.add(fn);
      return () => handlers.delete(fn);
    },
    sendBinary: vi.fn(() => false),
    onBinary: vi.fn(() => () => {}),
    canReceiveBinary: () => true,
    connect: vi.fn(),
    connectWith: vi.fn(),
    disconnect: vi.fn(),
    transportInfo: () => undefined,
    status: () => "connected" as const,
    emit(e: any) {
      for (const fn of [...handlers]) fn(e);
    },
  };
}

function memorySnapshots() {
  const held = new Map<string, CachedTranscript>();
  const key = (serverId: string, machineId: string, sessionId: string) => `${serverId}|${machineId}|${sessionId}`;
  const store: RelaySnapshotStore & { held: typeof held } = {
    held,
    load: vi.fn(async () => undefined),
    save: vi.fn(async () => {}),
    loadTranscript: vi.fn(async (s, m, id) => held.get(key(s, m, id))),
    saveTranscript: vi.fn(async (s, m, id, transcript) => {
      held.set(key(s, m, id), transcript);
    }),
    prune: vi.fn(async () => {}),
    pruneOldest: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
  };
  return store;
}

function harness() {
  const engine = makeEngine();
  const store = createSessionStore();
  const snapshots = memorySnapshots();
  const controller = createController(store, engine as any, { snapshots });
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: [{
      sessionId: "s-1", machineId: "m-1", vendor: "claude", adapterId: "claude-tail", cwd: "/repo",
      state: "dead", status: "idle", lastSeq: 1,
      createdAt: "2026-08-20T10:00:00.000Z", modifiedAt: "2026-08-20T10:00:00.000Z",
    } as any],
  } as any);
  const sent = () => (engine.send.mock.calls.at(-1) as unknown as any[] | undefined)?.[0];
  return { engine, controller, store, snapshots, sent };
}

const text = (event: { event: { data?: unknown } }) => (event.event.data as { text: string }).text;

afterEach(() => {
  vi.useRealTimers();
});

describe("the transcript copy kept for the next first open", () => {
  it("rewarms legacy replay copies instead of painting their different layout", async () => {
    const { controller, snapshots } = harness();
    const events = [{ type: "session.event" as const, sessionId: "s-1", seq: 0, ts: "2026-10-01T10:00:00Z",
      event: { kind: "assistant_text" as const, data: { text: "legacy" } } }];
    snapshots.held.set("local|m-1|s-1", { takenAt: 0, events });
    await expect(controller.readCachedTranscriptView!("s-1")).resolves.toBeUndefined();
    await expect(controller.readCachedTranscript!("s-1")).resolves.toEqual(events);
    controller.dispose?.();
  });

  it("keeps the indexed presentation instead of a later replay notice", async () => {
    vi.useFakeTimers();
    const { controller, engine, store, snapshots } = harness();
    store.getState().setConnection("connected");
    const events = [{ type: "session.event" as const, sessionId: "s-1", seq: 0, ts: "2026-10-01T10:00:00Z",
      event: { kind: "assistant_text" as const, data: { text: "preview" } } }];
    const preview = { seq: 0, ts: events[0]!.ts, event: events[0]!.event };
    const rounds = [{ id: "r", head: preview, tail: preview, response: preview, startedAt: preview.ts,
      endedAt: preview.ts, complete: true, toolCalls: 0, truncated: false }];
    controller.cacheTranscriptView!("s-1", "local", { takenAt: 0, events, rounds });
    engine.emit({ type: "session.event", sessionId: "s-1", seq: 1, ts: preview.ts,
      event: { kind: "status", data: { phase: "informational", detail: "Goal paused" } } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshots.held.get("local|m-1|s-1")?.events).toEqual(events);
    await expect(controller.readCachedTranscriptView!("s-1")).resolves.toMatchObject({ events, rounds });
    engine.emit({ type: "session.event", sessionId: "s-1", seq: 2, ts: preview.ts,
      event: { kind: "assistant_text", data: { text: "background update" } } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshots.held.get("local|m-1|s-1")?.rounds).toBeUndefined();
    expect(snapshots.held.get("local|m-1|s-1")?.events.at(-1)?.event.data).toEqual({ text: "background update" });
    controller.dispose?.();
  });

  /**
   * A mirrored conversation's ring holds only its last few dozen events; the rest of the pane is
   * history pages. A copy of the ring alone would paint a sliver, so what is kept is the two joined -
   * history first, the ring's overlap cut on the vendor's clock.
   */
  it("keeps the history pages joined to the ring, for a local daemon", async () => {
    vi.useFakeTimers();
    const { controller, engine, store, snapshots, sent } = harness();
    store.getState().setConnection("connected");
    const page = controller.loadOlderHistory("s-1");
    engine.emit({
      type: "session.history.result", requestId: sent().requestId, machineId: "m-1", sessionId: "s-1",
      events: [
        { seq: 4000, ts: "2026-08-20T10:00:00.000Z", event: { kind: "user_message", data: { text: "from history" } } },
        { seq: 4100, ts: "2026-08-20T10:00:05.000Z", event: { kind: "assistant_text", data: { text: "in both" } } },
      ],
      hasMore: false,
    });
    await page;
    engine.emit({
      type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-08-20T10:00:05.000Z",
      event: { kind: "assistant_text", data: { text: "in both" } },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const kept = snapshots.held.get("local|m-1|s-1");
    expect(kept?.events.map(text)).toEqual(["from history", "in both"]);
    await expect(controller.readCachedTranscript!("s-1")).resolves.toHaveLength(2);
    expect(snapshots.pruneOldest).toHaveBeenCalledWith("local", expect.any(Number));
    controller.dispose?.();
  });

  it("keeps nothing while the local daemon is not connected", async () => {
    vi.useFakeTimers();
    const { controller, engine, store, snapshots } = harness();
    store.getState().setConnection("disconnected");
    engine.emit({
      type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-08-20T10:00:05.000Z",
      event: { kind: "assistant_text", data: { text: "held" } },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshots.saveTranscript).not.toHaveBeenCalled();
    controller.dispose?.();
  });

  it("answers a miss for a session it kept nothing of, and for one it cannot place", async () => {
    const { controller } = harness();
    await expect(controller.readCachedTranscript!("s-1")).resolves.toBeUndefined();
    await expect(controller.readCachedTranscript!("unknown")).resolves.toBeUndefined();
    controller.dispose?.();
  });
});
