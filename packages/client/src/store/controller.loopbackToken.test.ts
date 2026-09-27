import { describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport/client";
import { createController } from "./controller.js";
import { createSessionStore } from "./store.js";
import type { Engine } from "../engine/engine.js";
import { localHello, resolveLoopbackToken } from "../daemon/loopbackToken.js";

/**
 * #746: the daemon requires its loopback capability token in `client.hello` by default, and the
 * webview is handed it by the desktop host. These fence the half that lives in the page: every
 * direct dial of the local daemon asks for the token *for the URL it is dialling*, asks again on
 * the next dial (a restarted daemon has a new one), and sends it in the hello - and a page with no
 * host still dials, without one.
 */
function fakeEngine() {
  const handlers = new Set<(e: DaemonEventMsg) => void>();
  const dials: { url: string; hello: ClientCommandMsg | undefined }[] = [];
  const connectWithCalls: SessionTransport[] = [];
  const engine: Engine = {
    async connect(url, options = {}) {
      // The supplier is what the transport calls when the socket opens, so calling it here is
      // reading exactly the frame the daemon would be handed first.
      dials.push({ url, hello: options.handshake?.() });
    },
    async connectWith(transport) { connectWithCalls.push(transport); },
    async disconnect() {},
    send: () => true,
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => true,
    onEvent: (h) => { handlers.add(h); return () => handlers.delete(h); },
    status: () => "connected",
    transportInfo: () => undefined,
  };
  return { engine, dials, connectWithCalls };
}

function localStore() {
  const store = createSessionStore();
  store.getState().setDaemonUrl("ws://127.0.0.1:7999");
  store.getState().setUserId("u-local");
  store.getState().setName("Local");
  return store;
}

describe("the loopback token on a direct dial of the local daemon", () => {
  it("asks the host for the token for the dialled URL and sends it in the hello", async () => {
    const store = localStore();
    const { engine, dials } = fakeEngine();
    const loopbackToken = vi.fn(async (url: string) => (url === "ws://127.0.0.1:7999" ? "tok-a" : null));
    const controller = createController(store, engine, { loopbackToken, reconnect: { enabled: false } });

    await controller.connect();

    expect(loopbackToken).toHaveBeenCalledWith("ws://127.0.0.1:7999");
    expect(dials).toEqual([
      { url: "ws://127.0.0.1:7999", hello: { type: "client.hello", userId: "u-local", name: "Local", token: "tok-a" } },
    ]);
    controller.dispose?.();
  });

  it("reads the token again on every dial, because a restarted daemon minted a new one", async () => {
    const store = localStore();
    const { engine, dials } = fakeEngine();
    const tokens = ["tok-before-restart", "tok-after-restart"];
    const loopbackToken = vi.fn(async () => tokens.shift() ?? null);
    const controller = createController(store, engine, { loopbackToken, reconnect: { enabled: false } });

    await controller.connect();
    await controller.connect();

    expect(dials.map((dial) => (dial.hello as { token?: string }).token)).toEqual(["tok-before-restart", "tok-after-restart"]);
    controller.dispose?.();
  });

  it("still dials, with no token, when there is no host to ask (a browser tab)", async () => {
    const store = localStore();
    const { engine, dials } = fakeEngine();
    const controller = createController(store, engine, { reconnect: { enabled: false } });

    await controller.connect();

    expect(dials).toEqual([{ url: "ws://127.0.0.1:7999", hello: { type: "client.hello", userId: "u-local", name: "Local" } }]);
    controller.dispose?.();
  });

  it("still dials when the host cannot answer, rather than failing the connection over a file", async () => {
    const store = localStore();
    const { engine, dials } = fakeEngine();
    const loopbackToken = vi.fn(async () => { throw new Error("no __TAURI_INTERNALS__"); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = createController(store, engine, { loopbackToken, reconnect: { enabled: false } });

    await controller.connect();

    expect(dials).toHaveLength(1);
    expect(dials[0]!.hello).not.toHaveProperty("token");
    // Said out loud: a broken host command must not be indistinguishable from "not this daemon".
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no __TAURI_INTERNALS__"));
    warn.mockRestore();
    controller.dispose?.();
  });
});

describe("the loopback token on the fan-out pool's direct leg", () => {
  it("hands this machine's direct client the token read for the daemon URL", async () => {
    const store = localStore();
    const server = {
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Relay Me",
    };
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().setActiveScope({ contextId: server.serverId });
    store.getState().setRelayReachability("offline", server.serverId);
    store.getState().setDaemonBindings([{ relayUrl: server.relayUrl, machineId: "m-here" }]);
    const { engine, connectWithCalls } = fakeEngine();
    const loopbackToken = vi.fn(async (url: string) => (url === "ws://127.0.0.1:7999" ? "tok-pool" : null));
    const controller = createController(store, engine, {
      loopbackToken,
      reconnect: { enabled: false },
      orgRetry: { enabled: false },
      fetchImpl: (async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as typeof fetch,
    });

    await controller.connectRelayFanout();

    const pool = connectWithCalls[0] as unknown as { options: { clientFactory: (id: string) => SessionTransport | undefined } };
    const direct = pool.options.clientFactory("m-here") as unknown as { handshake: () => ClientCommandMsg };
    expect(direct).toBeDefined();
    expect(direct.handshake()).toEqual({ type: "client.hello", userId: "u-1", name: "Relay Me", token: "tok-pool" });
    // A machine that is not this one is the relay's to reach, and gets no loopback client at all.
    expect(pool.options.clientFactory("m-elsewhere")).toBeUndefined();
    controller.dispose?.();
  });
});

describe("resolveLoopbackToken and localHello", () => {
  it("treats null, empty and a throwing source alike: no token", async () => {
    expect(await resolveLoopbackToken(undefined, "ws://x")).toBeUndefined();
    expect(await resolveLoopbackToken(async () => null, "ws://x")).toBeUndefined();
    expect(await resolveLoopbackToken(async () => "", "ws://x")).toBeUndefined();
    expect(await resolveLoopbackToken(async () => { throw new Error("x"); }, "ws://x")).toBeUndefined();
    expect(await resolveLoopbackToken(async () => "t", "ws://x")).toBe("t");
  });

  it("omits the field rather than sending an empty token", () => {
    expect(localHello({ userId: "u", name: "n" }, undefined)).toEqual({ type: "client.hello", userId: "u", name: "n" });
    expect(localHello({ userId: "u", name: "n" }, "t")).toEqual({ type: "client.hello", userId: "u", name: "n", token: "t" });
  });
});
