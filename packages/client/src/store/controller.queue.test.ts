/**
 * The client half of message queueing: what it asks for, what it renders, and what it refuses to
 * lose.
 *
 * Its own file rather than more cases in `controller.test.ts`, because CI shards by file and that
 * one is already large — see CLAUDE.md.
 */

import { describe, it, expect } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg, QueueEntry } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport/client";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";
import type { Engine } from "../engine/engine.js";

function fakeEngine(): Engine & { sent: ClientCommandMsg[]; fire: (e: DaemonEventMsg) => void } {
  const handlers = new Set<(e: DaemonEventMsg) => void>();
  const sent: ClientCommandMsg[] = [];
  return {
    sent,
    async connect() {},
    async connectWith(_transport: SessionTransport) {},
    async disconnect() {},
    send: (c) => { sent.push(c); return true; },
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => true,
    onEvent: (h) => { handlers.add(h); return () => handlers.delete(h); },
    status: () => "connected",
    transportInfo: () => undefined,
    fire: (e) => { for (const h of handlers) h(e); },
  };
}

function entry(id: string, userId: string, name: string, text: string): QueueEntry {
  return { id, userId, name, text, at: "2026-09-01T00:00:00.000Z" };
}

function harness() {
  const store = createSessionStore();
  store.getState().setUserId("tester");
  const engine = fakeEngine();
  const controller = createController(store, engine);
  return { store, engine, controller };
}

describe("message queueing", () => {
  /**
   * **The flag is what turns the feature on**, and it is sent unconditionally rather than only when
   * the client believes the session is busy: whether a turn is running is the daemon's call, and a
   * client that guessed would send straight through into a turn its own view had not caught up to.
   */
  it("asks the daemon to queue rather than deciding locally", () => {
    const { engine, controller } = harness();
    controller.sendInput("s-1", "hello");
    expect(engine.sent.find((c) => c.type === "session.input")).toMatchObject({
      type: "session.input",
      queueWhenBusy: true,
    });
  });

  it("keeps the whole queue, not only the reader's own entries", () => {
    const { store, engine } = harness();
    engine.fire({
      type: "queue.state",
      sessionId: "s-1",
      entries: [entry("q1", "tester", "Ann", "mine"), entry("q2", "u-2", "Bob", "theirs")],
    });
    expect(store.getState().queues.get("s-1")?.map((e) => e.text)).toEqual(["mine", "theirs"]);
  });

  /**
   * An empty list is how the strip is told to disappear, so it must be applied rather than
   * suppressed as "nothing to say".
   */
  it("an empty queue clears the session's entry", () => {
    const { store, engine } = harness();
    engine.fire({ type: "queue.state", sessionId: "s-1", entries: [entry("q1", "tester", "Ann", "mine")] });
    expect(store.getState().queues.has("s-1")).toBe(true);
    engine.fire({ type: "queue.state", sessionId: "s-1", entries: [] });
    expect(store.getState().queues.has("s-1")).toBe(false);
  });

  it("the three queue commands carry the reader's own userId", () => {
    const { engine, controller } = harness();
    controller.removeQueued("s-1", "q1");
    controller.clearQueued("s-1");
    controller.flushQueued("s-1");
    expect(engine.sent).toContainEqual({
      type: "session.queue.remove", sessionId: "s-1", userId: "tester", queuedId: "q1",
    });
    expect(engine.sent).toContainEqual({ type: "session.queue.clear", sessionId: "s-1", userId: "tester" });
    expect(engine.sent).toContainEqual({ type: "session.queue.flush", sessionId: "s-1", userId: "tester" });
  });

  /**
   * **The anti-stranding guarantee**, and the reason a non-durable daemon-side queue is acceptable.
   * A daemon restart or a dropped socket takes the queue with it and tells nobody; without this the
   * composer had already cleared on submit and the text would be gone for good.
   */
  it("returns our own queued text to the composer when the connection goes", async () => {
    const { store, engine, controller } = harness();
    engine.fire({
      type: "queue.state",
      sessionId: "s-1",
      entries: [entry("q1", "tester", "Ann", "check the win path"), entry("q2", "u-2", "Bob", "not mine")],
    });
    await controller.disconnect();

    const failure = store.getState().sendFailures.get("s-1");
    expect(failure?.draft).toBe("check the win path");
    // A colleague's message is theirs to recover, not ours to paste into our own composer.
    expect(failure?.draft).not.toContain("not mine");
  });

  /**
   * The other half of the same rule: a message that was *delivered* leaves the shadow copy, so a
   * later disconnect must not paste it back as though it had never been sent.
   */
  it("does not hand back a message the daemon already delivered", async () => {
    const { store, engine, controller } = harness();
    engine.fire({ type: "queue.state", sessionId: "s-1", entries: [entry("q1", "tester", "Ann", "sent already")] });
    // The flush empties the queue, which is how the client learns it went.
    engine.fire({ type: "queue.state", sessionId: "s-1", entries: [] });
    await controller.disconnect();

    expect(store.getState().sendFailures.get("s-1")?.draft).toBeUndefined();
  });

  it("several of our own queued messages come back as one draft, in order", async () => {
    const { store, engine, controller } = harness();
    engine.fire({
      type: "queue.state",
      sessionId: "s-1",
      entries: [entry("q1", "tester", "Ann", "first"), entry("q2", "tester", "Ann", "second")],
    });
    await controller.disconnect();
    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("first\n\nsecond");
  });
});
