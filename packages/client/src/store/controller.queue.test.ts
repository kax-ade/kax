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

/** An entry carrying a plugin's claim, for the cases that are about attribution. */
function pluginEntry(id: string, userId: string, name: string, text: string, pluginId: string): QueueEntry {
  return {
    id, userId, name, text, at: "2026-09-01T00:00:00.000Z",
    pluginOrigin: { pluginId, contributionId: "cadre.example.view", name: "Example Plugin" },
  };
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

  /**
   * **A stranded plugin message is reported, not handed back as a draft (#1110 review).**
   *
   * The disconnect recovery is the third path that fails the same way the refusal and the transport
   * do, and it was still answering with the person's shape: the shadow kept only the *text*, so a
   * plugin's message a restart stranded came back as a composer draft — and sending that records a
   * **human** turn, because the draft returns through the composer, which passes no origin.
   *
   * Both halves are asserted, because passing this by dropping the text entirely would be the other
   * wrong answer: the reader's own words still come back, and the plugin's are named.
   */
  it("reports a stranded plugin message instead of offering its words back", async () => {
    const { store, engine, controller } = harness();
    engine.fire({
      type: "queue.state",
      sessionId: "s-1",
      entries: [
        entry("q1", "tester", "Ann", "mine to resend"),
        pluginEntry("q2", "tester", "Ann", "the plugin's", "cadre.example"),
      ],
    });
    await controller.disconnect();

    const failure = store.getState().sendFailures.get("s-1");
    // The reader's own words survive, exactly as before.
    expect(failure?.draft).toBe("mine to resend");
    // The plugin's do not, and the reader is told what happened rather than left with silence.
    expect(failure?.draft).not.toContain("the plugin's");
    expect(failure?.plugin).toBe("Reported by the plugin Example Plugin");
  });

  /** A queue that is only a plugin's leaves no draft at all — the exclusive pair, from this path. */
  it("leaves no draft when the plugin is the only one stranded", async () => {
    const { store, engine, controller } = harness();
    engine.fire({
      type: "queue.state",
      sessionId: "s-1",
      entries: [pluginEntry("q1", "tester", "Ann", "the plugin's", "cadre.example")],
    });
    await controller.disconnect();

    const failure = store.getState().sendFailures.get("s-1");
    expect(failure?.draft).toBeUndefined();
    expect(failure?.plugin).toBe("Reported by the plugin Example Plugin");
  });

  /**
   * **A plugin-only recovery does not displace a draft the reader is still holding (#1110 review).**
   *
   * The slot is one per session, and this function can now produce a *textless* notice where it
   * never used to — when the only stranded entry is a plugin's. A textless notice overwriting a
   * draft-bearing one would destroy the reader's only surviving copy of their own words in order to
   * tell them about somebody else's message. `send` already refuses that overwrite; this path has to
   * as well, and it is exactly the kind of thing the shared builder did not cover, because the
   * shapes differ.
   */
  it("keeps a draft the reader already holds when only a plugin's message was stranded", async () => {
    const { store, engine, controller } = harness();
    // A draft from an earlier failure: their words, and the only surviving copy.
    store.getState().setSendFailure("s-1", {
      sessionId: "s-1", what: "Your message was not sent", draft: "words worth keeping",
    });
    engine.fire({
      type: "queue.state",
      sessionId: "s-1",
      entries: [pluginEntry("q1", "tester", "Ann", "the plugin's", "cadre.example")],
    });
    await controller.disconnect();

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("words worth keeping");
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

/**
 * **A queued plugin message is attributed while it waits, not only when it lands (#1110).**
 *
 * The strip draws what `queue.state` carries, and the wait is the whole window in which the
 * misattribution is on screen — for a plugin's send it is the ordinary case rather than a race,
 * because the GUI always asks the daemon to queue. The flush was already covered on the daemon side;
 * this is the other reading of the same claim.
 */
describe("a queued plugin message", () => {
  it("reaches the store with its origin, so the strip can draw it as plugin-composed", () => {
    const { store, engine } = harness();
    engine.fire({
      type: "queue.state",
      sessionId: "s-1",
      entries: [pluginEntry("q1", "tester", "Ann", "check the win path", "cadre.example")],
    });

    const entry = store.getState().queues.get("s-1")?.[0];
    expect(entry?.pluginOrigin).toEqual({
      pluginId: "cadre.example",
      contributionId: "cadre.example.view",
      name: "Example Plugin",
    });
  });

  /**
   * **A re-broadcast that only changed the attribution is not "unchanged".**
   *
   * `setQueue` short-circuits on value equality by id and text, which is what stops a re-broadcast
   * re-rendering the strip. Comparing those two fields alone would have swallowed an origin that
   * arrived on a later broadcast — a daemon that started publishing it, or a queue that was held
   * before the field existed — and the strip would have kept drawing the person's name forever.
   */
  it("is a change when only the origin differs", () => {
    const { store, engine } = harness();
    engine.fire({
      type: "queue.state", sessionId: "s-1",
      entries: [entry("q1", "tester", "Ann", "same words")],
    });
    expect(store.getState().queues.get("s-1")?.[0]?.pluginOrigin).toBeUndefined();

    engine.fire({
      type: "queue.state", sessionId: "s-1",
      entries: [pluginEntry("q1", "tester", "Ann", "same words", "cadre.example")],
    });
    expect(store.getState().queues.get("s-1")?.[0]?.pluginOrigin?.pluginId).toBe("cadre.example");
  });
});
