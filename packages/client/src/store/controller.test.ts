import { describe, it, expect } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport/client";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";
import type { Engine } from "../engine/engine.js";

function fakeEngine(onConnectWith?: () => void): Engine & { sent: ClientCommandMsg[]; connectWithCalls: SessionTransport[]; fire: (e: DaemonEventMsg) => void } {
  const handlers = new Set<(e: DaemonEventMsg) => void>();
  const sent: ClientCommandMsg[] = [];
  const connectWithCalls: SessionTransport[] = [];
  return {
    sent,
    connectWithCalls,
    async connect() {},
    async connectWith(transport) {
      connectWithCalls.push(transport);
      onConnectWith?.();
    },
    async disconnect() {},
    send: (c) => sent.push(c),
    onEvent: (h) => { handlers.add(h); return () => handlers.delete(h); },
    status: () => "connected",
    fire: (e) => { for (const h of handlers) h(e); },
  };
}

describe("controller", () => {
  it("connect sends session.list and routes events into the store", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    expect(engine.sent).toContainEqual({ type: "session.list" });

    engine.fire({ type: "session.list.result", sessions: [] });
    expect(store.getState().connection).toBe("connected");
  });

  it("connectRelay uses the relay transport and sends hello + session.list", async () => {
    const store = createSessionStore();
    store.getState().setRelayUser({
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    });
    let sawConnecting = false;
    const engine = fakeEngine(() => {
      sawConnecting = store.getState().connection === "connecting";
    });
    const controller = createController(store, engine);

    await controller.connectRelay("m-1");
    expect(sawConnecting).toBe(true);
    expect(engine.connectWithCalls).toHaveLength(1);
    expect(store.getState().connection).toBe("connected");
    expect(engine.sent).toContainEqual({ type: "client.hello", userId: "u-1", name: "Yihao" });
    expect(engine.sent).toContainEqual({ type: "session.list" });
  });

  it("spawn sends session.spawn with machineId 'gui'", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawn("claude", "/work");
    expect(engine.sent).toContainEqual({
      type: "session.spawn",
      machineId: "gui",
      vendor: "claude",
      cwd: "/work",
      args: {},
    });
  });

  it("openSession sets active and sends session.attach from 0", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.openSession("s-9");
    expect(store.getState().activeSessionId).toBe("s-9");
    expect(engine.sent).toContainEqual({ type: "session.attach", sessionId: "s-9", fromSeq: 0 });
  });

  it("sendInput uses the store userId and a unique clientMsgId", () => {
    const store = createSessionStore();
    store.getState().setUserId("tester");
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.sendInput("s-1", "hello");
    const cmd = engine.sent.find((c) => c.type === "session.input");
    expect(cmd).toMatchObject({ type: "session.input", sessionId: "s-1", userId: "tester", text: "hello" });
    expect((cmd as { clientMsgId: string }).clientMsgId.length).toBeGreaterThan(0);
  });

  it("decide sends a permission.decision", () => {
    const store = createSessionStore();
    store.getState().setUserId("tester");
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.decide("s-1", "r-1", "allow");
    expect(engine.sent).toContainEqual({
      type: "permission.decision",
      sessionId: "s-1",
      requestId: "r-1",
      userId: "tester",
      decision: "allow",
      scope: "once",
    });
  });

  it("spawn followed by session.lifecycle created auto-selects the new session", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    controller.spawn("claude", ".");
    engine.fire({
      type: "session.lifecycle",
      sessionId: "s-7",
      change: "created",
      summary: {
        sessionId: "s-7",
        machineId: "m",
        vendor: "claude",
        cwd: "/x",
        status: "running",
        startedAt: "2026-06-08T10:00:00Z",
        lastSeq: -1,
        class: "app-managed",
      },
    });

    expect(store.getState().activeSessionId).toBe("s-7");
    expect(engine.sent).toContainEqual({ type: "session.attach", sessionId: "s-7", fromSeq: 0 });
  });

  it("takeover sends session.takeover and attaches the forked created session", () => {
    const store = createSessionStore();
    store.getState().setUserId("tester");
    const engine = fakeEngine();
    const controller = createController(store, engine);

    controller.takeover("s-1");
    const cmd = engine.sent.find((c) => c.type === "session.takeover");
    expect(cmd).toMatchObject({ type: "session.takeover", sessionId: "s-1", userId: "tester" });

    engine.fire({
      type: "session.lifecycle",
      sessionId: "s-forked",
      change: "created",
      summary: {
        sessionId: "s-forked",
        machineId: "m",
        vendor: "claude",
        cwd: "/x",
        status: "running",
        startedAt: "2026-06-08T10:00:00Z",
        lastSeq: -1,
        class: "app-managed",
      },
    });

    expect(store.getState().activeSessionId).toBe("s-forked");
    expect(engine.sent).toContainEqual({ type: "session.attach", sessionId: "s-forked", fromSeq: 0 });
  });

  it("session.lifecycle created WITHOUT preceding spawn does NOT auto-select", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    createController(store, engine);

    engine.fire({
      type: "session.lifecycle",
      sessionId: "s-7",
      change: "created",
      summary: {
        sessionId: "s-7",
        machineId: "m",
        vendor: "claude",
        cwd: "/x",
        status: "running",
        startedAt: "2026-06-08T10:00:00Z",
        lastSeq: -1,
        class: "app-managed",
      },
    });

    expect(store.getState().activeSessionId).toBeUndefined();
  });
});
