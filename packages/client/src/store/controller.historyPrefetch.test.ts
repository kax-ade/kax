import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { emptyContext } from "./context.js";
import { createController, HISTORY_PREFETCH_DELAY_MS, OPENING_CANONICAL_HEAD_START_MS } from "./controller.js";
import { HISTORY_SESSION_MAX_BYTES, HISTORY_TOTAL_MAX_BYTES } from "./historyBudget.js";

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

  it("reads nothing more in the background for a capped session, but still answers a scroll up", async () => {
    const { engine, store, controller, historyCommands, answer } = harness();
    engine.emit(roster("s-1"));
    store.getState().patchContext(store.getState().active.contextId, (ctx) => {
      ctx.history.set("s-1", { events: [], cursor: "c", hasMore: true, capped: true });
    });
    controller.attach("s-1");
    await tick();
    expect(historyCommands()).toHaveLength(0);
    await expect(controller.loadOlderHistory("s-1", { background: true })).resolves.toEqual({ fetched: 0, hasMore: true });
    expect(historyCommands()).toHaveLength(0);
    // The reader scrolls up: the cap bounds background reading, not how far a person may scroll.
    const scrolled = controller.loadOlderHistory("s-1");
    expect(historyCommands()).toHaveLength(1);
    expect(historyCommands()[0].before).toBe("c");
    answer(historyCommands()[0], { seqs: [5], hasMore: false });
    await expect(scrolled).resolves.toEqual({ fetched: 1, hasMore: false });
    controller.dispose?.();
  });

  it("keeps the background reader stopped after a scrolled-in page lands on a capped chat", async () => {
    const { engine, store, controller, historyCommands, answer } = harness();
    engine.emit(roster("s-1"));
    store.getState().patchContext(store.getState().active.contextId, (ctx) => {
      ctx.history.set("s-1", { events: [], cursor: "c", hasMore: true, capped: true, bytes: HISTORY_SESSION_MAX_BYTES });
    });
    controller.attach("s-1");
    const scrolled = controller.loadOlderHistory("s-1");
    answer(historyCommands()[0], { seqs: [5], cursor: "c2", hasMore: true });
    await scrolled;
    expect(store.getState().history.get("s-1")?.capped).toBe(true);
    await tick();
    await tick();
    expect(historyCommands()).toHaveLength(1);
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

  it("keeps a read queued again while a failing page was in flight", async () => {
    const { engine, store, controller, historyCommands, answer } = harness();
    engine.emit(roster("s-1"));
    controller.attach("s-1");
    await tick();
    // The connection comes back while the first page is still out: the roster queues it again.
    engine.emit(roster("s-1"));
    answer(historyCommands()[0], { seqs: [], hasMore: false, error: "connection lost" });
    await tick();
    expect(historyCommands()).toHaveLength(2);
    expect(store.getState().historyReading.has("s-1")).toBe(true);
    controller.dispose?.();
  });

  it("gives a session re-queued during its page one turn, not two", async () => {
    const { engine, controller, historyCommands, answer } = harness();
    engine.emit(roster("s-1"));
    engine.emit(roster("s-2"));
    controller.attach("s-1");
    controller.attach("s-2");
    await tick();
    expect(historyCommands().map((cmd) => cmd.sessionId)).toEqual(["s-1"]);
    engine.emit(roster("s-1"));
    answer(historyCommands()[0], { seqs: [900], cursor: "c1", hasMore: true });
    await tick();
    answer(historyCommands()[1], { seqs: [900], cursor: "c1", hasMore: true });
    await tick();
    expect(historyCommands().map((cmd) => cmd.sessionId)).toEqual(["s-1", "s-2", "s-1"]);
    controller.dispose?.();
  });

  it("applies a page to the context it was asked for in", async () => {
    const { engine, store, controller, historyCommands, answer } = harness();
    engine.emit(roster("s-1"));
    const page = controller.loadOlderHistory("s-1");
    const asked = store.getState().active.contextId;
    store.setState({ contexts: new Map([...store.getState().contexts, ["other", emptyContext("relay", "other")]]) });
    store.getState().patchContext("other", (ctx) => { ctx.sessions.set("s-1", { sessionId: "s-1", machineId: "m-1" } as never); });
    store.setState({ active: { contextId: "other" } } as never);
    answer(historyCommands()[0], { seqs: [5], hasMore: false });
    await page;
    expect(store.getState().contexts.get(asked)?.history.get("s-1")?.events).toHaveLength(1);
    expect(store.getState().contexts.get("other")?.history.has("s-1")).toBe(false);
    controller.dispose?.();
  });

  it("asks for no page once open chats alone fill the total budget", async () => {
    const { engine, store, controller, historyCommands, answer } = harness();
    engine.emit(roster("s-1"));
    engine.emit(roster("s-2"));
    controller.attach("s-2");
    await tick();
    expect(historyCommands().map((cmd) => cmd.sessionId)).toEqual(["s-2"]);
    // The page lands, and s-2 (open) now holds the whole budget: nothing can be evicted for more.
    answer(historyCommands()[0], { seqs: [900], cursor: "c", hasMore: true });
    store.getState().patchContext(store.getState().active.contextId, (ctx) => {
      ctx.history.set("s-2", { ...ctx.history.get("s-2")!, bytes: HISTORY_TOTAL_MAX_BYTES });
    });
    controller.attach("s-1");
    await tick();
    await tick();
    await tick();
    expect(historyCommands().map((cmd) => cmd.sessionId)).toEqual(["s-2"]);
    controller.dispose?.();
  });

  it("resumes a chat refused for room once the chat holding the budget closes", async () => {
    const { engine, store, controller, historyCommands, answer } = harness();
    engine.emit(roster("s-1"));
    engine.emit(roster("s-2"));
    controller.attach("s-2");
    await tick();
    answer(historyCommands()[0], { seqs: [900], cursor: "c", hasMore: true });
    store.getState().patchContext(store.getState().active.contextId, (ctx) => {
      ctx.history.set("s-2", { ...ctx.history.get("s-2")!, bytes: HISTORY_TOTAL_MAX_BYTES });
    });
    controller.attach("s-1");
    await tick();
    expect(historyCommands().map((cmd) => cmd.sessionId)).toEqual(["s-2"]);
    // Closing s-2 makes its history evictable, so s-1 has room again.
    controller.detach("s-2");
    await tick();
    expect(historyCommands().map((cmd) => cmd.sessionId)).toEqual(["s-2", "s-1"]);
    controller.dispose?.();
  });

  it("still reads when the history filling the budget belongs to a closed chat", async () => {
    const { engine, store, controller, historyCommands } = harness();
    engine.emit(roster("s-1"));
    engine.emit(roster("s-2"));
    store.getState().patchContext(store.getState().active.contextId, (ctx) => {
      ctx.history.set("s-2", { events: [], cursor: "c", hasMore: true, bytes: HISTORY_TOTAL_MAX_BYTES });
    });
    controller.attach("s-1");
    await tick();
    expect(historyCommands().map((cmd) => cmd.sessionId)).toEqual(["s-1"]);
    controller.dispose?.();
  });

  it("says nothing is being read once the controller is disposed", async () => {
    const { engine, store, controller } = harness();
    engine.emit(roster("s-1"));
    controller.attach("s-1");
    expect(store.getState().historyReading.has("s-1")).toBe(true);
    controller.dispose?.();
    expect(store.getState().historyReading.size).toBe(0);
  });
});

