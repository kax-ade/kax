import { describe, expect, it, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

/**
 * `session.history`, the command that reaches transcript older than the replay ring holds.
 *
 * Its own file rather than a block in `controller.fs.test.ts`, for the reason
 * `controller.models.test.ts` gives: that file's fake `send` is a bare `vi.fn()` and so returns
 * `undefined`, which this command reads as "the frame never left" and rejects on instantly. The
 * test would be measuring the fake.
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

function harness(options: { fsTimeoutMs?: number } = {}) {
  const engine = makeEngine();
  const store = createSessionStore();
  const controller = createController(store, engine as any, options);
  const sent = () => (engine.send.mock.calls.at(-1) as unknown as any[] | undefined)?.[0];
  return { engine, controller, sent, store };
}

/** A session on the roster, so `loadOlderHistory` can find the machine to address. */
function seedSession(store: ReturnType<typeof createSessionStore>, sessionId: string) {
  store.getState().applyEvent({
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
        createdAt: "2026-08-20T10:00:00.000Z",
        modifiedAt: "2026-08-20T10:00:00.000Z",
      } as any,
    ],
  } as any);
}

/** One history event as the daemon sends it: `seq` is a transcript byte offset. */
function page(seqs: number[]) {
  return seqs.map((seq) => ({
    seq,
    ts: "2026-08-20T10:00:00.000Z",
    event: { kind: "user_message" as const, data: { text: `at ${seq}` } },
  }));
}

