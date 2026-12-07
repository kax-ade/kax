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
  const dials: { url: string; hello: ClientCommandMsg | undefined; bootNonce?: string | undefined }[] = [];
  const connectWithCalls: SessionTransport[] = [];
  const sent: ClientCommandMsg[] = [];
  const handshakes: (() => ClientCommandMsg | undefined)[] = [];
  const engine: Engine = {
    async connect(url, options = {}) {
      // The supplier is what the transport calls when the socket opens, so calling it here is
      // reading exactly the frame the daemon would be handed first.
      dials.push({ url, hello: options.handshake?.(), ...(options.bootNonce ? { bootNonce: options.bootNonce() } : {}) });
      if (options.handshake) handshakes.push(options.handshake);
    },
    async connectWith(transport) { connectWithCalls.push(transport); },
    async disconnect() {},
    send: (command) => { sent.push(command); return true; },
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => true,
    onEvent: (h) => { handlers.add(h); return () => handlers.delete(h); },
    status: () => "connected",
    transportInfo: () => undefined,
  };
  return { engine, dials, connectWithCalls, sent, handshakes };
}

function localStore() {
  const store = createSessionStore();
  store.getState().setDaemonUrl("ws://127.0.0.1:7999");
  store.getState().setUserId("u-local");
  store.getState().setName("Local");
  return store;
}

