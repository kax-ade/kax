/**
 * A message carries the reasoning effort chosen for it, and carries none when nobody chose one.
 */

import { describe, it, expect } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport/client";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";
import type { Engine } from "../engine/engine.js";

function fakeEngine(): Engine & { sent: ClientCommandMsg[] } {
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
    onEvent: (_h: (e: DaemonEventMsg) => void) => () => {},
    status: () => "connected",
    transportInfo: () => undefined,
  };
}

function harness() {
  const store = createSessionStore();
  store.getState().setUserId("tester");
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: {
      sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x",
      status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive", model: "opus",
    },
  });
  const engine = fakeEngine();
  const controller = createController(store, engine);
  const lastInput = () => engine.sent.filter((c) => c.type === "session.input").at(-1);
  return { store, controller, lastInput, engine };
}

describe("reasoning effort on a message", () => {
  it("is absent until somebody picks one", () => {
    const { controller, lastInput } = harness();
    controller.sendInput("s-1", "hello");
    expect(lastInput()).not.toHaveProperty("effort");
  });

  it("is the level picked in the chat", () => {
    const { store, controller, lastInput } = harness();
    store.getState().setEffort("claude", "s-1", "max");
    controller.sendInput("s-1", "think hard");
    expect(lastInput()).toMatchObject({ type: "session.input", effort: "max" });
  });

  it("is the vendor's level for a chat started from the new-chat card", () => {
    const { store, controller, lastInput } = harness();
    store.getState().setEffort("claude", undefined, "low");
    controller.sendInput("s-1", "quick one");
    expect(lastInput()).toMatchObject({ effort: "low" });
  });

  /*
    Once sent, an inherited level is the chat's own: resetting what new chats start at must not make
    this chat show Default while its agent is still at the level it was given.
  */
  it("keeps a chat at the level it inherited once it has sent at it", () => {
    const { store, controller, lastInput } = harness();
    store.getState().setEffort("claude", undefined, "high");
    controller.sendInput("s-1", "first");
    store.getState().setEffort("claude", undefined, "default");
    expect(store.getState().sessionEfforts["s-1"]).toBe("high");
    controller.sendInput("s-1", "second");
    expect(lastInput()).toMatchObject({ effort: "high" });
  });
});


it("rechecks occupancy using a read-only roster request", () => {
  const { controller, engine } = harness();
  engine.sent.length = 0;
  controller.recheckSession("s-1");
  expect(engine.sent).toEqual([{ type: "session.list" }]);
});