describe("controller session.history", () => {
  it("round index and details correlate independently, validate identity, and propagate a refusal", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");
    const index = controller.readSessionRounds!("s-1");
    const indexCmd = sent();
    const detail = controller.readSessionRounds!("s-1", "round-1", "older");
    const detailCmd = sent();
    expect(detailCmd).toMatchObject({ type: "session.rounds", sessionId: "s-1", machineId: "m-1", roundId: "round-1", cursor: "older" });
    engine.emit({ type: "session.rounds.result", machineId: "m-1", sessionId: "s-1", requestId: detailCmd.requestId, roundId: "round-1", count: 1, rounds: [], events: page([4000]), hasMore: false });
    await expect(detail).resolves.toMatchObject({ events: page([4000]) });
    engine.emit({ type: "session.rounds.result", machineId: "m-1", sessionId: "s-1", requestId: indexCmd.requestId, count: 0, rounds: [], events: [], hasMore: false, error: "refused" });
    await expect(index).rejects.toThrow("refused");
    const bad = controller.readSessionRounds!("s-1", "round-1");
    engine.emit({ type: "session.rounds.result", machineId: "m-1", sessionId: "other", requestId: sent().requestId, roundId: "round-1", count: 0, rounds: [], events: [], hasMore: false });
    await expect(bad).rejects.toThrow("different session or round");
    controller.dispose?.();
  });

  it("disposal rejects an outstanding round read immediately", async () => {
    const { controller, store } = harness();
    seedSession(store, "s-1");
    const read = controller.readSessionRounds!("s-1");
    controller.dispose?.();
    await expect(read).rejects.toThrow("disposed");
  });
  /** The command carries the machine, the session, and no cursor on the first page. */
  it("asks the session's machine for the newest window when nothing is held", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");

    const p = controller.loadOlderHistory("s-1");
    const cmd = sent();
    expect(cmd.type).toBe("session.history");
    expect(cmd.machineId).toBe("m-1");
    expect(cmd.sessionId).toBe("s-1");
    expect(cmd.before).toBeUndefined();

    engine.emit({
      type: "session.history.result",
      requestId: cmd.requestId,
      machineId: "m-1",
      sessionId: "s-1",
      events: page([4000, 4100]),
      cursor: "4000:s-1",
      hasMore: true,
    });
    await expect(p).resolves.toEqual({ fetched: 2, hasMore: true });

    const held = store.getState().history.get("s-1");
    expect(held?.events.map((e) => e.seq)).toEqual([4000, 4100]);
    expect(held?.cursor).toBe("4000:s-1");
    expect(held?.hasMore).toBe(true);
  });

  /**
   * **The second page carries the cursor the first one issued, and lands in front of it.**
   *
   * Prepending is the whole point: each page is *older* than the last. Reverse the concatenation in
   * `applyHistoryPage` and this goes red, with the conversation rendering back to front.
   */
  it("pages further back with the held cursor and prepends what arrives", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");

    const first = controller.loadOlderHistory("s-1");
    const firstCmd = sent();
    engine.emit({
      type: "session.history.result",
      requestId: firstCmd.requestId,
      machineId: "m-1",
      sessionId: "s-1",
      events: page([4000, 4100]),
      cursor: "4000:s-1",
      hasMore: true,
    });
    await first;

    const second = controller.loadOlderHistory("s-1");
    const secondCmd = sent();
    expect(secondCmd.before).toBe("4000:s-1", );
    engine.emit({
      type: "session.history.result",
      requestId: secondCmd.requestId,
      machineId: "m-1",
      sessionId: "s-1",
      events: page([0, 900]),
      hasMore: false,
    });
    await expect(second).resolves.toEqual({ fetched: 2, hasMore: false });

    const held = store.getState().history.get("s-1");
    expect(held?.events.map((e) => e.seq)).toEqual([0, 900, 4000, 4100]);
    expect(held?.cursor).toBeUndefined();
    expect(held?.hasMore).toBe(false);
  });

  /**
   * **Once the start of the conversation is reached, no further round trip is made.**
   *
   * The transcript calls this from a scroll listener, so it is called many times a second while the
   * reader sits at the top. Drop the `!held.hasMore` guard and every one of those is a command on
   * the wire and a page the daemon reads off disk.
   */
  it("stops asking once a page has reported the start of the conversation", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");

    const first = controller.loadOlderHistory("s-1");
    engine.emit({
      type: "session.history.result",
      requestId: sent().requestId,
      machineId: "m-1",
      sessionId: "s-1",
      events: page([0]),
      hasMore: false,
    });
    await first;

    const before = engine.send.mock.calls.length;
    await expect(controller.loadOlderHistory("s-1")).resolves.toEqual({ fetched: 0, hasMore: false });
    await expect(controller.loadOlderHistory("s-1")).resolves.toEqual({ fetched: 0, hasMore: false });
    expect(engine.send.mock.calls.length).toBe(before);
  });

  /**
   * A page whose seqs are already held costs a comparison rather than a duplicated message.
   *
   * `seq` is a transcript byte offset, so it is stable across windows — which is what makes this
   * de-duplication sound rather than a guess. Two windows that overlap describe the same records
   * with the same numbers.
   */
  it("de-duplicates an overlapping page on seq", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");

    const first = controller.loadOlderHistory("s-1");
    engine.emit({
      type: "session.history.result",
      requestId: sent().requestId,
      machineId: "m-1",
      sessionId: "s-1",
      events: page([4000, 4100]),
      cursor: "4000:s-1",
      hasMore: true,
    });
    await first;

    const second = controller.loadOlderHistory("s-1");
    engine.emit({
      type: "session.history.result",
      requestId: sent().requestId,
      machineId: "m-1",
      sessionId: "s-1",
      events: page([3000, 4000]),
      cursor: "3000:s-1",
      hasMore: true,
    });
    await second;

    expect(store.getState().history.get("s-1")?.events.map((e) => e.seq)).toEqual([3000, 4000, 4100]);
  });

  /**
   * **A carried `error` rejects rather than resolving as an empty page.**
   *
   * "There is nothing older" ends the scroll-up for good; "this machine would not say" is a
   * failure. Resolve both as `{ fetched: 0 }` and a momentarily unreadable transcript stops paging
   * permanently.
   */
  it("rejects a reply that carries an error, and leaves nothing held", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");

    const p = controller.loadOlderHistory("s-1");
    engine.emit({
      type: "session.history.result",
      requestId: sent().requestId,
      machineId: "m-1",
      sessionId: "s-1",
      events: [],
      hasMore: false,
      error: "no transcript on this machine for that session",
    });
    await expect(p).rejects.toThrow(/no transcript/);
    expect(store.getState().history.get("s-1")).toBeUndefined();
  });

  /**
   * **Correlated strictly, with no positional fallback.**
   *
   * One client holds a connection per machine under fan-out, so settling the oldest pending entry
   * would prepend one conversation's history into another's transcript — silently.
   */
  it("ignores a result whose requestId it never issued", async () => {
    const { controller, engine, sent, store } = harness({ fsTimeoutMs: 40 });
    seedSession(store, "s-1");

    const p = controller.loadOlderHistory("s-1");
    const mine = sent().requestId;
    engine.emit({
      type: "session.history.result",
      requestId: `${mine}-not-mine`,
      machineId: "m-1",
      sessionId: "s-1",
      events: page([1]),
      hasMore: true,
    });
    await expect(p).rejects.toThrow(/timeout/);
    expect(store.getState().history.get("s-1")).toBeUndefined();
  });

  /** A session the roster has never heard of has no machine to address. */
  it("refuses a session with no machine rather than broadcasting", async () => {
    const { controller, engine } = harness();
    await expect(controller.loadOlderHistory("s-unknown")).rejects.toThrow(/no machine/);
    expect(engine.send).not.toHaveBeenCalled();
  });

  /** A frame that never left is reported now rather than after the full deadline. */
  it("reports a command that could not be sent without waiting out the timeout", async () => {
    const { controller, engine, store } = harness({ fsTimeoutMs: 60_000 });
    seedSession(store, "s-1");
    engine.send.mockReturnValueOnce(false as any);
    await expect(controller.loadOlderHistory("s-1")).rejects.toThrow(/no connection/);
  });
});