describe("cold-open round prefetch and history coordination", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const roundCommands = (engine: ReturnType<typeof makeEngine>) =>
    engine.send.mock.calls.map((call) => call[0]).filter((frame) => frame?.type === "session.rounds");

  const canonicalSummary = (id: string) => ({
    id,
    revision: "rev-1",
    head: { seq: 0, ts: "2026-10-20T10:00:00.000Z", event: { kind: "user_message", data: { text: "hi" } } },
    tail: { seq: 1, ts: "2026-10-20T10:00:01.000Z", event: { kind: "assistant_text", data: { text: "hello" } } },
    prompt: { seq: 0, ts: "2026-10-20T10:00:00.000Z", event: { kind: "user_message", data: { text: "hi" } } },
    response: { seq: 1, ts: "2026-10-20T10:00:01.000Z", event: { kind: "assistant_text", data: { text: "hello" } } },
    startedAt: "2026-10-20T10:00:00.000Z",
    endedAt: "2026-10-20T10:00:01.000Z",
    complete: true,
    toolCalls: 0,
    truncated: false,
    outcome: "done" as const,
  });

  it("prefetches recent:opening on openSession, exposes peekSessionRounds, and skips duplicate recent: on canonical replies", async () => {
    const { engine, store, controller } = harness();
    store.getState().setConnection("connected");
    engine.emit(roster("s-1"));

    controller.openSession("s-1");
    expect(roundCommands(engine)).toHaveLength(1);
    expect(roundCommands(engine)[0].cursor).toBe("recent:opening");

    // Daemon answers with a canonical reply (no opening: prefix, has revision).
    const cmd = roundCommands(engine)[0];
    engine.emit({
      type: "session.rounds.result",
      requestId: cmd.requestId,
      machineId: "m-1",
      sessionId: "s-1",
      count: 1,
      rounds: [canonicalSummary("0:s-1")],
      events: [],
      hasMore: false,
    });
    await Promise.resolve();
    await Promise.resolve();

    // Peek returns the resolved opening page synchronously before consumption.
    expect(controller.peekSessionRounds?.("s-1", "recent:opening")?.rounds).toHaveLength(1);

    // Advancing past the head-start window must NOT fire a duplicate canonical recent: RPC.
    await vi.advanceTimersByTimeAsync(OPENING_CANONICAL_HEAD_START_MS + 50);
    expect(roundCommands(engine)).toHaveLength(1);

    // Consuming readOpeningRounds reuses the prefetched promise instead of sending another wire RPC.
    const reply = await controller.readOpeningRounds!("s-1");
    expect(reply.rounds).toHaveLength(1);
    expect(roundCommands(engine)).toHaveLength(1);
    controller.dispose?.();
  });

  it("cancels the canonical prefetch timer when SessionPanel calls readSessionRounds(recent:) directly", async () => {
    const { engine, store, controller } = harness();
    store.getState().setConnection("connected");
    engine.emit(roster("s-1"));

    controller.openSession("s-1");
    expect(roundCommands(engine).map((c) => c.cursor)).toEqual(["recent:opening"]);

    // Simulate a mounted panel calling readSessionRounds("recent:") before recent:opening returns.
    const canonicalPromise = controller.readSessionRounds!("s-1", undefined, "recent:", true);
    expect(roundCommands(engine).map((c) => c.cursor)).toEqual(["recent:opening", "recent:"]);

    // Provisional recent:opening reply arrives; it must NOT trigger a second recent: RPC.
    const openingCmd = roundCommands(engine)[0];
    engine.emit({
      type: "session.rounds.result",
      requestId: openingCmd.requestId,
      machineId: "m-1",
      sessionId: "s-1",
      count: 1,
      rounds: [{ ...canonicalSummary("opening:0:s-1"), id: "opening:0:s-1" }],
      events: [],
      hasMore: false,
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(roundCommands(engine).map((c) => c.cursor)).toEqual(["recent:opening", "recent:"]);

    const canonicalCmd = roundCommands(engine)[1];
    engine.emit({
      type: "session.rounds.result",
      requestId: canonicalCmd.requestId,
      machineId: "m-1",
      sessionId: "s-1",
      count: 1,
      rounds: [canonicalSummary("0:s-1")],
      events: [],
      hasMore: false,
    });
    expect((await canonicalPromise).rounds).toHaveLength(1);
    controller.dispose?.();
  });

  it("defers background session.history prefetch while round reads are in flight and resumes once settled", async () => {
    const { engine, store, controller, historyCommands } = harness();
    store.getState().setConnection("connected");
    engine.emit(roster("s-1"));
    controller.attach("s-1");

    const roundsRead = controller.readSessionRounds!("s-1", undefined, "recent:", true);
    await tick();
    expect(historyCommands()).toHaveLength(0);

    const cmd = roundCommands(engine)[0];
    engine.emit({
      type: "session.rounds.result",
      requestId: cmd.requestId,
      machineId: "m-1",
      sessionId: "s-1",
      count: 1,
      rounds: [canonicalSummary("0:s-1")],
      events: [],
      hasMore: false,
    });
    await roundsRead;
    await tick();
    expect(historyCommands()).toHaveLength(1);
    controller.dispose?.();
  });

  it("ignores late opening replies from a closed attempt after a fast detach and reopen", async () => {
    const { engine, store, controller } = harness();
    store.getState().setConnection("connected");
    engine.emit(roster("s-1"));

    controller.openSession("s-1");
    const firstOpening = roundCommands(engine)[0];
    expect(firstOpening.cursor).toBe("recent:opening");

    // Fast close + reopen before the first opening reply arrives.
    controller.attach("s-1");
    controller.detach("s-1");
    controller.openSession("s-1");
    expect(roundCommands(engine)).toHaveLength(2);

    // Late canonical reply for the old attempt must NOT cancel the new attempt's 100ms timer.
    engine.emit({
      type: "session.rounds.result",
      requestId: firstOpening.requestId,
      machineId: "m-1",
      sessionId: "s-1",
      count: 1,
      rounds: [canonicalSummary("0:s-1")],
      events: [],
      hasMore: false,
    });
    await vi.advanceTimersByTimeAsync(OPENING_CANONICAL_HEAD_START_MS + 10);
    expect(roundCommands(engine).map((c) => c.cursor)).toEqual(["recent:opening", "recent:opening", "recent:"]);
    controller.dispose?.();
  });

  it("sends recent:opening ahead of session.attach on openSession and supports gemini sessions", () => {
    const { engine, store, controller } = harness();
    store.getState().setConnection("connected");
    engine.emit({
      type: "session.list.result",
      sessions: [{ ...roster("s-g").sessions[0], sessionId: "s-g", vendor: "gemini" }],
    });

    controller.openSession("s-g");
    const types = engine.send.mock.calls.map((c) => c[0]?.type);
    const roundsIdx = types.indexOf("session.rounds");
    const attachIdx = types.indexOf("session.attach");
    expect(roundsIdx).toBeGreaterThanOrEqual(0);
    expect(attachIdx).toBeGreaterThan(roundsIdx);
    expect(roundCommands(engine)[0]?.cursor).toBe("recent:opening");
    controller.dispose?.();
  });

  it("holds background session.history across consecutive round-index pages until the terminal page settles", async () => {
    const { engine, store, controller, historyCommands } = harness();
    store.getState().setConnection("connected");
    engine.emit(roster("s-1"));
    controller.attach("s-1");

    const page1 = controller.readSessionRounds!("s-1", undefined, "recent:", true);
    const cmd1 = roundCommands(engine)[0];
    // First page finishes with hasMore: true (backfill page imminent).
    engine.emit({
      type: "session.rounds.result",
      requestId: cmd1.requestId,
      machineId: "m-1",
      sessionId: "s-1",
      count: 2,
      rounds: [canonicalSummary("1:s-1")],
      events: [],
      hasMore: true,
      cursor: "recent:1:s-1",
    });
    await page1;
    // Even if the history timer fires during the gap before page 2 is issued, it must yield.
    await vi.advanceTimersByTimeAsync(100);
    expect(historyCommands()).toHaveLength(0);

    // Second (terminal) page settles -> background history resumes cleanly.
    const page2 = controller.readSessionRounds!("s-1", undefined, "recent:1:s-1");
    const cmd2 = roundCommands(engine)[1];
    engine.emit({
      type: "session.rounds.result",
      requestId: cmd2.requestId,
      machineId: "m-1",
      sessionId: "s-1",
      count: 2,
      rounds: [canonicalSummary("0:s-1")],
      events: [],
      hasMore: false,
    });
    await page2;
    await tick();
    expect(historyCommands()).toHaveLength(1);
    controller.dispose?.();
  });

  it("bounds history yield so an unrelated machine or long round read cannot starve pumpHistory", async () => {
    const { engine, store, controller, historyCommands } = harness();
    store.getState().setConnection("connected");
    engine.emit({
      type: "session.list.result",
      sessions: [
        { ...roster("s-1").sessions[0], sessionId: "s-1", machineId: "m-1" },
        { ...roster("s-2").sessions[0], sessionId: "s-2", machineId: "m-2" },
      ],
    });

    // Pending round read on m-2 must NOT block background history on m-1.
    void controller.readSessionRounds!("s-2", undefined, "recent:", true).catch(() => {});
    controller.attach("s-1");
    await tick();
    expect(historyCommands().map((c) => c.sessionId)).toEqual(["s-1"]);
    controller.dispose?.();
  });
});
