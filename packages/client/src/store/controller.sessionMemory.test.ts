import { afterEach, expect, it, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";
import { emptyContext } from "./context.js";
import type { SessionEventMsg } from "@cadre/protocol";
import type { CachedTranscript, RelaySnapshotStore } from "./relaySnapshot.js";

function harness() {
  const listeners = new Set<(event: any) => void>();
  const engine = {
    send: vi.fn((_frame: any) => true), onEvent: (fn: any) => { listeners.add(fn); return () => listeners.delete(fn); },
    sendBinary: vi.fn(() => false), onBinary: vi.fn(() => () => {}), canReceiveBinary: () => true,
    connect: vi.fn(), connectWith: vi.fn(), disconnect: vi.fn(), transportInfo: () => undefined,
    status: () => "connected" as const,
    emit: (event: any) => { for (const fn of listeners) fn(event); },
  };
  const snapshots: RelaySnapshotStore = {
    load: vi.fn(async () => undefined), save: vi.fn(async () => {}),
    loadTranscript: vi.fn(async () => undefined), saveTranscript: vi.fn(async () => {}),
    prune: vi.fn(async () => {}), pruneOldest: vi.fn(async () => {}), clear: vi.fn(async () => {}),
  };
  const store = createSessionStore();
  const controller = createController(store, engine as any, { snapshots, historyPrefetch: false });
  store.getState().setConnection("connected");
  engine.emit({ type: "session.list.result", sessions: ["a", "b"].map((sessionId) => ({
    sessionId, machineId: "m", vendor: "claude", adapterId: "claude-tail", cwd: "/repo",
    state: "dead", status: "idle", lastSeq: 0, createdAt: "2026-11-05T00:00:00Z", modifiedAt: "2026-11-05T00:00:00Z",
  })) });
  const event = (sessionId: string, seq = 1): SessionEventMsg => ({ type: "session.event", sessionId, seq,
    ts: "2026-11-05T00:00:00Z", event: { kind: "assistant_text", data: { text: `payload ${sessionId} ${seq}` } } });
  return { engine, store, controller, snapshots, event };
}

afterEach(() => { vi.useRealTimers(); });

it("releases closed transcript, history and review payloads, keeping another pane and the roster", async () => {
  vi.useFakeTimers();
  const { engine, store, controller, snapshots, event } = harness();
  controller.attach("a");
  controller.attach("a");
  controller.attach("b");
  engine.emit(event("a"));
  engine.emit(event("b"));
  await vi.advanceTimersByTimeAsync(20);
  store.getState().applyHistoryPage("a", { events: [event("a", 0)], hasMore: false });
  store.setState({ roundHistoryViews: new Map([[JSON.stringify(["local", "a"]), [event("a")]]]) });
  controller.detach("a");
  expect(store.getState().transcripts.get("a")).toHaveLength(1);
  controller.detach("a");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(store.getState().transcripts.has("a")).toBe(false);
  expect(store.getState().history.has("a")).toBe(false);
  expect(store.getState().roundHistoryViews.size).toBe(0);
  expect(store.getState().sessions.has("a")).toBe(true);
  expect(store.getState().transcripts.get("b")).toHaveLength(1);
  expect(snapshots.saveTranscript).toHaveBeenCalledWith("local", "m", "a", expect.objectContaining({ events: expect.any(Array) }));
  controller.dispose?.();
});

it("ignores history and replay arriving after close, and fetches a fresh page on reopen", async () => {
  vi.useFakeTimers();
  const { engine, store, controller, event } = harness();
  controller.attach("a");
  const read = controller.loadOlderHistory("a");
  const command = engine.send.mock.calls.at(-1)![0] as any;
  controller.detach("a");
  engine.emit(event("a"));
  engine.emit({ type: "session.history.result", sessionId: "a", machineId: "m", requestId: command.requestId,
    events: [{ seq: 0, ts: event("a").ts, event: event("a").event }], hasMore: false });
  await read;
  await vi.advanceTimersByTimeAsync(20);
  expect(store.getState().transcripts.has("a")).toBe(false);
  expect(store.getState().history.has("a")).toBe(false);
  controller.attach("a");
  engine.emit(event("a", 2));
  await vi.advanceTimersByTimeAsync(20);
  expect(store.getState().transcripts.get("a")?.map((e) => e.seq)).toEqual([2]);
  const next = controller.loadOlderHistory("a");
  const fresh = engine.send.mock.calls.at(-1)![0] as any;
  expect(fresh.type).toBe("session.history");
  expect(fresh.before).toBeUndefined();
  engine.emit({ type: "session.history.result", sessionId: "a", machineId: "m", requestId: fresh.requestId,
    events: [], hasMore: false });
  await next;
  controller.dispose?.();
});

it("does not let a pre-close page complete a newly reopened session's history", async () => {
  vi.useFakeTimers();
  const { engine, store, controller, event } = harness();
  controller.attach("a");
  const read = controller.loadOlderHistory("a");
  const command = engine.send.mock.calls.at(-1)![0] as any;
  controller.detach("a");
  controller.attach("a");
  const next = controller.loadOlderHistory("a");
  const fresh = engine.send.mock.calls.at(-1)![0] as any;
  expect(fresh.requestId).not.toBe(command.requestId);
  engine.emit({ type: "session.history.result", sessionId: "a", machineId: "m", requestId: command.requestId,
    events: [{ seq: 0, ts: event("a").ts, event: event("a").event }], hasMore: false });
  await read;
  expect(store.getState().history.has("a")).toBe(false);
  expect(controller.loadOlderHistory("a")).toBe(next);
  engine.emit({ type: "session.history.result", sessionId: "a", machineId: "m", requestId: fresh.requestId,
    events: [{ seq: 2, ts: event("a").ts, event: event("a", 2).event }], hasMore: false });
  await next;
  expect(store.getState().history.get("a")?.events.map((e) => e.seq)).toEqual([2]);
  controller.dispose?.();
});

it("releases the context the pane attached in when a scope changes before cleanup", async () => {
  vi.useFakeTimers();
  const { engine, store, controller, event } = harness();
  controller.attach("a");
  engine.emit(event("a"));
  await vi.advanceTimersByTimeAsync(20);
  const other = emptyContext("relay", "other");
  other.sessions.set("a", store.getState().sessions.get("a")!);
  store.setState({ contexts: new Map([...store.getState().contexts, ["other", other]]) });
  store.getState().setActiveScope({ contextId: "other" });
  store.getState().applySessionEvents([event("a", 2)]);
  controller.detach("a");
  expect(store.getState().contexts.get("local")?.transcripts.has("a")).toBe(false);
  expect(store.getState().transcripts.get("a")?.[0]?.seq).toBe(2);
  controller.dispose?.();
});

it("saves the indexed preview before releasing it on a fast close", async () => {
  vi.useFakeTimers();
  const { controller, snapshots, event } = harness();
  controller.attach("a");
  const preview: CachedTranscript = { takenAt: 0, events: [event("a")], rounds: [] };
  controller.cacheTranscriptView!("a", "local", preview);
  controller.detach("a");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(snapshots.saveTranscript).toHaveBeenCalledWith("local", "m", "a", expect.objectContaining({ rounds: [] }));
  controller.dispose?.();
});

it("discards a closed preview even when both its old and new replay revisions are empty", async () => {
  vi.useFakeTimers();
  const { controller, engine, snapshots, event } = harness();
  controller.attach("a");
  controller.cacheTranscriptView!("a", "local", { takenAt: 0, events: [event("a")], rounds: [] });
  controller.detach("a");
  controller.attach("a");
  engine.emit({ ...event("a", 2), event: { kind: "status", data: { phase: "informational", detail: "new replay" } } });
  await vi.advanceTimersByTimeAsync(10_000);
  const saved = vi.mocked(snapshots.saveTranscript).mock.calls.at(-1)![3];
  expect(saved.events[0]!.event.kind).toBe("status");
  expect(saved.rounds).toBeUndefined();
  controller.dispose?.();
});