describe("the loopback token on a direct dial of the local daemon", () => {
  it("publishes a name saved between the socket hello and connect completing", async () => {
    const store = localStore();
    const { engine, sent } = fakeEngine();
    let complete!: () => void;
    let sawHandshake!: () => void;
    const handshakeSent = new Promise<void>((resolve) => { sawHandshake = resolve; });
    engine.connect = async (_url, options) => {
      options?.handshake?.();
      sawHandshake();
      await new Promise<void>((resolve) => { complete = resolve; });
    };
    const controller = createController(store, engine, { reconnect: { enabled: false } });
    const connecting = controller.connect();
    await handshakeSent;
    store.getState().setName("While connecting");
    complete();
    await connecting;
    expect(sent).toContainEqual(expect.objectContaining({
      type: "client.hello",
      userId: "u-local",
      name: "While connecting",
      protocolVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      supportedContributionKinds: expect.arrayContaining(["editor", "panelSection", "panelView"]),
    }));
    controller.dispose?.();
  });

  it("updates the connected local identity and future socket handshakes after a name save", async () => {
    const store = localStore();
    const { engine, sent, handshakes } = fakeEngine();
    const controller = createController(store, engine, {
      loopbackToken: async () => "tok-a", reconnect: { enabled: false },
    });
    await controller.connect();
    sent.length = 0;
    store.getState().setName("Ada");
    const hello = expect.objectContaining({
      type: "client.hello",
      userId: "u-local",
      name: "Ada",
      token: "tok-a",
      protocolVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      supportedContributionKinds: expect.arrayContaining(["editor", "panelSection", "panelView"]),
    });
    expect(sent).toEqual([hello]);
    expect(handshakes[0]?.()).toEqual(hello);
    controller.dispose?.();
    sent.length = 0;
    store.getState().setName("After disposal");
    expect(sent).toEqual([]);
  });

  it("does not publish local names over a relay connection or a disconnected socket", async () => {
    const store = localStore();
    const { engine, sent } = fakeEngine();
    const controller = createController(store, engine, { reconnect: { enabled: false } });
    await controller.connect();
    await controller.disconnect();
    sent.length = 0;
    store.getState().setName("Offline");
    expect(sent).toEqual([]);
    const server = {
      serverId: "https://relay.test#u", relayUrl: "https://relay.test", userId: "u",
      publicKey: "pk", secretKey: "sk", displayName: "Relay name",
    };
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().setActiveScope({ contextId: server.serverId });
    await controller.connectRelay("remote");
    sent.length = 0;
    store.getState().setName("Local only");
    expect(sent).toEqual([]);
    controller.dispose?.();
  });

  it("asks the host for the token for the dialled URL and sends it in the hello", async () => {
    const store = localStore();
    const { engine, dials } = fakeEngine();
    const loopbackToken = vi.fn(async (url: string) => (url === "ws://127.0.0.1:7999" ? "tok-a" : null));
    const controller = createController(store, engine, { loopbackToken, reconnect: { enabled: false } });

    await controller.connect();

    expect(loopbackToken).toHaveBeenCalledWith("ws://127.0.0.1:7999");
    expect(dials).toEqual([
      {
        url: "ws://127.0.0.1:7999",
        hello: expect.objectContaining({
          type: "client.hello",
          userId: "u-local",
          name: "Local",
          token: "tok-a",
          protocolVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
          supportedContributionKinds: expect.arrayContaining(["editor", "panelSection", "panelView"]),
        }),
        bootNonce: undefined,
      },
    ]);
    controller.dispose?.();
  });

  it("hands the transport the lock's boot nonce for an older daemon's identity check (#995 §1)", async () => {
    const store = localStore();
    const { engine, dials } = fakeEngine();
    const loopbackToken = vi.fn(async () => ({ token: "tok-a", bootNonce: "boot-a" }));
    const controller = createController(store, engine, { loopbackToken, reconnect: { enabled: false } });

    await controller.connect();

    expect(dials).toEqual([
      {
        url: "ws://127.0.0.1:7999",
        hello: expect.objectContaining({
          type: "client.hello",
          userId: "u-local",
          name: "Local",
          token: "tok-a",
          protocolVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
          supportedContributionKinds: expect.arrayContaining(["editor", "panelSection", "panelView"]),
        }),
        bootNonce: "boot-a",
      },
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

    expect(dials).toEqual([
      {
        url: "ws://127.0.0.1:7999",
        hello: expect.objectContaining({
          type: "client.hello",
          userId: "u-local",
          name: "Local",
          protocolVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
          supportedContributionKinds: expect.arrayContaining(["editor", "panelSection", "panelView"]),
        }),
        bootNonce: undefined,
      },
    ]);
    expect(dials[0]!.hello).not.toHaveProperty("token");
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
    const loopbackToken = vi.fn(async (url: string) => (url === "ws://127.0.0.1:7999" ? { token: "tok-pool", bootNonce: "boot-pool" } : null));
    const controller = createController(store, engine, {
      loopbackToken,
      reconnect: { enabled: false },
      orgRetry: { enabled: false },
      fetchImpl: (async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as typeof fetch,
    });

    await controller.connectRelayFanout();

    const pool = connectWithCalls[0] as unknown as { options: { clientFactory: (id: string) => SessionTransport | undefined } };
    const direct = pool.options.clientFactory("m-here") as unknown as { handshake: () => ClientCommandMsg; bootNonce: () => string | undefined };
    expect(direct).toBeDefined();
    expect(direct.handshake()).toEqual(expect.objectContaining({
      type: "client.hello",
      userId: "u-1",
      name: "Relay Me",
      token: "tok-pool",
      protocolVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      supportedContributionKinds: expect.arrayContaining(["editor", "panelSection", "panelView"]),
    }));
    // The direct leg carries the boot nonce too, for an older daemon's identity check (#995 §1).
    expect(direct.bootNonce()).toBe("boot-pool");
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
    expect(await resolveLoopbackToken(async () => "t", "ws://x")).toEqual({ token: "t" });
    expect(await resolveLoopbackToken(async () => ({ token: "", bootNonce: "b" }), "ws://x")).toBeUndefined();
  });

  it("keeps the host's boot nonce beside the token, and drops an empty one", async () => {
    expect(await resolveLoopbackToken(async () => ({ token: "t", bootNonce: "b" }), "ws://x")).toEqual({ token: "t", bootNonce: "b" });
    expect(await resolveLoopbackToken(async () => ({ token: "t", bootNonce: "" }), "ws://x")).toEqual({ token: "t" });
  });

  it("omits the field rather than sending an empty token and advertises protocol capabilities (#1122)", () => {
    const base = {
      type: "client.hello",
      userId: "u",
      name: "n",
      protocolVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      supportedContributionKinds: expect.arrayContaining(["editor", "panelSection", "panelView"]),
    };
    const withoutToken = localHello({ userId: "u", name: "n" }, undefined);
    expect(withoutToken).toEqual(base);
    expect("token" in withoutToken).toBe(false);
    expect(localHello({ userId: "u", name: "n" }, "t")).toEqual({ ...base, token: "t" });
    expect(localHello({ userId: "u", name: "n" }, { token: "t", bootNonce: "b" })).toEqual({ ...base, token: "t" });
  });
});
