import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { createController, HISTORY_PREFETCH_DELAY_MS } from "./controller.js";

/**
 * The background history reader: an attached session's history is paged to its start without the
 * reader scrolling, so the Summary's plan does not depend on where the scroll bar happens to be.
 */
function makeEngine() {
  const handlers = new Set<(e: any) => void>();
  return {
    send: vi.fn((_frame: any) => true),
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

const roster = (sessionId: string) => ({
  type: "session.list.result",
  sessions: [
    {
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
    },
  ],
});

function harness() {
  const engine = makeEngine();
  const store = createSessionStore();
  const controller = createController(store, engine as any);
  const historyCommands = () => engine.send.mock.calls.map((call) => call[0]).filter((frame) => frame?.type === "session.history");
  const answer = (cmd: any, reply: { seqs: number[]; cursor?: string; hasMore: boolean; error?: string }) =>
    engine.emit({
      type: "session.history.result",
      requestId: cmd.requestId,
      machineId: "m-1",
      sessionId: cmd.sessionId,
      events: reply.seqs.map((seq) => ({ seq, ts: "2026-10-20T10:00:00.000Z", event: { kind: "assistant_text", data: { text: `at ${seq}` } } })),
      ...(reply.cursor === undefined ? {} : { cursor: reply.cursor }),
      hasMore: reply.hasMore,
      ...(reply.error === undefined ? {} : { error: reply.error }),
    });
  return { engine, store, controller, historyCommands, answer };
}

/** Let the pause before a page elapse, and the promise chain after a reply settle. */
async function tick() {
  await vi.advanceTimersByTimeAsync(HISTORY_PREFETCH_DELAY_MS + 1);
}

describe("background history reader", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("pages an attached session to its start, one page at a time, marking it as reading", async () => {
    const { engine, store, controller, historyCommands, answer } = harness();
    engine.emit(roster("s-1"));
    controller.attach("s-1");
    expect(historyCommands()).toHaveLength(0);

    await tick();
    expect(historyCommands()).toHaveLength(1);
    expect(historyCommands()[0].before).toBeUndefined();
    expect(store.getState().historyReading.has("s-1")).toBe(true);

    answer(historyCommands()[0], { seqs: [9000], cursor: "c1", hasMore: true });
    await tick();
    expect(historyCommands()).toHaveLength(2);
    expect(historyCommands()[1].before).toBe("c1");

    answer(historyCommands()[1], { seqs: [10], hasMore: false });
    await tick();
    await tick();
    expect(historyCommands()).toHaveLength(2);
    expect(store.getState().history.get("s-1")).toMatchObject({ hasMore: false });
    expect(store.getState().history.get("s-1")?.events.map((e) => e.seq)).toEqual([10, 9000]);
    expect(store.getState().historyReading.has("s-1")).toBe(false);
    controller.dispose?.();
  });

  it("stops reading a session once its last panel detaches", async () => {
    const { engine, store, controller, historyCommands, answer } = harness();
    engine.emit(roster("s-1"));
    controller.attach("s-1");
    await tick();
    controller.detach("s-1");
    expect(store.getState().historyReading.has("s-1")).toBe(false);
    answer(historyCommands()[0], { seqs: [9000], cursor: "c1", hasMore: true });
    await tick();
    await tick();
    expect(historyCommands()).toHaveLength(1);
    controller.dispose?.();
  });

  it("starts a session attached before the roster could route it once the roster arrives", async () => {
    const { engine, controller, historyCommands } = harness();
    controller.attach("s-1");
    await tick();
    expect(historyCommands()).toHaveLength(0);
    engine.emit(roster("s-1"));
    await tick();
    expect(historyCommands()).toHaveLength(1);
    controller.dispose?.();
  });

  it("gives up on a session whose page fails, without retrying it", async () => {
    const { engine, store, controller, historyCommands, answer } = harness();
    engine.emit(roster("s-1"));
    controller.attach("s-1");
    await tick();
    answer(historyCommands()[0], { seqs: [], hasMore: false, error: "no transcript" });
    await tick();
    await tick();
    expect(historyCommands()).toHaveLength(1);
    expect(store.getState().historyReading.has("s-1")).toBe(false);
    controller.dispose?.();
  });

  it("reads nothing more for a session the memory budget capped", async () => {
    const { engine, store, controller, historyCommands } = harness();
    engine.emit(roster("s-1"));
    store.getState().patchContext(store.getState().active.contextId, (ctx) => {
      ctx.history.set("s-1", { events: [], cursor: "c", hasMore: true, capped: true });
    });
    controller.attach("s-1");
    await tick();
    expect(historyCommands()).toHaveLength(0);
    await expect(controller.loadOlderHistory("s-1")).resolves.toEqual({ fetched: 0, hasMore: true });
    expect(historyCommands()).toHaveLength(0);
    controller.dispose?.();
  });

  it("shares one in-flight page between the background reader and a scroll to the top", async () => {
    const { engine, controller, historyCommands, answer } = harness();
    engine.emit(roster("s-1"));
    const first = controller.loadOlderHistory("s-1");
    const second = controller.loadOlderHistory("s-1");
    expect(historyCommands()).toHaveLength(1);
    answer(historyCommands()[0], { seqs: [5], hasMore: false });
    await expect(first).resolves.toEqual({ fetched: 1, hasMore: false });
    await expect(second).resolves.toEqual({ fetched: 1, hasMore: false });
    controller.dispose?.();
  });
});
