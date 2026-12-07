import { describe, it, expect, vi } from "vitest";
import { b64, generateSigningKeyPair } from "@cadre/crypto";
import type { ClientCommandMsg, DaemonEventMsg, DaemonInfoResultMsg, OrgTree, ProjectInfo } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport/client";
import { createSessionStore } from "./store.js";
import {
  LOCAL_MACHINE, ORG_TREE_UNAVAILABLE,
  createController, keyAccessHandlers,
} from "./controller.js";
import { selectActiveServer, selectLocalMachineId } from "./context.js";
import { onMachineRosterStale } from "../relay/registry.js";
import type { Engine } from "../engine/engine.js";

function fakeEngine(onConnectWith?: () => void): Engine & { sent: ClientCommandMsg[]; connectWithCalls: SessionTransport[]; directDials: string[]; fire: (e: DaemonEventMsg) => void } {
  const handlers = new Set<(e: DaemonEventMsg) => void>();
  const sent: ClientCommandMsg[] = [];
  const connectWithCalls: SessionTransport[] = [];
  /** The direct socket to `daemonUrl` - the dial a relay context must never be given. */
  const directDials: string[] = [];
  return {
    sent,
    connectWithCalls,
    directDials,
    async connect(url) { directDials.push(url); },
    async connectWith(transport) {
      connectWithCalls.push(transport);
      onConnectWith?.();
    },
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

function relayUser() {
  const keyPair = generateSigningKeyPair();
  return {
    serverId: "http://relay.test#u-1",
    relayUrl: "http://relay.test",
    userId: "u-1",
    publicKey: keyPair.publicKey,
    secretKey: keyPair.secretKey,
    displayName: "Yihao",
  };
}

function activateRelayServer(store: ReturnType<typeof createSessionStore>, server = relayUser()) {
  store.getState().addServer(server);
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });
  return server;
}

function fakeRelayFetch(routes: Record<string, (init?: RequestInit) => { status?: number; body?: unknown }>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/auth/challenge")) {
      return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
    }
    if (url.endsWith("/auth/verify")) {
      return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
    }
    for (const [suffix, handler] of Object.entries(routes)) {
      if (url.endsWith(suffix)) {
        const out = handler(init);
        const status = out.status ?? 200;
        return { ok: status < 400, status, json: async () => out.body ?? {} };
      }
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

describe("controller", () => {
  it("re-lists local sessions when the daemon confirms a folder was added or removed", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    await controller.connect();
    const machineId = selectLocalMachineId(store.getState())!;
    const project: ProjectInfo = {
      projectId: "p-folder", machineId, name: "cadre", path: "D:/work/cadre", health: "ok",
      vcs: {
        kind: "none", refKind: "none",
        capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
      },
    };
    for (const change of ["added", "removed"] as const) {
      engine.sent.length = 0;
      engine.fire({ type: "project.lifecycle", change, project });
      expect(engine.sent).toContainEqual({ type: "session.list" });
    }
    controller.dispose?.();
  });

  it("preloads a saved relay workspace without changing the active local context", async () => {
    const store = createSessionStore();
    const server = relayUser();
    store.getState().addServer(server);
    const fetchImpl = fakeRelayFetch({
      "/org": () => ({ body: { workspaces: [{
        workspaceId: "ws-1", name: "Remote workspace", role: "owner", createdAt: "2026-08-08T00:00:00.000Z", projects: [],
      }] } }),
    });
    const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });

    await controller.preloadRelayWorkspaces?.();

    expect(store.getState().active).toEqual({ contextId: "local" });
    expect(store.getState().contexts.get(server.serverId)?.org?.workspaces[0]?.name).toBe("Remote workspace");
    controller.dispose?.();
  });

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
    activateRelayServer(store, {
      serverId: "http://relay.test#u-1",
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
    expect(engine.sent).toContainEqual(expect.objectContaining({
      type: "client.hello",
      userId: "u-1",
      name: "Yihao",
      protocolVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      supportedContributionKinds: expect.arrayContaining(["editor", "panelSection", "panelView"]),
    }));
    expect(engine.sent).toContainEqual({ type: "session.list" });
  });

  /**
   * Issue #876: every relay client is handed the app's machine key pins, and a key change is said
   * out loud as a problem rather than left to a log line nobody can see.
   */
  // #980: the pin is still wired, but a key change is no longer a workbench problem -- the
  // transport refuses and logs it, and a trusted workspace's relay re-seals keys itself.
  it("pins machine keys on relay clients and raises no problem for a key change", async () => {
    const store = createSessionStore();
    activateRelayServer(store);
    const engine = fakeEngine();
    const problems: Array<[string, string]> = [];
    const pinStore = { get: () => undefined, trust: (_id: string, key: string) => key };
    const pinsAskedFor: string[] = [];
    const controller = createController(store, engine, {
      onProblem: (what, detail) => problems.push([what, detail]),
      machineKeyPins: (relayUrl) => { pinsAskedFor.push(relayUrl); return pinStore; },
    });

    await controller.connectRelay("m-1");
    const transport = engine.connectWithCalls[0] as unknown as {
      options: { machineKeyPins?: unknown; onMachineKeyChanged?: (change: unknown) => void };
    };
    expect(pinsAskedFor).toEqual(["http://relay.test"]);
    expect(transport.options.machineKeyPins).toBe(pinStore);
    expect(transport.options.onMachineKeyChanged).toBeUndefined();
    expect(problems).toHaveLength(0);
    controller.dispose?.();
  });

  /**
   * §7.2 of the local-mode UX spec: the Connect button dialled the *local* daemon from every
   * context. `connectActive` is what it calls instead - the dial the active context connects with.
   */
  it("connectActive dials the relay server's pool while a relay context is active", async () => {
    const store = createSessionStore();
    activateRelayServer(store, {
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    });
    const engine = fakeEngine();
    const controller = createController(store, engine, { fetchImpl: fakeRelayFetch({}) });

    await controller.connectActive();

    expect(engine.connectWithCalls).toHaveLength(1);
    expect(engine.directDials).toEqual([]);
    expect(store.getState().connection).toBe("connected");
    controller.dispose?.();
  });

  it("connectActive dials the daemon url while the local context is active", async () => {
    const store = createSessionStore();
    // A relay server that exists but is not the active context: the choice is the *active
    // context*, not "is there a relay at all".
    store.getState().addServer({
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Yihao",
    });
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connectActive();

    expect(engine.directDials).toEqual([store.getState().daemonUrl]);
    expect(engine.connectWithCalls).toEqual([]);
    expect(store.getState().connection).toBe("connected");
    controller.dispose?.();
  });

  it("connectRelayFanout reconciles online/offline machines and prunes removed sessions", async () => {
    const store = createSessionStore();
    activateRelayServer(store, {
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    });
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connectRelayFanout();
    expect(engine.connectWithCalls).toHaveLength(1);
    expect(store.getState().connection).toBe("connected");
    expect(engine.sent).toEqual([]);

    const connected = new Set<string>();
    const transport = engine.connectWithCalls[0]! as SessionTransport & {
      addMachine: (machineId: string) => Promise<void>;
      removeMachine: (machineId: string) => void;
      connectedMachines: () => string[];
      machineReady: (machineId: string) => boolean;
    };
    const addMachine = vi.fn(async (machineId: string) => { connected.add(machineId); });
    const removeMachine = vi.fn((machineId: string) => { connected.delete(machineId); });
    transport.addMachine = addMachine;
    transport.removeMachine = removeMachine;
    transport.connectedMachines = () => [...connected];
    transport.machineReady = (machineId) => connected.has(machineId);

    store.getState().setMachines([
      { machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-06-14T00:00:00.000Z", capabilities: [] },
    ]);
    await vi.waitFor(() => expect(addMachine).toHaveBeenCalledWith("m-1"));
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [{
        sessionId: "s-1",
        machineId: "m-1",
        vendor: "claude",
        cwd: "/x",
        name: "s-1",
        status: "running",
        startedAt: "2026-06-14T00:00:00.000Z",
        lastSeq: -1,
        state: "alive" as const,
      }],
    });
    store.getState().applyEvent({ type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-14T00:00:00.000Z", event: { kind: "assistant_text", data: { text: "hi" } } });

    store.getState().setMachines([
      { machineId: "m-1", name: "dev-box", online: false, lastSeenAt: "2026-06-14T00:00:00.000Z", capabilities: [] },
    ]);
    await vi.waitFor(() => expect(removeMachine).toHaveBeenCalledWith("m-1"));
    expect(store.getState().sessions.has("s-1")).toBe(false);
    expect(store.getState().transcripts.has("s-1")).toBe(false);

    await controller.disconnect();
    addMachine.mockClear();
    store.getState().setMachines([
      { machineId: "m-2", name: "laptop", online: true, lastSeenAt: "2026-06-14T00:00:00.000Z", capabilities: [] },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(addMachine).not.toHaveBeenCalled();
  });

  it("spawn sends session.spawn with the target machineId", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawn("m-9", "claude", "/work");
    // See `spawnTo` below: the frame also carries a `requestId`, so this matches the fields the test
    // is about rather than pinning the whole envelope.
    expect(engine.sent[0]).toMatchObject({
      type: "session.spawn",
      machineId: "m-9",
      vendor: "claude",
      cwd: "/work",
      args: {},
    });
  });

  /**
   * The caller's `args` reach the wire - the half a component's own test cannot cover.
   *
   * `SpawnFlow.test.tsx` asserts against a **mocked** controller, so it proves the component builds the
   * right args and says nothing about whether `spawn` forwards them. This was found by mutation: replacing `args`
   * with `{}` in `controller.spawn` left every other test green, which is exactly the shape of the
   * original defect - a `mode` the UI computes and nothing carries.
   */
  it("spawn forwards the caller's args, which is how mode and size reach the daemon", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawn("m-9", "claude", "/work", { mode: "pty", cols: 120, rows: 36 });
    expect(engine.sent[0]).toMatchObject({
      type: "session.spawn",
      machineId: "m-9",
      vendor: "claude",
      cwd: "/work",
      args: { mode: "pty", cols: 120, rows: 36 },
    });
  });

  it("openSession sets active and sends session.attach from 0 for a session it holds nothing for", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.openSession("s-9");
    expect(store.getState().activeSessionId).toBe("s-9");
    expect(engine.sent).toContainEqual({ type: "session.attach", sessionId: "s-9", fromSeq: 0 });
  });

  /**
   * **A switch onto a session the window already holds must not re-request the
   * conversation.**
   *
   * This used to send `fromSeq: 0` unconditionally, so every click replayed the
   * daemon's whole ring - up to `DEFAULT_BUFFER_LIMIT` (1000) events, one JSON
   * frame each. Every one of them was a duplicate the store already had, and a
   * duplicate was not free: it published a store state and refreshed every open
   * tab's label. Switching onto a long session blocked the window for as long as
   * that took, which is the lag this pins shut.
   *
   * `resumeSeq` is what every *other* attach caller already used; only the click
   * path was hardcoded.
   */
  it("openSession attaches from the last event already held", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    for (const seq of [0, 1, 2]) {
      store.getState().applyEvent({
        type: "session.event",
        sessionId: "s-9",
        seq,
        ts: "2026-06-08T10:00:00Z",
        event: { kind: "assistant_text", data: { text: "x" } },
      });
    }

    controller.openSession("s-9");

    // Inclusive, like every other attach: `Session.buffered(fromSeq)` returns the event at
    // `fromSeq` too, and re-asking for the last held event is the deliberate off-by-one
    // (see `resumeSeq`) - `insertBySeq` de-duplicates that single repeat.
    expect(engine.sent).toContainEqual({ type: "session.attach", sessionId: "s-9", fromSeq: 2 });
    expect(engine.sent).not.toContainEqual({ type: "session.attach", sessionId: "s-9", fromSeq: 0 });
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

  it("carries a plugin's attribution onto the wire, and says nothing for a person's turn", () => {
    /*
      **The leg between the host and the daemon, which nothing else covers.**

      `hostInstall`'s cases prove the host *passes* an origin to the controller and the daemon's
      prove the daemon *records* one, but both stop at a stub in the middle: a controller that
      accepted the argument and dropped it on the way to `session.input` would leave a transcript
      full of unattributed plugin turns with every test in the repo still green. The attribution is
      only real if it reaches the wire, which is what this asserts.
    */
    const store = createSessionStore();
    store.getState().setUserId("tester");
    const engine = fakeEngine();
    const controller = createController(store, engine);
    const origin = { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", name: "Asset Studio" };
    controller.sendInput("s-1", "draw a knight", undefined, origin);
    controller.sendInput("s-1", "hello");
    const inputs = engine.sent.filter((c) => c.type === "session.input");
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toMatchObject({ pluginOrigin: origin });
    // Absence rather than `undefined`: a reader checks for the key, so a human turn must not carry
    // one at all -- the same rule the daemon's `plugin_attribution` cases hold the event to.
    expect(inputs[1]).not.toHaveProperty("pluginOrigin");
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

    controller.spawn("m-1", "claude", ".");
    engine.fire({
      type: "session.lifecycle",
      sessionId: "s-7",
      change: "created",
      summary: {
        sessionId: "s-7",
        machineId: "m",
        vendor: "claude",
        cwd: "/x",
        name: "x",
        status: "running",
        startedAt: "2026-06-08T10:00:00Z",
        lastSeq: -1,
        state: "alive" as const,
      },
    });

    expect(store.getState().activeSessionId).toBe("s-7");
    expect(engine.sent).toContainEqual({ type: "session.attach", sessionId: "s-7", fromSeq: 0 });
  });

  describe("a take-over that stops a process", () => {
    const occupy = (_store: ReturnType<typeof createSessionStore>, engine: ReturnType<typeof fakeEngine>, state: "occupied" | "alive" = "occupied") =>
      engine.fire({
        type: "session.lifecycle",
        sessionId: "s-1",
        change: "created",
        summary: {
          sessionId: "s-1", machineId: "m", vendor: "claude", cwd: "/x", name: "x", status: "running",
          startedAt: "2026-06-08T10:00:00Z", lastSeq: -1, state,
          ...(state === "occupied" ? { occupant: { kind: "process" as const, pid: 4821 } } : {}),
        },
      });
    const refuse = (engine: ReturnType<typeof fakeEngine>, requestId: string, takeover?: string) =>
      engine.fire({
        type: "session.event", sessionId: "s-1", seq: -1, ts: "2026-06-08T10:00:01Z", requestId,
        event: { kind: "error", data: { message: "take-over refused: cannot ask pid 4821", ...(takeover ? { takeover } : {}) } },
      });
    const takeovers = (engine: ReturnType<typeof fakeEngine>) =>
      engine.sent.filter((c): c is Extract<ClientCommandMsg, { type: "session.takeover" }> => c.type === "session.takeover");

    it("sends one stop per session at a time, and the refusal that answers it re-arms it", () => {
      const store = createSessionStore();
      store.getState().setUserId("tester");
      const engine = fakeEngine();
      const controller = createController(store, engine);
      occupy(store, engine);

      controller.takeover("s-1");
      controller.takeover("s-1");
      expect(takeovers(engine)).toHaveLength(1);
      const first = takeovers(engine)[0]!;
      expect(store.getState().takeoverStops.get("s-1")?.pending?.clientMsgId).toBe(first.clientMsgId);

      // A refusal for some other command does not settle it.
      refuse(engine, "someone-else", "stopFailed");
      expect(store.getState().takeoverStops.get("s-1")?.pending).toBeDefined();

      refuse(engine, first.clientMsgId, "stopFailed");
      expect(store.getState().takeoverStops.get("s-1")).toEqual({ forceable: "take-over refused: cannot ask pid 4821", pid: 4821 });

      controller.takeover("s-1", false, true);
      expect(takeovers(engine)).toHaveLength(2);
      expect(takeovers(engine)[1]).toMatchObject({ kill: true });
    });

    it("does not offer a force stop for a refusal a kill cannot change, nor after a kill", () => {
      const store = createSessionStore();
      store.getState().setUserId("tester");
      const engine = fakeEngine();
      const controller = createController(store, engine);
      occupy(store, engine);

      controller.takeover("s-1");
      refuse(engine, takeovers(engine)[0]!.clientMsgId);
      expect(store.getState().takeoverStops.has("s-1")).toBe(false);

      controller.takeover("s-1", false, true);
      refuse(engine, takeovers(engine)[1]!.clientMsgId, "stopFailed");
      expect(store.getState().takeoverStops.has("s-1")).toBe(false);
    });

    it("drops a force-stop offer once a different process occupies the conversation", () => {
      const store = createSessionStore();
      store.getState().setUserId("tester");
      const engine = fakeEngine();
      const controller = createController(store, engine);
      occupy(store, engine);
      controller.takeover("s-1");
      refuse(engine, takeovers(engine)[0]!.clientMsgId, "stopFailed");
      expect(store.getState().takeoverStops.get("s-1")).toMatchObject({ pid: 4821 });

      // The same process, re-announced: the offer stands.
      occupy(store, engine);
      expect(store.getState().takeoverStops.get("s-1")?.forceable).toBeDefined();

      engine.fire({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: {
          sessionId: "s-1", machineId: "m", vendor: "claude", cwd: "/x", name: "x", status: "running",
          startedAt: "2026-06-08T10:00:00Z", lastSeq: -1, state: "occupied", occupant: { kind: "process", pid: 9999 },
        },
      });
      expect(store.getState().takeoverStops.has("s-1")).toBe(false);
    });

    it("forgets the stop once the conversation is no longer occupied", () => {
      const store = createSessionStore();
      store.getState().setUserId("tester");
      const engine = fakeEngine();
      const controller = createController(store, engine);
      occupy(store, engine);
      controller.takeover("s-1");
      expect(store.getState().takeoverStops.has("s-1")).toBe(true);
      occupy(store, engine, "alive");
      expect(store.getState().takeoverStops.has("s-1")).toBe(false);
    });

    it("does not gate a take-over of a session that is not occupied", () => {
      const store = createSessionStore();
      store.getState().setUserId("tester");
      const engine = fakeEngine();
      const controller = createController(store, engine);
      occupy(store, engine, "alive");
      controller.takeover("s-1", true);
      controller.takeover("s-1", true);
      expect(takeovers(engine)).toHaveLength(2);
      expect(store.getState().takeoverStops.size).toBe(0);
    });
  });

  it("takeover sends session.takeover and attaches the forked created session", () => {
    const store = createSessionStore();
    store.getState().setUserId("tester");
    const engine = fakeEngine();
    const controller = createController(store, engine);

    controller.takeover("s-1");
    const cmd = engine.sent.find((c) => c.type === "session.takeover");
    expect(cmd).toMatchObject({ type: "session.takeover", sessionId: "s-1", userId: "tester", force: false });

    engine.fire({
      type: "session.lifecycle",
      sessionId: "s-forked",
      change: "created",
      summary: {
        sessionId: "s-forked",
        machineId: "m",
        vendor: "claude",
        cwd: "/x",
        name: "x",
        status: "running",
        startedAt: "2026-06-08T10:00:00Z",
        lastSeq: -1,
        state: "alive" as const,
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
        name: "x",
        status: "running",
        startedAt: "2026-06-08T10:00:00Z",
        lastSeq: -1,
        state: "alive" as const,
      },
    });

    expect(store.getState().activeSessionId).toBeUndefined();
  });

  it("addProject / removeProject / reconnectProject send the right commands", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.addProject("m-1", "/repo");
    controller.removeProject("p-1");
    controller.reconnectProject("p-1");
    expect(engine.sent).toContainEqual({ type: "project.add", machineId: "m-1", path: "/repo" });
    expect(engine.sent).toContainEqual({ type: "project.remove", projectId: "p-1" });
    expect(engine.sent).toContainEqual({ type: "project.reconnect", projectId: "p-1" });
  });

  it("listWorktrees / createWorktree / removeWorktree / mergeWorktree / openReview send the right commands", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.listWorktrees("p-1");
    void controller.createWorktree("p-1", "feat/x", "main");
    void controller.removeWorktree("w-1");
    controller.mergeWorktree("w-1");
    controller.openReview("w-1");
    expect(engine.sent).toContainEqual({ type: "worktree.list", projectId: "p-1" });
    expect(engine.sent).toContainEqual(expect.objectContaining({ type: "worktree.create", projectId: "p-1", ref: "feat/x", base: "main" }));
    expect(engine.sent).toContainEqual(expect.objectContaining({ type: "worktree.remove", worktreeId: "w-1" }));
    expect(engine.sent).toContainEqual({ type: "worktree.merge", worktreeId: "w-1" });
    expect(engine.sent).toContainEqual({ type: "worktree.openReview", worktreeId: "w-1" });
  });

  /*
    **A worktree write is awaited, and a refusal settles exactly the request it names** (#1138).

    Two attempts, one refused by id and one left outstanding: the correlated refusal must reject only
    its own, and the other must still be waiting. Without the correlation - which the daemon grew at
    the same time, on the `worktree.create`/`worktree.remove` commands - a client with two forms open
    could only give up on both, or on neither.
  */
  it("rejects only the refused worktree write, by request id", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    const refused = controller.createWorktree("p-1", "feat/taken");
    const pending = controller.createWorktree("p-1", "feat/fine");
    const first = engine.sent.find((c) => c.type === "worktree.create") as { requestId: string };

    engine.fire({
      type: "session.event",
      sessionId: "vcs",
      seq: 0,
      ts: "2026-10-01T00:00:00.000Z",
      requestId: first.requestId,
      event: { kind: "error", data: { message: "git worktree add failed: fatal: a branch named 'feat/taken' already exists" } },
    });

    await expect(refused).rejects.toThrow(/already exists/);
    // The second is untouched: it is somebody else's request, and the store has not answered it.
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    /*
      And then it is answered, which is not decoration: a worktree write holds a **30-second deadline**,
      and a pending one left behind keeps that timer armed for the rest of the file. This suite runs
      under fake timers further down, where a stray timer is visible — `vi.getTimerCount()` counts it,
      and a test asserting "exactly one dial is in flight" starts seeing two. (Found by that test
      failing, which is how this one came to clean up after itself.)
    */
    const second = engine.sent.filter((c) => c.type === "worktree.create")[1] as { requestId: string };
    engine.fire({
      type: "worktree.lifecycle",
      change: "created",
      requestId: second.requestId,
      worktree: { worktreeId: "w-2", projectId: "p-1", ref: "feat/fine", path: "/w", isPrimary: false, status: { state: "clean", changedFiles: 0 } },
    });
    await expect(pending).resolves.toMatchObject({ worktreeId: "w-2" });
  });

  /*
    And the answer settles it just as precisely. `worktree.lifecycle{created}` is broadcast to every
    client on the machine, so the `requestId` is what tells a colleague's creation from ours - without
    it, a client would resolve its own pending form on somebody else's worktree.
  */
  it("resolves a worktree creation only for the request that asked", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    const mine = controller.createWorktree("p-1", "feat/mine");
    const sent = engine.sent.find((c) => c.type === "worktree.create") as { requestId: string };

    engine.fire({
      type: "worktree.lifecycle",
      change: "created",
      requestId: "somebody-elses-request",
      worktree: { worktreeId: "w-x", projectId: "p-1", ref: "feat/theirs", path: "/w", isPrimary: false, status: { state: "clean", changedFiles: 0 } },
    });
    let settled = false;
    void mine.then(() => {}, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    engine.fire({
      type: "worktree.lifecycle",
      change: "created",
      requestId: sent.requestId,
      worktree: { worktreeId: "w-1", projectId: "p-1", ref: "feat/mine", path: "/w", isPrimary: false, status: { state: "clean", changedFiles: 0 } },
    });
    await expect(mine).resolves.toMatchObject({ worktreeId: "w-1", ref: "feat/mine" });
  });

  /*
    A frame that never left is answered now rather than at the deadline: waiting thirty seconds to say
    "no connection" is indistinguishable from a button that did nothing.
  */
  it("rejects a worktree write that could not be sent", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    engine.send = () => false;
    const controller = createController(store, engine);

    await expect(controller.createWorktree("p-1", "feat/x")).rejects.toThrow(/was not sent/);
    await expect(controller.removeWorktree("w-1")).rejects.toThrow(/was not sent/);
  });

  /**
   * A rename carries a `requestId`, and a fresh one per call.
   *
   * Not decoration: renaming is permission-gated, so an observer's is refused - and the name they
   * typed exists nowhere but this client, because the row reverts the moment the rename is
   * submitted. An unattributed refusal leaves a client with two renames in flight guessing which
   * draft to hand back. Two calls, two ids, so the correlation is actually a key.
   */
  it("renameSession sends session.rename with a fresh requestId", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.renameSession("s-1", "My task");
    controller.renameSession("s-2", "My other task");

    const renames = engine.sent.filter((c) => c.type === "session.rename");
    expect(renames).toEqual([
      { type: "session.rename", sessionId: "s-1", name: "My task", requestId: expect.any(String) },
      { type: "session.rename", sessionId: "s-2", name: "My other task", requestId: expect.any(String) },
    ]);
    expect(new Set(renames.map((c) => (c as { requestId: string }).requestId)).size).toBe(2);
  });

  /**
   * `session.setDone` states the value it wants, so both directions go on the wire as sent - a
   * toggle would be the bug D5 exists to avoid, since this command crosses a relay and a retry of a
   * toggle flips twice.
   *
   * The return is "it left this client", which the header's undo affordance is gated on.
   */
  it("setSessionDone sends session.setDone with the value asked for", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    expect(controller.setSessionDone("s-1", true)).toBe(true);
    expect(controller.setSessionDone("s-1", false)).toBe(true);
    expect(engine.sent).toEqual([
      { type: "session.setDone", sessionId: "s-1", done: true },
      { type: "session.setDone", sessionId: "s-1", done: false },
    ]);
    // Delivered, so nothing is filed as a failure.
    expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
  });

  it("setSessionDone reports a non-delivery and says so to its caller", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    engine.send = () => false;
    const controller = createController(store, engine);

    expect(controller.setSessionDone("s-1", true)).toBe(false);
    // No `draft`: this carries none of the user's text, so it must not displace a failed message
    // that is holding the only copy of what somebody typed.
    const failure = store.getState().sendFailures.get("s-1");
    expect(failure?.sessionId).toBe("s-1");
    expect(failure?.what).toMatch(/mark done/i);
    expect(failure?.draft).toBeUndefined();
  });

  it("spawnTo sends session.spawn with a worktree target", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawnTo({ kind: "worktree.new", projectId: "p-1", ref: "feat/x", base: "main" }, "claude", {});
    // `toMatchObject`, because every spawn also carries a `requestId` the daemon echoes on its
    // answer; asserting the exact frame here would make this test the reason a correlation cannot
    // be added.
    expect(engine.sent[0]).toMatchObject({
      type: "session.spawn",
      machineId: "local",
      vendor: "claude",
      target: { kind: "worktree.new", projectId: "p-1", ref: "feat/x", base: "main" },
      args: {},
    });
  });

  it("connect emits project.list + worktree.list per project when projects are already known", async () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "project.list.result",
      projects: [{
        projectId: "p-1",
        machineId: "m-1",
        name: "x",
        path: "/x",
        vcs: {
          kind: "git",
          refKind: "branch",
          capabilities: {
            isolation: "worktree",
            branches: true,
            aheadBehind: true,
            merge: true,
            fileStatus: true,
            stage: true,
            needsConnection: false,
          },
        },
        defaultRef: "main",
        health: "ok",
      } satisfies ProjectInfo],
    });
    const engine = fakeEngine();
    const controller = createController(store, engine);
    await controller.connect();
    expect(engine.sent).toContainEqual({ type: "project.list" });
  });

  it("auto-emits worktree.list for VCS projects on project.list.result", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    createController(store, engine);
    const vcsProject = {
      projectId: "p-1",
      machineId: "m-1",
      name: "x",
      path: "/x",
      vcs: {
        kind: "git",
        refKind: "branch",
        capabilities: {
          isolation: "worktree",
          branches: true,
          aheadBehind: true,
          merge: true,
          fileStatus: true,
          stage: true,
          needsConnection: false,
        },
      },
      defaultRef: "main",
      health: "ok",
    } satisfies ProjectInfo;
    const plainProject = {
      projectId: "p-2",
      machineId: "m-1",
      name: "y",
      path: "/y",
      vcs: {
        kind: "none",
        refKind: "none",
        capabilities: {
          isolation: "none",
          branches: false,
          aheadBehind: false,
          merge: false,
          fileStatus: false,
          stage: false,
          needsConnection: false,
        },
      },
      defaultRef: undefined,
      health: "ok",
    } satisfies ProjectInfo;
    engine.fire({ type: "project.list.result", projects: [vcsProject, plainProject] });
    expect(engine.sent).toContainEqual({ type: "worktree.list", projectId: "p-1" });
    expect(engine.sent.find((c) => c.type === "worktree.list" && c.projectId === "p-2")).toBeUndefined();
  });

  it("auto-emits worktree.list when a new VCS project is added", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    createController(store, engine);
    const vcsProject = {
      projectId: "p-1",
      machineId: "m-1",
      name: "x",
      path: "/x",
      vcs: {
        kind: "git",
        refKind: "branch",
        capabilities: {
          isolation: "worktree",
          branches: true,
          aheadBehind: true,
          merge: true,
          fileStatus: true,
          stage: true,
          needsConnection: false,
        },
      },
      defaultRef: "main",
      health: "ok",
    } satisfies ProjectInfo;
    engine.fire({ type: "project.lifecycle", change: "added", project: vcsProject });
    expect(engine.sent).toContainEqual({ type: "worktree.list", projectId: "p-1" });
  });

  it("refetches the org tree and sessions after creating or deleting a relay checkout", async () => {
    const store = createSessionStore();
    const server = activateRelayServer(store);
    const engine = fakeEngine();
    const createdAt = "2026-06-25T00:00:00.000Z";
    const checkout = { checkoutId: "co-1", projectId: "op-1", machineId: "m-1",
      path: "/repo", daemonProjectId: "dp-1", createdAt };
    let attached = false;
    function tree(): OrgTree {
      return { workspaces: [{ workspaceId: "w-1", name: "Team", role: "owner", createdAt, projects: [{
        projectId: "op-1", workspaceId: "w-1", name: "Project", createdAt, checkouts: attached ? [checkout] : [],
      }] }] };
    }
    store.getState().setOrgTree(tree(), server.serverId);
    let orgFetches = 0;
    const fetchImpl = fakeRelayFetch({
      "/projects/op-1/checkouts": (init) => {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(init!.body as string)).toEqual({ machineId: "m-1", path: "/repo", daemonProjectId: "dp-1" });
        attached = true;
        return { body: checkout };
      },
      "/checkouts/co-1": (init) => {
        expect(init?.method).toBe("DELETE");
        attached = false;
        return { body: { ok: true } };
      },
      "/org": () => {
        orgFetches += 1;
        return { body: tree() };
      },
    });
    const controller = createController(store, engine, { fetchImpl });

    await controller.connectRelay("m-1");
    await vi.waitFor(() => expect(orgFetches).toBe(1));
    engine.sent.length = 0;
    await expect(controller.createCheckout("op-1", { machineId: "m-1", path: "/repo", daemonProjectId: "dp-1" }))
      .resolves.toMatchObject({ checkoutId: "co-1" });
    expect(engine.sent.filter(({ type }) => type === "session.list")).toHaveLength(1);
    engine.sent.length = 0;
    await expect(controller.deleteCheckout("co-1")).resolves.toBeUndefined();
    expect(engine.sent.filter(({ type }) => type === "session.list")).toHaveLength(1);
    expect(orgFetches).toBe(3);
    expect(store.getState().org).toEqual(tree());
    controller.dispose?.();
  });

  it("uses the active relay server to create a workspace", async () => {
    const store = createSessionStore();
    const server = activateRelayServer(store);
    const fetchImpl = fakeRelayFetch({
      "/org": () => {
        return { body: { workspaces: [] } };
      },
      "/workspaces": (init) => {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(init!.body as string)).toEqual({ name: "Team" });
        return { body: { workspaceId: "w-1", name: "Team", role: "owner", createdAt: "2026-06-25T00:00:00.000Z" } };
      },
    });
    const engine = fakeEngine();
    const controller = createController(store, engine, { fetchImpl });

    expect(selectActiveServer(store.getState())).toEqual(server);
    await expect(controller.createWorkspace("Team")).resolves.toMatchObject({ workspaceId: "w-1", projects: [] });
    expect(store.getState().org).toEqual({ workspaces: [] });
  });
});

/**
 * Switching between two servers on the same server (#194).
 *
 * A relay does not identify an server: joining a server means creating an server there, so two of
 * yours can live on one host. `switchContext` resolves the identity to connect as from the scope it
 * is handed, and while that resolution was `servers.find(a => a.relayUrl === contextId)` it
 * returned whichever of the two happened to be first - so switching to the second server
 * reconnected as the first, and the shell showed one identity's sessions under the other's name.
 */
describe("switchContext between two servers on one relay", () => {
  const RELAY = "http://relay.test";
  const first = {
    serverId: `${RELAY}#u-1`, relayUrl: RELAY, userId: "u-1",
    publicKey: "pk-1", secretKey: "sk-1", displayName: "Yihao",
  };
  const second = {
    serverId: `${RELAY}#u-2`, relayUrl: RELAY, userId: "u-2",
    publicKey: "pk-2", secretKey: "sk-2", displayName: "Yihao (review)",
  };

  it("connects as the server switched to, not as the first one on that relay", async () => {
    const store = createSessionStore();
    for (const server of [first, second]) {
      store.getState().addServer(server);
      store.getState().ensureContextForServer(server);
    }
    store.getState().setActiveScope({ contextId: first.serverId });
    const engine = fakeEngine();
    const controller = createController(store, engine, { reconnect: { enabled: false } });

    await controller.switchContext({ contextId: second.serverId, workspaceId: "w-2" });

    expect(store.getState().active).toEqual({ contextId: second.serverId, workspaceId: "w-2" });
    // The identity the transport was *built* with is the one that was picked. It signs this client's
    // relay auth and stamps its `client.hello`, so a wrong answer here is a wrong answer to the
    // relay and to every other participant.
    expect(engine.connectWithCalls).toHaveLength(1);
    const built = engine.connectWithCalls[0] as unknown as {
      options: { relayUrl: string; identity: { userId: string; publicKey: string }; clientHello: { name: string } };
    };
    expect(built.options.identity).toMatchObject({ userId: "u-2", publicKey: "pk-2" });
    expect(built.options.clientHello.name).toBe("Yihao (review)");
    // The relay is the same one either way - which is exactly why it cannot be what selects an server.
    expect(built.options.relayUrl).toBe(RELAY);
    // And it is a context of its own, still there beside the one left behind.
    expect(store.getState().contexts.get(first.serverId)?.identity?.userId).toBe("u-1");
    controller.dispose?.();
  });

  it("shows the new scope and dials without waiting for the old transport to close", async () => {
    const store = createSessionStore();
    store.getState().addServer(first);
    const engine = fakeEngine();
    let finishClose!: () => void;
    vi.spyOn(engine, "disconnect").mockImplementationOnce(() => new Promise<void>((resolve) => { finishClose = resolve; }));
    let finishDial!: () => void;
    const dial = vi.spyOn(engine, "connectWith").mockImplementationOnce(() => new Promise<void>((resolve) => { finishDial = resolve; }));
    const controller = createController(store, engine, { fetchImpl: fakeRelayFetch({}), reconnect: { enabled: false } });
    const scope = { contextId: first.serverId, workspaceId: "w-1" };

    try {
      const switched = controller.switchContext(scope);
      expect(store.getState().active).toEqual(scope);
      expect(store.getState().connection).toBe("connecting");
      expect(dial).toHaveBeenCalledOnce();
      finishDial();
      await switched;
      expect(store.getState().connection).toBe("connected");
      finishClose?.();
      await Promise.resolve();
      expect(store.getState().connection).toBe("connected");
    } finally {
      finishClose?.();
      finishDial?.();
      controller.dispose?.();
    }
  });

  it("keeps the live relay pool when changing workspaces within one membership", async () => {
    const store = createSessionStore();
    store.getState().addServer(first);
    const engine = fakeEngine();
    const close = vi.spyOn(engine, "disconnect");
    const controller = createController(store, engine, { fetchImpl: fakeRelayFetch({}), reconnect: { enabled: false } });

    try {
      await controller.switchContext({ contextId: first.serverId, workspaceId: "w-1" });
      close.mockClear();
      const scope = { contextId: first.serverId, workspaceId: "w-2" };
      const switched = controller.switchContext(scope);
      expect(store.getState().active).toEqual(scope);
      await switched;
      expect(close).not.toHaveBeenCalled();
      expect(engine.connectWithCalls).toHaveLength(1);
    } finally {
      controller.dispose?.();
    }
  });

  it("keeps an in-flight relay pool when changing workspaces within one membership", async () => {
    const store = createSessionStore();
    store.getState().addServer(first);
    const engine = fakeEngine();
    let finishDial!: () => void;
    const dial = vi.spyOn(engine, "connectWith").mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishDial = resolve;
    }));
    const controller = createController(store, engine, { fetchImpl: fakeRelayFetch({}), reconnect: { enabled: false } });

    try {
      const firstSwitch = controller.switchContext({ contextId: first.serverId, workspaceId: "w-1" });
      expect(store.getState().connection).toBe("connecting");
      const secondSwitch = controller.switchContext({ contextId: first.serverId, workspaceId: "w-2" });
      expect(store.getState().active).toEqual({ contextId: first.serverId, workspaceId: "w-2" });
      expect(dial).toHaveBeenCalledOnce();
      finishDial();
      await Promise.all([firstSwitch, secondSwitch]);
      expect(store.getState().active).toEqual({ contextId: first.serverId, workspaceId: "w-2" });
      expect(store.getState().connection).toBe("connected");
      expect(dial).toHaveBeenCalledOnce();
    } finally {
      finishDial?.();
      controller.dispose?.();
    }
  });
});

/**
 * `Controller.reconnect()` - replacing a live connection with a fresh one of the same shape.
 *
 * It exists for settings that are read when a transport is **constructed** and never again, of which
 * `relayOnly` is the one that matters: it becomes `iceTransportPolicy: "relay"` on every peer the
 * transport builds, so a user who turns on "hide my IP" mid-session is not protected until the
 * transport is rebuilt. See `RelayOnlySwitch`.
 */
describe("controller.reconnect", () => {
  it("rebuilds the transport, and the new one is built from the current settings", async () => {
    const store = createSessionStore();
    const server = activateRelayServer(store);
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connectRelayFanout();
    expect(engine.connectWithCalls).toHaveLength(1);
    expect((engine.connectWithCalls[0] as unknown as { options: { relayOnly?: boolean } }).options.relayOnly)
      .toBeUndefined();

    store.getState().setRelayOnly(server.serverId, true);
    await controller.reconnect();

    // A second transport, and it read the setting as it stands **now** - the whole point. The first
    // one cannot be changed, which is why this is a reconnect rather than a mutation.
    expect(engine.connectWithCalls).toHaveLength(2);
    expect((engine.connectWithCalls[1] as unknown as { options: { relayOnly?: boolean } }).options.relayOnly)
      .toBe(true);
    expect(store.getState().connection).toBe("connected");
  });

  /**
   * The teardown is awaited, so the user gets a turn in the middle of it - the consent dialog has
   * already closed by then. A reconnect that dialled unconditionally afterwards would land *last* and
   * undo whatever they did, which for a Disconnect means resurrecting the connection they just closed.
   */
  it("stands down instead of resurrecting a connection closed while it was tearing down", async () => {
    const store = createSessionStore();
    activateRelayServer(store);
    let releaseFirstClose: (() => void) | undefined;
    let closes = 0;
    const base = fakeEngine();
    const engine = {
      ...base,
      async disconnect() {
        closes += 1;
        // Only the reconnect's own teardown stalls; the user's Disconnect must be able to complete
        // inside that window, which is exactly the race being reproduced.
        if (closes === 1) await new Promise<void>((resolve) => { releaseFirstClose = resolve; });
      },
    };
    const controller = createController(store, engine);

    await controller.connectRelayFanout();
    expect(engine.connectWithCalls).toHaveLength(1);

    const reconnecting = controller.reconnect();
    await vi.waitFor(() => expect(releaseFirstClose).toBeDefined());
    const closing = controller.disconnect();
    releaseFirstClose!();
    await Promise.all([reconnecting, closing]);

    expect(engine.connectWithCalls, "the reconnect dialled over a newer disconnect").toHaveLength(1);
    expect(store.getState().connection).toBe("disconnected");
  });

  /**
   * Its one caller has already written the privacy setting by the time this runs, so a rejection here
   * is the worst possible failure: the UI would say "hidden" and nothing would have happened, with no
   * handler anywhere to notice. A transport that throws on close must not produce that.
   */
  it("does not reject when the transport throws on close", async () => {
    const store = createSessionStore();
    activateRelayServer(store);
    const base = fakeEngine();
    const engine = { ...base, async disconnect() { throw new Error("close failed"); } };
    const controller = createController(store, engine);

    await controller.connectRelayFanout();
    await expect(controller.reconnect()).resolves.toBeUndefined();
    // ...and the teardown still finished writing what it had done, rather than leaving a live-looking
    // UI over a connection the engine had already detached.
    expect(engine.connectWithCalls).toHaveLength(2);
  });

  it("is a no-op when nothing has ever connected, so there is no shape to restore", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.reconnect();

    expect(engine.connectWithCalls).toHaveLength(0);
    expect(store.getState().connection).toBe("disconnected");
  });
});

describe("connectLocal + the synthesized local machine", () => {
  /** A `daemon.info.result` with only the fields this suite cares about varied. */
  function daemonInfo(overrides: Partial<DaemonInfoResultMsg>): DaemonInfoResultMsg {
    return {
      type: "daemon.info.result",
      pid: 1234,
      port: 7878,
      url: "ws://127.0.0.1:7878",
      stateDir: "/state",
      logFile: "/state/daemon.log",
      nonce: "n-1",
      cadreVersion: "0.0.0",
      protocolVersion: "1.0.0",
      nodeVersion: "v22.0.0",
      startedBy: "app",
      startedAt: "2026-08-06T00:00:00Z",
      capabilities: [],
      bindings: [],
      ...overrides,
    };
  }

  function engineThatFailsToConnect(message: string) {
    const engine = fakeEngine();
    return { ...engine, async connect() { throw new Error(message); } };
  }

  it("writes exactly one machine into the local context on a successful connect", async () => {
    const store = createSessionStore();
    const controller = createController(store, fakeEngine());

    await controller.connect();

    expect(store.getState().connection).toBe("connected");
    expect([...store.getState().machines.values()]).toEqual([LOCAL_MACHINE]);
    expect(LOCAL_MACHINE).toEqual({
      machineId: "local",
      name: "This machine",
      online: true,
      lastSeenAt: "",
      capabilities: [],
    });
  });

  it("keeps the verified local hostname and machine id while the return dial is pending", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const server = { serverId: "other-scope", relayUrl: "http://relay.test", userId: "u", publicKey: "pk", secretKey: "sk", displayName: "User" };
    store.getState().addServer(server);
    const controller = createController(store, engine, { fetchImpl: fakeRelayFetch({}), reconnect: { enabled: false } });
    try {
      await controller.connect();
      engine.fire(daemonInfo({ machineId: "cms-local-binding" }));
      const read = engine.sent.find((command) => command.type === "machine.name.read");
      expect(read).toBeDefined();
      engine.fire({ type: "machine.name.result", requestId: read?.requestId, name: "Custom name",
        hostname: "DESKTOP-GKK8GOB", version: "v1" });
      await controller.switchContext({ contextId: server.serverId });
      let finish!: () => void;
      vi.spyOn(engine, "connect").mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
      const back = controller.switchContext({ contextId: "local" });
      expect(store.getState().active.contextId).toBe("local");
      expect(store.getState().connection).toBe("connecting");
      expect([...store.getState().machines.values()]).toEqual([
        expect.objectContaining({ machineId: "cms-local-binding", name: "DESKTOP-GKK8GOB" }),
      ]);
      finish();
      await back;
      expect(store.getState().machines.get("cms-local-binding")?.name).toBe("DESKTOP-GKK8GOB");
    } finally {
      controller.dispose?.();
    }
  });

  /**
   * The local half of the mode advertisement.
   *
   * {@link LOCAL_MACHINE} is a client-side literal, so it can only claim the id and the name - which
   * vendors are installed, and which of them have a working PTY adapter, are facts only the daemon
   * holds. `daemon.info` is how a local client asks for them, and the answer has to land on the roster
   * row every spawn surface looks the machine up in, or the local case keeps guessing while the relay
   * case does not.
   */
  it("asks the local daemon what it can run, and files the answer on the local machine row", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    expect(engine.sent).toContainEqual({ type: "daemon.info" });

    engine.fire(daemonInfo({
      capabilities: ["claude", "codex"],
      adapters: [{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }],
    }));

    const machine = store.getState().machines.get("local")!;
    expect(machine.capabilities).toEqual(["claude", "codex"]);
    expect(machine.adapters).toEqual([{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }]);
    // Still one row, still the same identity - this upgrades the machine, it does not add another.
    expect([...store.getState().machines.keys()]).toEqual(["local"]);
    expect(machine.name).toBe(LOCAL_MACHINE.name);
  });

  /**
   * The model list takes the same route as `adapters`, and needs its own case because it is the one
   * advertisement that reaches a *relay* machine by a different path: `MachineInfo` carries it in the
   * roster, so a missing spread here is invisible everywhere except the box in front of you - the
   * composer would offer models on every machine but the local one.
   */
  it("files the daemon's model list on the local machine row", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    engine.fire(daemonInfo({
      capabilities: ["claude"],
      models: [{ vendor: "claude", id: "opus", label: "Opus", source: "vendor" }],
    }));

    expect(store.getState().machines.get("local")!.models).toEqual([
      { vendor: "claude", id: "opus", label: "Opus", source: "vendor" },
    ]);
  });

  /**
   * And absent stays absent, for a sharper reason than `adapters` has: a machine's list is harvested
   * from sessions that have actually run, so *every* freshly started daemon reports nothing. An
   * invented `[]` would be a daemon claiming it can run no models at all.
   */
  it("leaves models absent when the daemon has none to report yet", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    engine.fire(daemonInfo({ capabilities: ["claude"] }));

    expect("models" in store.getState().machines.get("local")!).toBe(false);
  });

  /**
   * A daemon that predates the field says nothing, and "nothing" must not be written down as "none":
   * `advertisesMode` answers false for an empty list, so an invented `[]` would take the terminal
   * option away from every install running an older daemon.
   */
  it("leaves adapters absent when the daemon does not advertise them", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    engine.fire(daemonInfo({ capabilities: ["claude"] }));

    const machine = store.getState().machines.get("local")!;
    expect(machine.capabilities).toEqual(["claude"]);
    expect("adapters" in machine).toBe(false);
    // Nothing missing is not the same claim as "this daemon does not report what is missing", and
    // neither is an invented empty list. Absent on the wire stays absent on the row.
    expect("unavailable" in machine).toBe(false);
  });

  /**
   * **Why a vendor is missing, kept rather than thrown away.**
   *
   * `capabilities` says a vendor cannot run here; `unavailable` says why, in the resolver's own
   * words - the executable it looked for and the two fixes. It is carried by `daemon.info.result`
   * alone, so this is the only place it can be captured, and dropping it left every surface
   * downstream to invent a reason: the terminal notes settled on "node-pty failed to load", which
   * sends somebody whose real problem is an uninstalled CLI to debug a native module.
   */
  it("keeps the daemon's reason for a vendor it cannot launch", async () => {
    const said = "Claude Code was not found on PATH (looked for claude.exe). Install Claude Code, or set CADRE_CLAUDE_PATH.";
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    engine.fire(daemonInfo({
      capabilities: ["codex"],
      adapters: [{ vendor: "codex", mode: "sdk" }],
      unavailable: [{ vendor: "claude", reason: said }],
    }));

    const machine = store.getState().machines.get("local")!;
    expect(machine.capabilities).toEqual(["codex"]);
    expect(machine.unavailable).toEqual([{ vendor: "claude", reason: said }]);
  });

  /**
   * The local machine's path rules, filed on the row the workbench reads (#33).
   *
   * The GUI addresses every machine through one `cadre://` provider, so "how does this machine
   * spell its paths" has to be answerable for the local daemon exactly the way it is for a relayed
   * one. Until this result lands the row says nothing - which is a real state, not a bug, and the
   * one the path-shape fallback exists for.
   */
  it("files the local daemon's path style on the machine row, and says nothing until it lands", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    expect("pathStyle" in store.getState().machines.get("local")!).toBe(false);

    engine.fire(daemonInfo({ capabilities: ["claude"], pathStyle: "windows" }));
    expect(store.getState().machines.get("local")!.pathStyle).toBe("windows");
  });

  it("leaves the path style absent when the daemon does not report one", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    engine.fire(daemonInfo({ capabilities: ["claude"] }));

    expect("pathStyle" in store.getState().machines.get("local")!).toBe(false);
  });

  /**
   * The bug this whole seam exists to close.
   *
   * `LOCAL_MACHINE` says `"local"`, which is cadred's id only until it is bound to a relay. From the
   * first binding on the daemon renames itself after that binding and stamps every session and every
   * project with the cuid - so a client that keeps saying `"local"` holds a roster of one machine
   * while every session names a different one. `groupSessionsByMachine` then synthesizes an
   * off-roster group titled by the raw cuid, holding *all* the daemon's sessions, and marks it
   * `known: false`, which renders as "CADRE does not know what you may do on this machine, so its
   * settings are read-only" about the box the user is sitting at, over a loopback socket.
   */
  it("adopts the machine id the daemon's binding names, so the roster and the sessions agree", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    engine.fire(daemonInfo({
      capabilities: ["claude"],
      machineId: "cmt9n1b3b0009a1ao",
      bindings: [{ bindingId: "b-1", relayUrl: "https://relay.example", machineId: "cmt9n1b3b0009a1ao" }],
    }));

    // One row, under the id the daemon actually stamps - not two, and not the seed.
    expect([...store.getState().contexts.get("local")!.machines.keys()]).toEqual(["cmt9n1b3b0009a1ao"]);
    const machine = store.getState().machines.get("cmt9n1b3b0009a1ao")!;
    expect(machine.name).toBe(LOCAL_MACHINE.name);
    expect(machine.capabilities).toEqual(["claude"]);
    // The derivation `selectLocalMachineId` promises, now that it has something true to derive from.
    expect(selectLocalMachineId(store.getState())).toBe("cmt9n1b3b0009a1ao");
  });

  /**
   * The guard has to admit the adopted id as well as the seed. A reconnect re-sends `daemon.info` and
   * the row is already renamed by then, so a guard that only knew `"local"` would drop the second
   * answer on the floor - taking the capabilities, the models and the path style with it, on exactly
   * the connection most likely to have changed them.
   */
  it("keeps filing advertisements on the row after it has been renamed", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    const bindings = [{ bindingId: "b-1", relayUrl: "https://relay.example", machineId: "m-cuid" }];

    await controller.connect();
    engine.fire(daemonInfo({ capabilities: ["claude"], machineId: "m-cuid", bindings }));
    engine.fire(daemonInfo({
      capabilities: ["claude", "codex"],
      machineId: "m-cuid",
      bindings,
      models: [{ vendor: "claude", id: "opus", label: "Opus", source: "vendor" }],
    }));

    expect([...store.getState().contexts.get("local")!.machines.keys()]).toEqual(["m-cuid"]);
    expect(store.getState().machines.get("m-cuid")!.capabilities).toEqual(["claude", "codex"]);
    expect(store.getState().machines.get("m-cuid")!.models).toHaveLength(1);
  });

  /**
   * The one direction the id must not travel.
   *
   * `cadred` fixes the id it stamps sessions with once, at startup, and does not restamp what it has
   * already reported - so a binding removed while the daemon runs leaves every existing session
   * naming the cuid. A later `daemon.info.result` with an empty `bindings` would then put the roster
   * back on `"local"`, out of step with them again, and with no binding left to recover the right
   * answer from.
   */
  it("does not fall back to the seed id once a daemon has named a real one", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    engine.fire(daemonInfo({ capabilities: ["claude"], machineId: "m-cuid" }));
    // A daemon too old to state its id at all, which is the only way the field goes absent.
    engine.fire(daemonInfo({ capabilities: ["claude", "codex"] }));

    expect([...store.getState().contexts.get("local")!.machines.keys()]).toEqual(["m-cuid"]);
    // Still applied, rather than the whole result being dropped to protect the id.
    expect(store.getState().machines.get("m-cuid")!.capabilities).toEqual(["claude", "codex"]);
  });

  /**
   * The case that sent the first draft of this back: **enrol a daemon that is already running.**
   *
   * `daemon.info.result` carries two things that look interchangeable and are not. `bindings` is
   * recomputed from the live uplink set on every call, because the enrolment UI has to see a binding
   * the instant one is made. `machineId` is the id the daemon *stamps* with, fixed at startup and
   * never re-applied to work it has already reported.
   *
   * So a daemon that booted unbound and was enrolled from the GUI a minute later advertises a
   * binding whose cuid nothing on disk carries, for the rest of the process. A client deriving
   * identity from `bindings[0]` renames the row to that cuid, every session keeps saying `"local"`,
   * and the off-roster group this whole change exists to remove comes straight back - with the
   * labels swapped, and unrecoverable, because an adopted id is deliberately never handed back.
   */
  it("keeps the stamped id when a binding is made after the daemon started", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    // Bound *now* - but still stamping `"local"`, because it was not bound when it started.
    engine.fire(daemonInfo({
      capabilities: ["claude"],
      machineId: "local",
      bindings: [{ bindingId: "b-1", relayUrl: "https://relay.example", machineId: "m-cuid" }],
    }));

    expect([...store.getState().contexts.get("local")!.machines.keys()]).toEqual(["local"]);
    // And the advertisement still landed: the row is not sacrificed to protect the id.
    expect(store.getState().machines.get("local")!.capabilities).toEqual(["claude"]);
  });

  /**
   * A late answer must not resurrect a roster the disconnect emptied - the local row would then claim
   * a machine for a connection that no longer exists.
   */
  it("ignores a daemon.info.result that arrives after the local context was torn down", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    await controller.disconnect();
    engine.fire(daemonInfo({ capabilities: ["claude"], adapters: [{ vendor: "claude", mode: "pty" }] }));

    expect([...store.getState().contexts.get("local")!.machines.values()]).toEqual([]);
  });

  it("leaves other contexts' machine maps untouched", async () => {
    const store = createSessionStore();
    const server = relayUser();
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    const relayMachine = { machineId: "m-relay", name: "Studio", online: true, lastSeenAt: "2026-08-06T00:00:00Z", capabilities: [] };
    store.getState().setMachines([relayMachine], server.serverId);
    expect(store.getState().active.contextId).toBe("local");
    const controller = createController(store, fakeEngine());

    await controller.connect();

    expect([...store.getState().contexts.get("local")!.machines.keys()]).toEqual(["local"]);
    expect([...store.getState().contexts.get(server.serverId)!.machines.values()]).toEqual([relayMachine]);
  });

  it("clears the local machine and drops the empty transport error string on failure", async () => {
    const store = createSessionStore();
    const controller = createController(store, engineThatFailsToConnect("websocket connection error"));

    await controller.connect();

    expect(store.getState().connection).toBe("error");
    expect(store.getState().connectionError).toBeUndefined();
    expect(store.getState().machines.size).toBe(0);
  });

  it("keeps a real failure message verbatim", async () => {
    const store = createSessionStore();
    const controller = createController(store, engineThatFailsToConnect("invalid url scheme"));

    await controller.connect();

    expect(store.getState().connection).toBe("error");
    expect(store.getState().connectionError).toBe("invalid url scheme");
    expect(store.getState().machines.size).toBe(0);
  });

  it("clears the local machine when the local connection is torn down", async () => {
    const store = createSessionStore();
    const controller = createController(store, fakeEngine());
    await controller.connect();
    expect(store.getState().machines.size).toBe(1);

    await controller.disconnect();

    expect(store.getState().connection).toBe("disconnected");
    expect(store.getState().machines.size).toBe(0);
  });
});

describe("superseded connection attempts", () => {
  /** An engine whose local `connect` never settles until the test decides how it ends. */
  function deferredLocalEngine() {
    let settle!: { resolve: () => void; reject: (e: unknown) => void };
    const pending = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
    const engine = fakeEngine();
    return { engine: { ...engine, connect: () => pending }, settle };
  }

  /**
   * The same, for the two dials that go through `connectWith` rather than `connect`.
   *
   * `connectRelayMachine` and `connectRelayFanoutActive` carry their own copies of the generation
   * guard, and copies are exactly what goes untested: driving `connectLocal` alone leaves all four
   * `isCurrent()` calls in the relay paths deletable with the suite still green, which is a
   * connected app that a superseded relay dial can flip to `error` - or a disconnected one it can
   * report `connected` over, with a transport pool nothing owns left running behind it.
   */
  function deferredRelayEngine() {
    let settle!: { resolve: () => void; reject: (e: unknown) => void };
    const pending = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
    const engine = fakeEngine();
    return {
      engine: {
        ...engine,
        async connectWith(transport: SessionTransport) {
          engine.connectWithCalls.push(transport);
          await pending;
        },
      },
      settle,
      sent: engine.sent,
    };
  }

  /** No relay is reachable from a unit test; `refreshOrgTree` swallows the rejection by design. */
  const offlineFetch = (async () => {
    throw new Error("no network in this test");
  }) as unknown as typeof fetch;

  /** `switchContext` awaits a real disconnect first, so "connecting" is several ticks away. */
  async function untilConnecting(store: ReturnType<typeof createSessionStore>): Promise<void> {
    for (let i = 0; i < 50 && store.getState().connection !== "connecting"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(store.getState().connection).toBe("connecting");
  }

  it("does not let an abandoned local attempt overwrite the context that replaced it", async () => {
    const { engine, settle } = deferredLocalEngine();
    const store = createSessionStore();
    const controller = createController(store, engine as unknown as Engine);
    const server = relayUser();
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);

    const boot = controller.switchContext({ contextId: "local" });
    await untilConnecting(store);

    await controller.switchContext({ contextId: server.serverId });
    expect(store.getState().connection).toBe("connected");

    // The orphaned local socket finally fails. Before the generation guard this reported its own
    // failure over the relay that had already won, leaving a connected app claiming "error".
    settle.reject(new Error("websocket connection error"));
    await boot;

    expect(store.getState().active.contextId).toBe(server.serverId);
    expect(store.getState().connection).toBe("connected");
  });

  it("does not let an abandoned local attempt report success after a disconnect", async () => {
    const { engine, settle } = deferredLocalEngine();
    const store = createSessionStore();
    const controller = createController(store, engine as unknown as Engine);

    const boot = controller.switchContext({ contextId: "local" });
    await untilConnecting(store);
    await controller.disconnect();
    expect(store.getState().connection).toBe("disconnected");

    settle.resolve();
    await boot;

    expect(store.getState().connection).toBe("disconnected");
    expect(store.getState().machines.size).toBe(0);
  });

  it("does not let an abandoned relay-machine attempt overwrite the context that replaced it", async () => {
    const { engine, settle } = deferredRelayEngine();
    const store = createSessionStore();
    activateRelayServer(store);
    const controller = createController(store, engine as unknown as Engine, { fetchImpl: offlineFetch });

    const boot = controller.connectRelay("m-1");
    await untilConnecting(store);

    // The user gives up on the relay and goes back to the daemon, which connects.
    await controller.switchContext({ contextId: "local" });
    expect(store.getState().connection).toBe("connected");

    settle.reject(new Error("relay unreachable"));
    await boot;

    // `setConnection` writes to whichever context is *active*, so an unguarded failure lands on
    // the local one: a working daemon connection reporting the relay's error.
    expect(store.getState().active.contextId).toBe("local");
    expect(store.getState().connection).toBe("connected");
    expect(store.getState().connectionError).toBeUndefined();
  });

  it("does not let an abandoned relay-machine attempt report success after a disconnect", async () => {
    const { engine, settle, sent } = deferredRelayEngine();
    const store = createSessionStore();
    activateRelayServer(store);
    const controller = createController(store, engine as unknown as Engine, { fetchImpl: offlineFetch });

    const boot = controller.connectRelay("m-1");
    await untilConnecting(store);
    await controller.disconnect();
    expect(store.getState().connection).toBe("disconnected");

    settle.resolve();
    await boot;

    expect(store.getState().connection).toBe("disconnected");
    // And nothing was sent down the socket the user asked to be rid of.
    expect(sent).toEqual([]);
  });

  it("does not let an abandoned fan-out attempt overwrite the context that replaced it", async () => {
    const { engine, settle } = deferredRelayEngine();
    const store = createSessionStore();
    activateRelayServer(store);
    const controller = createController(store, engine as unknown as Engine, { fetchImpl: offlineFetch });

    const boot = controller.connectRelayFanout();
    await untilConnecting(store);

    await controller.switchContext({ contextId: "local" });
    expect(store.getState().connection).toBe("connected");

    settle.reject(new Error("relay unreachable"));
    await boot;

    expect(store.getState().active.contextId).toBe("local");
    expect(store.getState().connection).toBe("connected");
    expect(store.getState().connectionError).toBeUndefined();
  });

  it("does not let an abandoned fan-out attempt report success after a disconnect", async () => {
    const { engine, settle } = deferredRelayEngine();
    const store = createSessionStore();
    activateRelayServer(store);
    const controller = createController(store, engine as unknown as Engine, { fetchImpl: offlineFetch });

    const boot = controller.connectRelayFanout();
    await untilConnecting(store);
    await controller.disconnect();
    expect(store.getState().connection).toBe("disconnected");

    settle.resolve();
    await boot;

    // Not merely the dot: an unguarded success also re-subscribes the fan-out reconciler to the
    // store, so the pool `disconnectEngine` let go would start adding machines again.
    expect(store.getState().connection).toBe("disconnected");
  });

  // `setOrgTree` defaults to whichever context is active when it is *called*, and the fetch it
  // follows is awaited - so a context switch in flight files a relay's workspaces under the local
  // context, where nothing else can correct them.
  it("files a refreshed org tree under the server that asked for it, not the context in front", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const server = activateRelayServer(store);
    let releaseTree: (() => void) | undefined;
    const treeRequested = new Promise<void>((resolve) => { releaseTree = resolve; });
    let deliverTree: (() => void) | undefined;
    const treeHeld = new Promise<void>((resolve) => { deliverTree = resolve; });
    const workspace = { workspaceId: "ws-1", name: "Core", role: "owner", createdAt: "2026-08-08T00:00:00.000Z" };

    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/challenge")) {
        return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
      }
      if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
      if (url.endsWith("/workspaces")) return { ok: true, status: 200, json: async () => workspace };
      if (url.endsWith("/org")) {
        releaseTree?.();
        await treeHeld;
        return { ok: true, status: 200, json: async () => ({ workspaces: [{ ...workspace, projects: [] }] }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as unknown as typeof fetch;

    const controller = createController(store, engine, { fetchImpl });
    const pending = controller.createWorkspace("Core");

    await treeRequested;
    store.getState().setActiveScope({ contextId: "local" });
    deliverTree?.();
    await pending;

    expect(store.getState().contexts.get(server.serverId)?.org?.workspaces.map((w) => w.workspaceId)).toEqual(["ws-1"]);
    expect(store.getState().contexts.get("local")?.org).toBeUndefined();
  });

  /*
   * `GET /org` runs once per connect and on an inbound `org` event - and an org event describes a
   * *change*, so a quiet relay never prompts a second look. That made one failed fetch permanent:
   * the catch cleared the tree, `selectActiveWorkspace` fell through to "No workspace", and the
   * sidebar said "No projects yet" over a connection that was still green.
   */
  describe("a workspace list that fails to load", () => {
    const workspace = { workspaceId: "ws-1", name: "Core", role: "owner", createdAt: "2026-08-08T00:00:00.000Z" };

    /** `/org` answers, then refuses every time after that. Counts the attempts. */
    function orgThatBreaksAfterTheFirstCall() {
      const calls = { count: 0 };
      const fetchImpl = vi.fn(async (url: string) => {
        if (url.endsWith("/auth/challenge")) {
          return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
        }
        if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
        if (url.endsWith("/workspaces")) return { ok: true, status: 200, json: async () => workspace };
        if (url.endsWith("/org")) {
          calls.count += 1;
          if (calls.count > 1) throw new Error("relay unreachable");
          return { ok: true, status: 200, json: async () => ({ workspaces: [{ ...workspace, projects: [] }] }) };
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as unknown as typeof fetch;
      return { fetchImpl, calls };
    }

    it("keeps the workspaces it already had, and comes back for them", async () => {
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        const server = activateRelayServer(store);
        const { fetchImpl, calls } = orgThatBreaksAfterTheFirstCall();
        const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });
        const workspaceIds = () =>
          store.getState().contexts.get(server.serverId)?.org?.workspaces.map((w) => w.workspaceId);

        await controller.createWorkspace("Core");
        expect(workspaceIds()).toEqual(["ws-1"]);

        // The refresh that fails. The tree must survive it: a failed fetch is not evidence that the
        // org is empty, and clearing it here is the regression this covers.
        await controller.createWorkspace("Core");
        expect(calls.count).toBe(2);
        expect(workspaceIds()).toEqual(["ws-1"]);

        // And it asks again on its own, rather than waiting for a restart.
        await vi.advanceTimersByTimeAsync(1_000);
        expect(calls.count).toBe(3);

        controller.dispose?.();
      } finally {
        vi.useRealTimers();
      }
    });

    /*
     * #203 §F, review finding: a revoked device's org fetch is refused for good. It must not spend
     * the retry budget and then add "The workspace list could not be loaded" beside the notice the
     * machine-list registry raises for the same refusal.
     */
    it("neither retries nor reports a revoked device's refused org fetch", async () => {
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        activateRelayServer(store);
        const problems: string[] = [];
        let verifies = 0;
        let orgs = 0;
        const fetchImpl = vi.fn(async (url: string) => {
          if (url.endsWith("/auth/challenge")) {
            return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
          }
          if (url.endsWith("/auth/verify")) {
            verifies += 1;
            // The first sign-in works, so the tree is there; from then on this device is revoked.
            if (verifies === 1) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
            return { ok: false, status: 403, json: async () => ({ error: "device revoked" }) };
          }
          if (url.endsWith("/workspaces")) return { ok: true, status: 200, json: async () => workspace };
          if (url.endsWith("/org")) {
            orgs += 1;
            return { ok: true, status: 200, json: async () => ({ workspaces: [{ ...workspace, projects: [] }] }) };
          }
          throw new Error(`unexpected fetch ${url}`);
        }) as unknown as typeof fetch;
        const controller = createController(store, fakeEngine(), {
          fetchImpl,
          reconnect: { enabled: false },
          onProblem: (what) => problems.push(what),
        });

        // The create signs in once; the org refresh it triggers signs in again and is refused (and
        // so does the one-shot machine-access fetch that follows it, which never retries anyway).
        await controller.createWorkspace("Core");
        await vi.advanceTimersByTimeAsync(0);
        const afterRefusal = verifies;
        expect(afterRefusal).toBeGreaterThanOrEqual(2);
        expect(orgs).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000); // far past the whole 1s + 2s + 4s backoff

        expect(verifies).toBe(afterRefusal); // nothing asked again
        expect(problems).not.toContain(ORG_TREE_UNAVAILABLE);

        controller.dispose?.();
      } finally {
        vi.useRealTimers();
      }
    });

    /*
     * Second review: an outage arms a retry, and then an independent refresh is refused. The armed
     * retry has to go with the refusal, or it signs in again anyway.
     */
    it("cancels a retry an outage armed once a refresh is refused", async () => {
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        activateRelayServer(store);
        let verifies = 0;
        let refuseAfter = Number.POSITIVE_INFINITY;
        const fetchImpl = vi.fn(async (url: string) => {
          if (url.endsWith("/auth/challenge")) {
            return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
          }
          if (url.endsWith("/auth/verify")) {
            verifies += 1;
            if (verifies > refuseAfter) return { ok: false, status: 403, json: async () => ({ error: "device revoked" }) };
            return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
          }
          if (url.endsWith("/workspaces")) return { ok: true, status: 200, json: async () => workspace };
          if (url.endsWith("/org")) throw new Error("relay unreachable");
          throw new Error(`unexpected fetch ${url}`);
        }) as unknown as typeof fetch;
        const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });

        await controller.createWorkspace("Core"); // the org fetch fails, which arms a 1s retry
        await vi.advanceTimersByTimeAsync(0);
        // The next create signs in once more; the refresh after it is refused.
        refuseAfter = verifies + 1;
        await controller.createWorkspace("Core");
        await vi.advanceTimersByTimeAsync(0);
        const afterRefusal = verifies;
        await vi.advanceTimersByTimeAsync(60_000);

        expect(verifies).toBe(afterRefusal);
        controller.dispose?.();
      } finally {
        vi.useRealTimers();
      }
    });

    it("says so out loud once the retries are spent", async () => {
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        activateRelayServer(store);
        const problems: string[] = [];
        const { fetchImpl, calls } = orgThatBreaksAfterTheFirstCall();
        const controller = createController(store, fakeEngine(), {
          fetchImpl,
          reconnect: { enabled: false },
          onProblem: (what) => problems.push(what),
        });

        await controller.createWorkspace("Core"); // succeeds, so the tree is there to keep
        await controller.createWorkspace("Core"); // and from here every attempt refuses

        // Nothing is said while there is still a try left: a blip that heals itself must not
        // interrupt. 1s + 2s + 4s is the whole backoff.
        expect(problems).toEqual([]);
        await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000);

        expect(calls.count).toBe(5);
        expect(problems).toEqual([ORG_TREE_UNAVAILABLE]);

        controller.dispose?.();
      } finally {
        vi.useRealTimers();
      }
    });

    /** `/org` answers, refuses the next `refusals` calls, then answers again. */
    function orgThatRecoversAfter(refusals: number) {
      const calls = { count: 0 };
      const fetchImpl = vi.fn(async (url: string) => {
        if (url.endsWith("/auth/challenge")) {
          return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
        }
        if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
        if (url.endsWith("/workspaces")) return { ok: true, status: 200, json: async () => workspace };
        if (url.endsWith("/org")) {
          calls.count += 1;
          if (calls.count > 1 && calls.count <= 1 + refusals) throw new Error("relay unreachable");
          return { ok: true, status: 200, json: async () => ({ workspaces: [{ ...workspace, projects: [] }] }) };
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as unknown as typeof fetch;
      return { fetchImpl, calls };
    }

    it("takes the notice back down once the list loads again", async () => {
      // A workbench problem is held until something removes it - there is no timeout - so a notice
      // reported on an outage that has since healed sits over a relay that is answering fine. That
      // is the same "screen disagrees with reality" failure this retry exists to fix.
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        activateRelayServer(store);
        const problems: string[] = [];
        const resolved: string[] = [];
        const { fetchImpl, calls } = orgThatRecoversAfter(4);
        const controller = createController(store, fakeEngine(), {
          fetchImpl,
          reconnect: { enabled: false },
          onProblem: (what) => problems.push(what),
          onProblemResolved: (what) => resolved.push(what),
        });

        await controller.createWorkspace("Core"); // answers
        await controller.createWorkspace("Core"); // and from here the whole budget refuses
        await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000);
        expect(problems).toEqual([ORG_TREE_UNAVAILABLE]);

        const before = resolved.length;
        await controller.createWorkspace("Core"); // the relay is back
        expect(calls.count).toBe(6);
        expect(resolved.slice(before)).toEqual([ORG_TREE_UNAVAILABLE]);

        controller.dispose?.();
      } finally {
        vi.useRealTimers();
      }
    });

    it("gets a fresh set of tries the next time it is asked", async () => {
      // The spent budget belongs to one outage, not to the rest of the session. Left at its limit it
      // gave every later refresh a single attempt and no retry at all - so the second outage got the
      // pre-fix behaviour back, which is the shape of bug that hides inside a fix.
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        activateRelayServer(store);
        const { fetchImpl, calls } = orgThatBreaksAfterTheFirstCall();
        const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });

        await controller.createWorkspace("Core");
        await controller.createWorkspace("Core");
        await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000);
        expect(calls.count).toBe(5); // one attempt plus the three retries

        // Asked again, and the same four tries follow rather than one.
        await controller.createWorkspace("Core");
        await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000);
        expect(calls.count).toBe(9);

        controller.dispose?.();
      } finally {
        vi.useRealTimers();
      }
    });

    it("arms nothing for a relay the user has already left", async () => {
      // The guard is on the failure rather than on the timer. A `GET /org` still in flight when the
      // user steps onto another relay comes back to a sidebar nobody is looking at, and arming for it
      // would spend the *new* relay's retry budget on the old one's outage.
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        const first = activateRelayServer(store);
        const second = { ...first, serverId: "http://other.test#u-2", relayUrl: "http://other.test", userId: "u-2" };
        let refuse: (() => void) | undefined;
        const orgCalls = { count: 0 };
        const fetchImpl = vi.fn(async (url: string) => {
          if (url.endsWith("/auth/challenge")) {
            return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
          }
          if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
          if (url.endsWith("/workspaces")) return { ok: true, status: 200, json: async () => workspace };
          if (url.endsWith("/org")) {
            orgCalls.count += 1;
            return new Promise((_resolve, reject) => {
              refuse = () => reject(new Error("relay unreachable"));
            });
          }
          throw new Error(`unexpected fetch ${url}`);
        }) as unknown as typeof fetch;
        const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });

        const pending = controller.createWorkspace("Core");
        await vi.advanceTimersByTimeAsync(0);
        store.getState().addServer(second);
        store.getState().ensureContextForServer(second);
        store.getState().setActiveScope({ contextId: second.serverId });
        refuse!();
        await pending;

        // Nothing comes back for the relay that was left behind, however long the clock runs.
        await vi.advanceTimersByTimeAsync(10_000);
        expect(orgCalls.count).toBe(1);

        controller.dispose?.();
      } finally {
        vi.useRealTimers();
      }
    });

    /**
     * The notice belongs to the connection that raised it.
     *
     * `teardownConnection` stood the retry timer down but left the reported problem standing, and a
     * workbench problem has no timeout - so once the budget was spent, the notice outlived the relay
     * it described and went on saying "The workspace list could not be loaded" over the next one.
     * `AppShell` already clears `MACHINE_LIST_UNAVAILABLE` in its effect cleanup for exactly this
     * reason; this is the same rule on the other path.
     */
    it("takes the notice down with the connection that raised it", async () => {
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        activateRelayServer(store);
        const problems: string[] = [];
        const resolved: string[] = [];
        const { fetchImpl } = orgThatBreaksAfterTheFirstCall();
        const controller = createController(store, fakeEngine(), {
          fetchImpl,
          reconnect: { enabled: false },
          onProblem: (what) => problems.push(what),
          onProblemResolved: (what) => resolved.push(what),
        });

        await controller.createWorkspace("Core");
        await controller.createWorkspace("Core");
        await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000);
        expect(problems).toEqual([ORG_TREE_UNAVAILABLE]);

        // Sliced from here: a successful `/org` resolves the key whether or not anything was
        // reported, so the first `createWorkspace` above has already put one entry in this array.
        // The claim is about the disconnect, so only what the disconnect adds may be counted.
        const before = resolved.length;
        await controller.disconnect();

        expect(resolved.slice(before)).toEqual([ORG_TREE_UNAVAILABLE]);
        controller.dispose?.();
      } finally {
        vi.useRealTimers();
      }
    });

    /**
     * A workbench problem is keyed by its `what` **globally**, so it describes whatever relay is in
     * front of the user - and only that one may take it down. The success path resolved it
     * unconditionally, one line under a `cancelOrgRetry(server.serverId)` that does check ownership,
     * so a `GET /org` still in flight when the user stepped onto another relay cleared the notice
     * that belonged to the relay they were actually looking at.
     */
    it("does not clear the notice on a late success for a relay left behind", async () => {
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        const first = activateRelayServer(store);
        const second = { ...first, serverId: "http://other.test#u-2", relayUrl: "http://other.test", userId: "u-2" };
        let answer: (() => void) | undefined;
        const fetchImpl = vi.fn(async (url: string) => {
          if (url.endsWith("/auth/challenge")) {
            return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
          }
          if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
          if (url.endsWith("/workspaces")) return { ok: true, status: 200, json: async () => workspace };
          if (url.endsWith("/org")) {
            return new Promise((resolve) => {
              answer = () => resolve({ ok: true, status: 200, json: async () => ({ workspaces: [] }) });
            });
          }
          throw new Error(`unexpected fetch ${url}`);
        }) as unknown as typeof fetch;
        const resolved: string[] = [];
        const controller = createController(store, fakeEngine(), {
          fetchImpl,
          reconnect: { enabled: false },
          onProblemResolved: (what) => resolved.push(what),
        });

        const pending = controller.createWorkspace("Core");
        await vi.advanceTimersByTimeAsync(0);
        store.getState().addServer(second);
        store.getState().ensureContextForServer(second);
        store.getState().setActiveScope({ contextId: second.serverId });
        answer!();
        await pending;

        expect(resolved).not.toContain(ORG_TREE_UNAVAILABLE);
        controller.dispose?.();
      } finally {
        vi.useRealTimers();
      }
    });

    it("stops retrying once the controller is disposed", async () => {
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        activateRelayServer(store);
        const { fetchImpl, calls } = orgThatBreaksAfterTheFirstCall();
        const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });

        await controller.createWorkspace("Core");
        await controller.createWorkspace("Core");
        const spent = calls.count;
        controller.dispose?.();

        await vi.advanceTimersByTimeAsync(30_000);

        expect(calls.count).toBe(spent);
      } finally {
        vi.useRealTimers();
      }
    });

    /**
     * #993: a retry that outlived the connection it was for.
     *
     * `teardownConnection` stands the retry timer down, but a `GET /org` still in flight at that
     * moment fails *afterwards* - and its failure armed a fresh timer, which signed in and asked
     * again on the whole backoff schedule for a connection nobody held any more. Found while chasing
     * the fan-out flake, but a separate defect: the stray timers there were org retries too, but
     * from controllers earlier cases never disposed, which this guard does not and should not stop
     * (see `controller.fanout-retry.test.ts`).
     */
    it("arms nothing for a request that fails after its connection was let go", async () => {
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        activateRelayServer(store);
        let refuse: (() => void) | undefined;
        const orgCalls = { count: 0 };
        const fetchImpl = vi.fn(async (url: string) => {
          if (url.endsWith("/auth/challenge")) {
            return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
          }
          if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
          if (url.endsWith("/workspaces")) return { ok: true, status: 200, json: async () => workspace };
          if (url.endsWith("/org")) {
            orgCalls.count += 1;
            // The first one hangs until the test refuses it; anything after that is a retry, and
            // refuses at once so a leaked schedule would show as several calls rather than one.
            if (orgCalls.count > 1) throw new Error("relay unreachable");
            return new Promise((_resolve, reject) => {
              refuse = () => reject(new Error("relay unreachable"));
            });
          }
          throw new Error(`unexpected fetch ${url}`);
        }) as unknown as typeof fetch;
        const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });

        const pending = controller.createWorkspace("Core");
        await vi.advanceTimersByTimeAsync(0);
        expect(orgCalls.count).toBe(1);
        await controller.disconnect();
        refuse!();
        await pending;

        // Far past the whole 1s + 2s + 4s backoff: nothing comes back for the connection let go.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(orgCalls.count).toBe(1);

        controller.dispose?.();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  /*
   * The first-join screen, and the three things that were wrong with it on a slow network.
   *
   * `GET /org` is plain authenticated HTTP and shares nothing with the transport but a host name, so
   * gating it on the dial made an empty rail the symptom of a slow socket. And nothing redialled a
   * dial that had never worked, so "slow" and "never" were the same outcome.
   */
  describe("a relay whose socket will not come up", () => {
    const workspace = { workspaceId: "ws-1", name: "Core", role: "owner", createdAt: "2026-08-08T00:00:00.000Z" };

    function relayFetch(workspaces: { workspaceId: string; name: string; role: string; createdAt: string }[]) {
      return fakeRelayFetch({
        "/org": () => ({ body: { workspaces: workspaces.map((w) => ({ ...w, projects: [] })) } }),
        "/machines/access": () => ({ body: [] }),
        "/invites/workspace/consume": () => ({ body: workspace }),
      });
    }

    it("still lists the workspaces the relay says you have", async () => {
      const store = createSessionStore();
      const server = activateRelayServer(store);
      const engine = fakeEngine(() => { throw new Error("relay unreachable"); });
      const controller = createController(store, engine, {
        fetchImpl: relayFetch([workspace]),
        reconnect: { enabled: false },
      });

      await controller.connectRelayFanout();

      expect(store.getState().connection).toBe("error");
      // The fetch was started before the dial and is not awaited by it, so it lands a turn later.
      await vi.waitFor(() =>
        expect(store.getState().contexts.get(server.serverId)?.org?.workspaces.map((w) => w.workspaceId))
          .toEqual(["ws-1"]));
      controller.dispose?.();
    });

    it("comes back to a dial that never succeeded", async () => {
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        activateRelayServer(store);
        let reachable = false;
        const engine = fakeEngine(() => { if (!reachable) throw new Error("relay unreachable"); });
        const controller = createController(store, engine, {
          fetchImpl: relayFetch([workspace]),
          reconnect: { baseMs: 10, maxMs: 10 },
        });

        await controller.connectRelayFanout();
        // `lastConnect` used to be set only by a dial that *worked*, so there was nothing to redial
        // and the app sat in `error` for the life of the window.
        expect(store.getState().connection).toBe("reconnecting");

        reachable = true;
        await vi.advanceTimersByTimeAsync(10);

        expect(store.getState().connection).toBe("connected");
        expect(engine.connectWithCalls).toHaveLength(2);
        controller.dispose?.();
      } finally {
        vi.useRealTimers();
      }
    });

    it("spends one redial window per attempt, not two", async () => {
      vi.useFakeTimers();
      try {
        const store = createSessionStore();
        activateRelayServer(store);
        const engine = fakeEngine(() => { throw new Error("relay unreachable"); });
        const controller = createController(store, engine, {
          fetchImpl: relayFetch([workspace]),
          reconnect: { baseMs: 10, maxMs: 10_000 },
        });

        await controller.connectRelayFanout();
        // 10, then 20, then 40: a failed redial that armed a second window of its own would double
        // the growth and the third dial would not have happened yet.
        await vi.advanceTimersByTimeAsync(10);
        await vi.advanceTimersByTimeAsync(20);
        await vi.advanceTimersByTimeAsync(40);

        expect(engine.connectWithCalls).toHaveLength(4);
        controller.dispose?.();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  /*
   * `GET /machines` answers the machines of the workspaces you are a *member* of, and a `registry`
   * event is only ever sent to somebody already entitled to hear it. So joining a workspace changes
   * the answer with nothing on the wire to say so, and the roster stayed as it was at boot - your own
   * machine missing, everybody else's a bare cuid - until the app was restarted.
   */
  describe("a membership change and the machine roster", () => {
    const workspace = { workspaceId: "ws-1", name: "Core", role: "member", createdAt: "2026-08-08T00:00:00.000Z" };

    /** `/org` answers with no workspaces until `joined` is set. */
    function orgThatGainsAWorkspace() {
      const state = { joined: false };
      const fetchImpl = fakeRelayFetch({
        "/org": () => ({ body: { workspaces: state.joined ? [{ ...workspace, projects: [] }] : [] } }),
        "/machines/access": () => ({ body: [] }),
        "/invites/workspace/consume": () => {
          state.joined = true;
          return { body: workspace };
        },
      });
      return { fetchImpl, state };
    }

    it("asks for the roster again when a workspace is joined", async () => {
      const store = createSessionStore();
      activateRelayServer(store);
      const { fetchImpl } = orgThatGainsAWorkspace();
      const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });
      const asked = vi.fn();
      const off = onMachineRosterStale(asked);
      try {
        // The first tree is the one the connect fetches. Nothing to correct: the roster fetch is in
        // flight beside it.
        await controller.connectRelayFanout();
        await vi.waitFor(() => expect(store.getState().org).toBeDefined());
        expect(asked).not.toHaveBeenCalled();

        await controller.joinWorkspace("invite-code");

        expect(asked).toHaveBeenCalledTimes(1);
      } finally {
        off();
        controller.dispose?.();
      }
    });

    /*
     * Two `GET /org` in flight at once is routine - a connect, an inbound `org` event, and every
     * mutation that awaits a refresh - and nothing makes the network answer them in order. The older
     * reply landing second wrote its tree over the newer one, so a workspace you had just joined
     * vanished again until something asked a third time; and because the late reply compares against
     * the `before` it read when it *started*, it also stayed silent about the roster it had just made
     * stale. Raised by an independent review.
     */
    it("keeps the newest workspace list when an older answer lands after it", async () => {
      const store = createSessionStore();
      const server = activateRelayServer(store);
      const second = { ...workspace, workspaceId: "ws-2", name: "Second" };
      /** The workspaces each `GET /org` answers with, by call number. */
      const answers: Record<number, unknown[]> = {
        1: [{ ...workspace, projects: [] }],
        2: [{ ...workspace, projects: [] }],
        3: [{ ...workspace, projects: [] }, { ...second, projects: [] }],
      };
      const gates: (() => void)[] = [];
      let orgCalls = 0;
      const fetchImpl = vi.fn(async (url: string) => {
        if (url.endsWith("/auth/challenge")) {
          return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
        }
        if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
        if (url.endsWith("/machines/access")) return { ok: true, status: 200, json: async () => [] };
        if (url.endsWith("/workspaces")) return { ok: true, status: 200, json: async () => workspace };
        if (url.endsWith("/org")) {
          orgCalls += 1;
          const which = orgCalls;
          // Held, so the test decides which answer lands first.
          return {
            ok: true,
            status: 200,
            json: () => new Promise<unknown>((resolve) => {
              gates.push(() => resolve({ workspaces: answers[which] }));
            }),
          };
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as unknown as typeof fetch;
      const controller = createController(store, fakeEngine(), {
        fetchImpl,
        reconnect: { enabled: false },
        orgRetry: { enabled: false },
      });
      const workspaceIds = () =>
        store.getState().contexts.get(server.serverId)?.org?.workspaces.map((w) => w.workspaceId);
      const asked = vi.fn();
      const off = onMachineRosterStale(asked);
      try {
        // A tree to begin with, so both refreshes below have a `before` to compare against - the
        // first tree for a server deliberately signals nothing.
        const seed = controller.createWorkspace("Core");
        await vi.waitFor(() => expect(gates).toHaveLength(1));
        gates.pop()!();
        await seed;
        expect(workspaceIds()).toEqual(["ws-1"]);
        expect(asked).not.toHaveBeenCalled();

        // Now two at once. The *newer* request is the one that sees the new membership, and its
        // answer arrives first.
        const older = controller.createWorkspace("Core");
        const newer = controller.createWorkspace("Second");
        await vi.waitFor(() => expect(gates).toHaveLength(2));
        gates[1]!();
        gates[0]!();
        await Promise.all([older, newer]);

        expect(workspaceIds()).toEqual(["ws-1", "ws-2"]);
        // Told once, by the answer that actually changed the membership - and *not* a second time by
        // the late one, which compares against a `before` that no longer describes anything.
        expect(asked).toHaveBeenCalledTimes(1);
      } finally {
        off();
        controller.dispose?.();
      }
    });

    it("does not ask again when only the projects moved", async () => {
      const store = createSessionStore();
      activateRelayServer(store);
      const fetchImpl = fakeRelayFetch({
        "/org": () => ({ body: { workspaces: [{ ...workspace, projects: [] }] } }),
        "/machines/access": () => ({ body: [] }),
        "/workspaces/ws-1/projects": () => ({ body: { projectId: "p-1", name: "cadre", workspaceId: "ws-1" } }),
      });
      const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });
      const asked = vi.fn();
      const off = onMachineRosterStale(asked);
      try {
        await controller.connectRelayFanout();
        await vi.waitFor(() => expect(store.getState().org).toBeDefined());

        // A project is not a membership, and a `GET /machines` per org event would be a cost with
        // nothing to show for it.
        await controller.createOrgProject("ws-1", "cadre");

        expect(asked).not.toHaveBeenCalled();
      } finally {
        off();
        controller.dispose?.();
      }
    });
  });
});

/**
 * What one inbound frame costs the store.
 *
 * `engine.onEvent` writes twice per event - `applyEvent`, then `setTransportMode` with whatever
 * `engine.transportInfo()` answered - and all three transports answer with a fresh object literal.
 * So a streamed token published two zustand notifications, the second of them carrying a
 * `transportMode` identity nothing had changed, which re-rendered every selector reading it
 * (the transport chip among them) on every token.
 */
describe("store notifications per inbound event", () => {
  it("lands a buffered burst when the controller is disposed before the microtask runs", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    engine.transportInfo = () => ({ mode: "direct" });
    const controller = createController(store, engine, { reconnect: { enabled: false } });

    for (let seq = 0; seq < 5; seq += 1) {
      engine.fire({
        type: "session.event",
        sessionId: "s-1",
        seq,
        ts: "2026-06-08T10:00:00Z",
        event: { kind: "assistant_text", data: { text: `token ${seq}` } },
      });
    }
    // Synchronously, before the flush microtask has had a chance to run.
    controller.dispose?.();

    /*
     * Dropped rather than flushed, these would be lost for good: `resumeSeq` asks the next attach
     * for events above the highest seq *held*, so a burst abandoned in the buffer leaves a gap
     * nothing ever asks for again. The frames arrived on a live connection; the teardown is not a
     * reason to disbelieve them.
     */
    expect(store.getState().transcripts.get("s-1")).toHaveLength(5);
  });

  /**
   * Was "publishes once per session.event, not once per write", which pinned the *previous* win:
   * one notification per frame rather than one per Map the write touched. The bound is now a frame
   * tighter - one notification per **burst** - because a `session.attach` replay is up to 1000
   * frames and each publish costs a whole-array transcript conversion. Measured 2026-08-28: 3,824ms
   * to apply 4,000 events one at a time, against 5.1ms to convert 11,335 of them once.
   */
  it("folds a burst of session.events into one publish", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    // A fresh object every call, exactly as `client.ts`, `relay-client.ts` and `multi-machine.ts` do.
    engine.transportInfo = () => ({ mode: "direct" });
    const controller = createController(store, engine, { reconnect: { enabled: false } });

    engine.fire({
      type: "session.event",
      sessionId: "s-1",
      seq: 0,
      ts: "2026-06-08T10:00:00Z",
      event: { kind: "assistant_text", data: { text: "warm up" } },
    });

    let notifications = 0;
    const unsubscribe = store.subscribe(() => { notifications += 1; });
    for (let seq = 1; seq <= 10; seq += 1) {
      engine.fire({
        type: "session.event",
        sessionId: "s-1",
        seq,
        ts: "2026-06-08T10:00:00Z",
        event: { kind: "assistant_text", data: { text: `token ${seq}` } },
      });
    }
    // The frames are buffered and applied when the flush window closes, so the count is only settled
    // once it has. A window rather than a microtask because a socket gives each frame its own task
    // and a microtask has nothing to fold them with — see `SESSION_EVENT_FLUSH_MS`, and the case
    // below, which is the one that shows it.
    await new Promise((resolve) => { setTimeout(resolve, 60); });
    unsubscribe();
    controller.dispose?.();

    expect(notifications).toBe(1);
    expect(store.getState().transcripts.get("s-1")).toHaveLength(11);
  });

  /**
   * The same burst, **arriving the way a socket really delivers one** — and the case the test above
   * cannot see.
   *
   * That one fires ten frames in a synchronous loop, so they share a task and a microtask folds
   * them. A WebSocket does not work like that: every frame is dispatched in its own task, and a
   * microtask scheduled inside one runs before the next arrives. So the fold above never fired in
   * production and a `session.attach` replay published once per frame.
   *
   * Measured against this machine's daemon on 2026-08-30: attaching to a live conversation
   * delivered **297 events in 3ms, as 297 separate messages**. Each one converted the whole
   * transcript and re-rendered it, which is the "bubbles appear one by one, flashing, for several
   * seconds" the reader reported — the seconds were never the daemon or the network, they were 297
   * renders of a growing list.
   */
  it("folds a burst that arrives as separate tasks, which is how a socket delivers one", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    engine.transportInfo = () => ({ mode: "direct" });
    const controller = createController(store, engine, { reconnect: { enabled: false } });

    engine.fire({
      type: "session.event",
      sessionId: "s-1",
      seq: 0,
      ts: "2026-06-08T10:00:00Z",
      event: { kind: "assistant_text", data: { text: "warm up" } },
    });
    await new Promise((resolve) => { setTimeout(resolve, 30); });

    let notifications = 0;
    const unsubscribe = store.subscribe(() => { notifications += 1; });
    const FRAMES = 24;
    for (let seq = 1; seq <= FRAMES; seq += 1) {
      engine.fire({
        type: "session.event",
        sessionId: "s-1",
        seq,
        ts: "2026-06-08T10:00:00Z",
        event: { kind: "assistant_text", data: { text: `token ${seq}` } },
      });
      /*
        A **microtask checkpoint between frames**, which is the whole case and is what makes this
        deterministic rather than a race against the clock. A socket dispatches each frame in its own
        task, and the microtask queue drains between tasks — so this reproduces the one property that
        matters without depending on how long a `setTimeout(0)` really takes.

        Against a microtask-scheduled flush this drain *is* the flush, so the assertion below reads
        24. Against a windowed one it does nothing at all, which is the point.
      */
      await Promise.resolve();
    }
    expect(notifications, "a burst published before its window closed").toBe(0);

    await new Promise((resolve) => { setTimeout(resolve, 60); });
    unsubscribe();
    controller.dispose?.();

    expect(notifications, "the burst did not fold into a single publish").toBe(1);
    // And every frame lands: coalescing must not drop any.
    expect(store.getState().transcripts.get("s-1")).toHaveLength(FRAMES + 1);
  });

  /**
   * A relay context with no server behind it is the state `removeServer` leaves: the server
   * is gone, its context and the workspace pins that address it are not. Clicking such a workspace
   * used to throw out of `switchContext` **after** it had disconnected the engine and switched the
   * scope - past five `void`ed call sites - so the window sat on the new scope showing
   * "disconnected", with no error and no attempt anyone could see.
   */
  describe("a relay context whose server is gone", () => {
    function signedOutRelayContext() {
      const store = createSessionStore();
      const server = activateRelayServer(store);
      const engine = fakeEngine();
      const controller = createController(store, engine, { reconnect: { enabled: false } });
      store.getState().removeServer(server.serverId);
      return { store, engine, controller, server };
    }

    it("reports switching to it as a connection error rather than rejecting", async () => {
      const { store, controller, server } = signedOutRelayContext();

      await expect(controller.switchContext({ contextId: server.serverId })).resolves.toBeUndefined();

      expect(store.getState().active.contextId).toBe(server.serverId);
      expect(store.getState().connection).toBe("error");
      expect(store.getState().connectionError).toBe("no active relay context");
    });

    it("reports connecting to one of its machines the same way", async () => {
      const { store, controller, server } = signedOutRelayContext();
      store.getState().setActiveScope({ contextId: server.serverId });

      await expect(controller.connectRelay("m-1")).resolves.toBeUndefined();

      expect(store.getState().connection).toBe("error");
      expect(store.getState().connectionError).toBe("no active relay context");
    });
  });
});

/**
 * A spawn that produces no session at all.
 *
 * `cadred` refuses one with `emitError(this.newId(), …)`: a session event stamped with an id it mints
 * for the refusal and never registers. So there is no roster row, no panel, no sidebar entry - the
 * error lands in `transcripts` under an id nothing reads, and the whole failure is silent. These are
 * the correlation rules that turn that into something on screen.
 */
describe("a spawn the daemon refuses before a session exists", () => {
  const refusal = (sessionId: string, message: string): DaemonEventMsg => ({
    type: "session.event",
    sessionId,
    seq: -1,
    ts: "2026-06-15T09:30:00.000Z",
    event: { kind: "error", data: { message } },
  });
  const created = (
    sessionId: string,
    cls: "alive" | "occupied" = "alive",
  ): DaemonEventMsg => ({
    type: "session.lifecycle",
    sessionId,
    change: "created",
    summary: {
      sessionId, machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "running",
      startedAt: "2026-06-15T09:30:00.000Z", lastSeq: -1, state: cls,
    },
  });

  function spawned() {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {});
    return { store, engine, controller };
  }

  it("reports the daemon's reason for an error on a session that was never created", () => {
    const { store, engine } = spawned();
    engine.fire(refusal("app-7", "no adapter for vendor codex (id codex-app-server)"));

    expect(store.getState().spawnFailure).toEqual({
      sessionId: "app-7",
      reason: "no adapter for vendor codex (id codex-app-server)",
    });
  });

  it("says the daemon gave no reason rather than showing an empty message", () => {
    const { store, engine } = spawned();
    engine.fire(refusal("app-7", "   "));
    expect(store.getState().spawnFailure?.reason).toBe("the daemon gave no reason");
  });

  /**
   * The gate that keeps this from firing on everything. An error on a session the store *knows* is
   * the transcript's business - a refused send, a refused rebind, an observer's rejection - and
   * raising a "no session was started" banner for one of those would be a confident lie about a
   * session that is running perfectly well.
   */
  it("ignores an error on a session that does exist", () => {
    const { store, engine } = spawned();
    engine.fire(created("app-7"));
    engine.fire(refusal("app-7", "observer role is read-only"));
    expect(store.getState().spawnFailure).toBeUndefined();
  });

  /**
   * The same rule while a spawn *is* still in flight, which is the only case the `sessions.has` gate
   * is load bearing for. A refusal on an open session - somebody typing into a session they do not
   * hold, an observer's rejection - arriving in the seconds between pressing Spawn and the agent
   * starting must not be reported as the spawn having failed. Without the gate this reads "no session
   * was started" for a spawn that is on its way and a session that is running.
   */
  it("does not mistake another session's refusal for the in-flight spawn's", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    engine.fire(created("already-open"));
    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {});

    engine.fire(refusal("already-open", "Alice holds the turn"));

    expect(store.getState().spawnFailure).toBeUndefined();
  });

  /**
   * One refusal answers one spawn. Without clearing the wait, any later orphan error - and the daemon
   * emits one for a `session.rename` of an unknown id, among others - would raise a banner claiming a
   * spawn failed when the spawn had already succeeded minutes earlier.
   */
  it("does not blame a second orphan error on a spawn that already landed", () => {
    const { store, engine } = spawned();
    engine.fire(created("app-7"));
    engine.fire(refusal("app-99", "no such session"));
    expect(store.getState().spawnFailure).toBeUndefined();
  });

  it("does not blame an orphan error on a spawn it already reported", () => {
    const { store, engine } = spawned();
    engine.fire(refusal("app-7", "spawn requires cwd or target"));
    engine.fire(refusal("app-8", "no such session"));
    expect(store.getState().spawnFailure?.sessionId).toBe("app-7");
  });

  it("raises nothing when no spawn of ours is in flight", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    createController(store, engine);
    engine.fire(refusal("app-7", "no such session"));
    expect(store.getState().spawnFailure).toBeUndefined();
  });

  /**
   * Two spawns, one of which lands: the other one's refusal still has to be reported.
   *
   * This is why the wait is a **count** and not a flag. With a boolean the successful `created`
   * disarmed it and the second spawn's refusal was dropped - back to the silence the whole item
   * exists to end. Codex found it.
   */
  it("still reports the second spawn's refusal after the first one succeeds", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {});
    controller.spawnTo({ kind: "project", projectId: "p-2" }, "claude", {});

    engine.fire(created("app-7"));
    engine.fire(refusal("app-8", "spawn requires cwd or target"));

    expect(store.getState().spawnFailure?.reason).toBe("spawn requires cwd or target");
  });

  /**
   * Discovery is not an answer. A `human-started` session appearing is somebody's terminal being
   * found on disk, on its own schedule; letting it retire our pending spawn swallows the refusal that
   * arrives next and puts the silence back.
   */
  it("does not let a discovered mirror answer a pending spawn", () => {
    const { store, engine } = spawned();
    engine.fire(created("mirror-1", "occupied"));
    engine.fire(refusal("app-7", "no adapter for vendor codex (id codex-app-server)"));

    expect(store.getState().spawnFailure?.reason).toBe("no adapter for vendor codex (id codex-app-server)");
  });

  /**
   * A spawn whose answer went with the socket is not outstanding any more - otherwise the first
   * orphan error after a reconnect, or after a switch to a different relay context, is reported as
   * that spawn's refusal long after the fact.
   */
  it("stops waiting for a spawn when the connection goes away", async () => {
    const { store, engine, controller } = spawned();
    await controller.disconnect();

    engine.fire(refusal("app-7", "no such session"));

    expect(store.getState().spawnFailure).toBeUndefined();
  });

  /**
   * ...but the notice itself survives a disconnect. It records something that happened, and the
   * daemon's explanation is the only text that says which refusal it was; losing it because the
   * socket blipped mid-read would be the same silence in slower motion.
   */
  it("keeps a failure already reported across a disconnect", async () => {
    const { store, engine, controller } = spawned();
    engine.fire(refusal("app-7", "spawn requires cwd or target"));
    await controller.disconnect();

    expect(store.getState().spawnFailure?.reason).toBe("spawn requires cwd or target");
  });

  /** A new attempt supersedes the old answer: a banner about the previous try is stale the moment
   * another spawn is in flight. */
  it("clears a previous failure when another spawn starts", () => {
    const { store, engine, controller } = spawned();
    engine.fire(refusal("app-7", "spawn requires cwd or target"));
    expect(store.getState().spawnFailure).toBeDefined();

    controller.spawn("local", "claude", "/x");
    expect(store.getState().spawnFailure).toBeUndefined();
  });

  /**
   * The refused spawn asked for focus (`selectOnNextCreate`), and that request has to die with it.
   * Left armed, the next session created by *anything* - a mirror discovered on disk, somebody
   * else's spawn arriving over the relay - would steal the window.
   */
  it("does not hand the refused spawn's focus to the next session that appears", () => {
    const { store, engine } = spawned();
    engine.fire(refusal("app-7", "spawn requires cwd or target"));
    engine.fire(created("someone-elses-session"));
    expect(store.getState().activeSessionId).toBeUndefined();
  });
});

/**
 * The failures `cadred` reports on the pseudo-session `"vcs"`.
 *
 * `ProjectManager.replyError` stamps every project and worktree refusal - a worktree git refused to
 * remove because the tree is dirty, a merge conflict, a `project.add` on a path that is not a
 * repository - as a session event on the literal id `"vcs"`, which nothing has ever registered. Two
 * consequences, and both were measured:
 *
 * 1. Nothing renders a `"vcs"` transcript, so the failure was **silent**: the worktree stayed on
 *    screen and the reader could not tell a refusal from a slow command.
 * 2. It is an orphan id, so with a spawn in flight the same error was rendered as *that spawn's*
 *    reason - "No session was started: git worktree remove: fatal: ..." - over a spawn that was still
 *    running and would probably succeed.
 */
describe("a VCS failure the daemon reports on no session at all", () => {
  const vcsError = (message: string): DaemonEventMsg => ({
    type: "session.event",
    sessionId: "vcs",
    seq: 0,
    ts: "2026-06-15T09:30:00.000Z",
    event: { kind: "error", data: { message } },
  });

  function harness() {
    const store = createSessionStore();
    const engine = fakeEngine();
    const problems: { what: string; detail: string }[] = [];
    const controller = createController(store, engine, {
      onProblem: (what, detail) => problems.push({ what, detail }),
    });
    return { store, engine, controller, problems };
  }

  it("says the daemon's reason out loud", () => {
    const { engine, problems } = harness();

    engine.fire(vcsError("git worktree remove: fatal: 'cadre-x' contains modified or untracked files"));

    expect(problems).toEqual([{
      what: "A version-control action failed",
      detail: "git worktree remove: fatal: 'cadre-x' contains modified or untracked files",
    }]);
  });

  it("reports a list denial as a read failure and keeps a pending add intact", async () => {
    const { engine, controller, problems } = harness();
    const pending = controller.addDaemonProject("local", "/work");
    const reason = "Your account does not have access to list projects on this machine.";

    engine.fire({
      type: "session.event",
      sessionId: "vcs",
      seq: -1,
      ts: "2026-06-15T09:30:00.000Z",
      event: { kind: "error", data: { message: reason, operation: "project.list" } },
    });
    expect(problems).toEqual([{ what: "Could not list projects", detail: reason }]);

    const sent = engine.sent.find((command) => command.type === "project.add");
    engine.fire({ ...vcsError("The folder was removed"), ...(sent && "requestId" in sent ? { requestId: sent.requestId } : {}) });
    await expect(pending).rejects.toThrow("The folder was removed");
  });

  it("reports a VCS error with no details instead of throwing", () => {
    const { engine, problems } = harness();
    engine.fire({
      type: "session.event",
      sessionId: "vcs",
      seq: -1,
      ts: "2026-06-15T09:30:00.000Z",
      event: { kind: "error" },
    });
    expect(problems).toEqual([{ what: "A version-control action failed", detail: "the daemon gave no reason" }]);
  });

  /**
   * #1382: the home directory refused as a project read as "a version-control action failed" --
   * neither the action nor the reason. A refusal correlated to an add says what was refused.
   */
  it("names a refused folder add as one, not as a version-control failure", async () => {
    const { engine, controller, problems } = harness();
    const added = controller.addDaemonProject("local", "/Users/me");
    const sent = engine.sent.find((command) => command.type === "project.add");
    const reason = "/Users/me is your home directory, which is too broad to be a project";
    engine.fire({ ...vcsError(reason), ...(sent && "requestId" in sent && sent.requestId ? { requestId: sent.requestId } : {}) });
    await expect(added).rejects.toThrow(reason);
    expect(problems).toEqual([{ what: "A folder could not be added as a project", detail: reason }]);
  });

  it("says so rather than nothing when the daemon gave no message", () => {
    const { engine, problems } = harness();
    engine.fire(vcsError("  "));
    expect(problems[0]?.detail).toBe("the daemon gave no reason");
  });

  /** The mis-attribution: the spawn is unrelated, still running, and must not be blamed. */
  it("is never reported as an in-flight spawn's failure", () => {
    const { store, engine, controller, problems } = harness();
    controller.spawn("local", "claude", "/work/cadre");

    engine.fire(vcsError("git worktree remove: fatal: 'cadre-x' contains modified or untracked files"));

    expect(store.getState().spawnFailure).toBeUndefined();
    expect(problems).toHaveLength(1);
  });

  /**
   * ...and the spawn's own refusal still lands afterwards. The gate must exclude `"vcs"` without
   * *consuming* the wait, or a VCS failure would swallow the answer the spawn was owed and put the
   * original silence back.
   */
  it("leaves the spawn still waiting for its own answer", () => {
    const { store, engine, controller } = harness();
    controller.spawn("local", "claude", "/work/cadre");
    engine.fire(vcsError("git worktree remove: fatal: contains modified or untracked files"));

    engine.fire({
      type: "session.event",
      sessionId: "app-7",
      seq: -1,
      ts: "2026-06-15T09:30:00.000Z",
      event: { kind: "error", data: { message: "no adapter for vendor codex" } },
    });

    expect(store.getState().spawnFailure?.reason).toBe("no adapter for vendor codex");
  });
});

/**
 * Which spawn a refusal answers — the residual the notice's own comment recorded.
 *
 * The count-based gate knows only that *a* spawn is outstanding, so with two in flight the banner
 * showed whichever reason arrived. `session.spawn` now carries a `requestId` the daemon echoes on
 * the refusal, so the pairing is a lookup instead of a guess.
 */
describe("SpawnFailureNotice is shown against the spawn that caused it", () => {
  const requestIds = (engine: { sent: ClientCommandMsg[] }): string[] =>
    engine.sent
      .filter((c): c is Extract<ClientCommandMsg, { type: "session.spawn" }> => c.type === "session.spawn")
      .map((c) => c.requestId as string);

  const refusalFor = (requestId: string, sessionId: string, message: string): DaemonEventMsg => ({
    type: "session.event", sessionId, seq: -1, ts: "2026-06-15T09:30:00.000Z", requestId,
    event: { kind: "error", data: { message } },
  });

  const createdFor = (requestId: string | undefined, sessionId: string): DaemonEventMsg => ({
    type: "session.lifecycle", sessionId, change: "created",
    ...(requestId === undefined ? {} : { requestId }),
    summary: {
      sessionId, machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "running",
      startedAt: "2026-06-15T09:30:00.000Z", lastSeq: -1, state: "alive" as const,
    },
  });

  it("sends a requestId with every spawn, and mints a fresh one each time", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawn("local", "claude", "/x");
    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {});
    const ids = requestIds(engine);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).not.toBe(ids[0]);
  });

  it("still answers our spawn after a colleague's spawn lands inside its window", () => {
    // The count could not tell whose `created` it was, so somebody else's session appearing over the
    // relay drained our wait — and the refusal we were actually waiting for was then dropped as
    // unattributable. That is the silence this surface exists to end, restored by an unrelated
    // client. Naming the request settles both halves: their `created` is not our answer, and our
    // refusal is ours whatever the count says.
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawnTo({ kind: "project", projectId: "p-ours" }, "claude", {});
    const [ours] = requestIds(engine);

    engine.fire(createdFor("someone-elses-request", "app-theirs"));
    engine.fire(refusalFor(ours as string, "app-ours", "p-ours: cwd does not exist"));

    expect(store.getState().spawnFailure).toEqual({
      sessionId: "app-ours",
      reason: "p-ours: cwd does not exist",
    });
  });

  it("ignores a correlated refusal that answers somebody else's spawn", () => {
    // Every daemon event is broadcast. A colleague's refusal over the relay used to be
    // indistinguishable from ours whenever a spawn of ours was in flight; naming the request settles
    // it, and the banner stays quiet about a failure that is not ours.
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {});

    engine.fire(refusalFor("someone-elses-request", "app-stranger", "their cwd does not exist"));
    expect(store.getState().spawnFailure).toBeUndefined();

    // Ours still lands.
    engine.fire(refusalFor(requestIds(engine)[0] as string, "app-ours", "our cwd does not exist"));
    expect(store.getState().spawnFailure?.reason).toBe("our cwd does not exist");
  });

  it("retires a request when its spawn succeeds, so a later echo of it answers nothing", () => {
    // A *second* spawn is deliberately left outstanding, so the count alone would happily raise this
    // banner: the session id is one the store has never seen and a spawn is still waiting. Only the
    // request id knows that this particular one was already answered by its `created`.
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {});
    controller.spawnTo({ kind: "project", projectId: "p-2" }, "claude", {});
    const [first] = requestIds(engine);

    engine.fire(createdFor(first as string, "app-7"));
    engine.fire(refusalFor(first as string, "app-9", "no such session"));
    expect(store.getState().spawnFailure).toBeUndefined();
  });

  it("does not hand our focus to a session the daemon says is somebody else's", () => {
    // `selectOnNextCreate` opened whatever appeared next. Once the event says outright that it
    // answers another client's request, obeying it means their session takes the editor our spawn
    // asked for — and disarms the flag, so ours arrives unfocused a moment later.
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {});
    const [ours] = requestIds(engine);

    engine.fire(createdFor("someone-elses-request", "app-theirs"));
    expect(store.getState().activeSessionId).toBeUndefined();

    engine.fire(createdFor(ours as string, "app-ours"));
    expect(store.getState().activeSessionId).toBe("app-ours");
  });

  it("does not accumulate requests against a daemon that never echoes one", () => {
    // The two trackers have to stay in step. Deleting from the set only on a match leaves one entry
    // per successful spawn for the life of the connection against an older daemon — and then a
    // colliding id much later reads as an outstanding request. Observable through the behaviour it
    // causes: after two answered spawns, an echo of the *first* id must answer nothing.
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {});
    controller.spawnTo({ kind: "project", projectId: "p-2" }, "claude", {});
    const [first] = requestIds(engine);

    // An old daemon: `created` twice, neither carrying an id.
    engine.fire(createdFor(undefined, "app-1"));
    engine.fire(createdFor(undefined, "app-2"));
    engine.fire(refusalFor(first as string, "app-9", "no such session"));

    expect(store.getState().spawnFailure).toBeUndefined();
  });

  it("still reports an uncorrelated refusal, for a daemon that echoes nothing", () => {
    // The fallback path, unchanged: the count plus "the store has never seen this session".
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {});
    engine.fire({
      type: "session.event", sessionId: "app-7", seq: -1, ts: "2026-06-15T09:30:00.000Z",
      event: { kind: "error", data: { message: "spawn requires cwd or target" } },
    });
    expect(store.getState().spawnFailure?.reason).toBe("spawn requires cwd or target");
  });
});

/**
 * A draft chat's first message, and how it finds the session it was written for.
 *
 * `SpawnArgs` has no initial-prompt field and the daemon has no pending-input queue, so the text
 * cannot travel with the spawn. It is held against the spawn's `requestId` and sent through the
 * ordinary `session.input` path on the `created` that echoes it (design 2026-08-21 §3.6). These are
 * the seams a component test with a mocked controller cannot reach: `DraftPanel.test.tsx` proves the
 * text is handed to `spawnTo`, and says nothing about whether anything ever delivers it.
 */
describe("a draft chat's first message", () => {
  const requestIdOf = (engine: { sent: ClientCommandMsg[] }, index = 0): string =>
    engine.sent
      .filter((c): c is Extract<ClientCommandMsg, { type: "session.spawn" }> => c.type === "session.spawn")
      .map((c) => c.requestId as string)[index] as string;

  const inputs = (engine: { sent: ClientCommandMsg[] }) =>
    engine.sent.filter((c): c is Extract<ClientCommandMsg, { type: "session.input" }> => c.type === "session.input");

  const createdFor = (requestId: string | undefined, sessionId: string): DaemonEventMsg => ({
    type: "session.lifecycle", sessionId, change: "created",
    ...(requestId === undefined ? {} : { requestId }),
    summary: {
      sessionId, machineId: "m-1", vendor: "claude", cwd: "/x", name: "x", status: "running",
      startedAt: "2026-06-15T09:30:00.000Z", lastSeq: -1, state: "alive" as const,
    },
  });

  it("sends the text into the session the spawn produced, and retires the draft", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    store.getState().setDraft("m-1", { path: "/work", vendor: "claude", model: "default", text: "do the thing" });

    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {}, "m-1", { text: "do the thing" });
    expect(inputs(engine)).toHaveLength(0);

    engine.fire(createdFor(requestIdOf(engine), "app-new"));

    expect(inputs(engine)).toMatchObject([{ sessionId: "app-new", text: "do the thing" }]);
    // Retired, which is what removes the placeholder row - the real session's own row is already in
    // the roster by the time this runs.
    expect(store.getState().drafts["m-1"]).toBeUndefined();
  });

  it("uses the draft's effort on the first turn and keeps it selected", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {}, "m-1", { text: "hello", effort: "high" });
    engine.fire(createdFor(requestIdOf(engine), "app-new"));

    expect(inputs(engine)).toMatchObject([{ sessionId: "app-new", text: "hello", effort: "high" }]);
    expect(store.getState().sessionEfforts["app-new"]).toBe("high");
  });

  it("remembers the submitted project and folder only on the matching created reply", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    const key = "this-workspace/m-1";
    const location = { projectKey: "p-root", path: "/work/subfolder" };
    controller.spawnTo({ kind: "project", projectId: "p-folder" }, "claude", {}, "m-1", { text: "hello" },
      undefined, { key, location });
    engine.fire(createdFor("other-request", "other-chat"));
    expect(store.getState().lastChatLocations).toEqual({});
    engine.fire(createdFor(requestIdOf(engine), "app-new"));
    expect(store.getState().lastChatLocations).toEqual({ [key]: location });
  });

  /**
   * The order matters: the pane has to be open and attached before the input goes out, or the
   * optimistic echo and the daemon's own turn arrive the wrong way round.
   */
  it("opens the session before it sends, not after", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {}, "m-1", { text: "hello" });
    engine.fire(createdFor(requestIdOf(engine), "app-new"));

    const attachAt = engine.sent.findIndex((c) => c.type === "session.attach" && c.sessionId === "app-new");
    const inputAt = engine.sent.findIndex((c) => c.type === "session.input");
    expect(attachAt).toBeGreaterThanOrEqual(0);
    expect(attachAt).toBeLessThan(inputAt);
  });

  /**
   * **A refused spawn does not send the message, and does not clear the draft.**
   *
   * The failure notice is already on screen; the one thing that must survive a spawn that failed is
   * what the person wrote. Nothing here touches `drafts`.
   */
  it("drops the queued message on a refusal, and leaves the draft whole", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    store.getState().setDraft("m-1", { path: "/work", vendor: "claude", model: "default", text: "keep me" });

    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {}, "m-1", { text: "keep me" });
    const requestId = requestIdOf(engine);
    engine.fire({
      type: "session.event", sessionId: "app-dead", seq: -1, ts: "2026-06-15T09:30:00.000Z", requestId,
      event: { kind: "error", data: { message: "cwd does not exist" } },
    });

    expect(store.getState().spawnFailure?.reason).toBe("cwd does not exist");
    expect(store.getState().drafts["m-1"]).toMatchObject({ text: "keep me" });
    // And the queue entry is gone, so a later `created` cannot flush it into an unrelated session.
    engine.fire(createdFor(requestId, "app-other"));
    expect(inputs(engine)).toHaveLength(0);
  });

  /**
   * Strict correlation, with **no** positional fallback -- unlike the refusal tracker beside it.
   *
   * Being wrong there costs a banner pointing at the wrong spawn. Being wrong here would send
   * somebody's prompt into a conversation they did not write it for. So a `created` carrying no
   * `requestId` delivers nothing, and the draft stays on screen with its text intact.
   */
  it("delivers nothing when the daemon echoes no requestId", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    store.getState().setDraft("m-1", { text: "mine" });

    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {}, "m-1", { text: "mine" });
    engine.fire(createdFor(undefined, "app-maybe-theirs"));

    expect(inputs(engine)).toHaveLength(0);
    expect(store.getState().drafts["m-1"]).toMatchObject({ text: "mine" });
  });

  /**
   * A repeat `created` for an id is an *awakening*, not a spawn landing. A draft's message must never
   * be replayed into a conversation that has been running for an hour.
   */
  it("does not deliver on a repeat created for a session it already saw", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {}, "m-1", { text: "first" });
    const requestId = requestIdOf(engine);
    engine.fire(createdFor(requestId, "app-new"));
    expect(inputs(engine)).toHaveLength(1);

    // A second spawn queues its own text; the awakening of the *first* session must not take it.
    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {}, "m-1", { text: "second" });
    engine.fire(createdFor(requestIdOf(engine, 1), "app-new"));

    expect(inputs(engine)).toHaveLength(1);
  });

  /*
    A draft's `/goal` or `/loop` has no session to run against until the spawn lands, so the intent
    rides the spawn the way the first message does — same request id, same `created`, same retirement.
    What differs is what happens on landing: a command, never a `session.input`, because a CADRE
    command handed to the agent as text is the two-engines failure the goal/loop design §11 prevents.
  */
  const goals = (engine: { sent: ClientCommandMsg[] }) =>
    engine.sent.filter((c): c is Extract<ClientCommandMsg, { type: "session.goal.set" }> => c.type === "session.goal.set");

  it("runs a draft's /goal against the session the spawn produced, and sends no text", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    store.getState().setDraft("m-1", { path: "/work", vendor: "claude", model: "default", text: "/goal ship it" });

    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {}, "m-1", undefined, { kind: "goal", objective: "ship it" });
    expect(goals(engine)).toHaveLength(0);
    engine.fire(createdFor(requestIdOf(engine), "app-new"));

    expect(inputs(engine)).toHaveLength(0);
    expect(goals(engine)).toMatchObject([{ sessionId: "app-new", objective: "ship it" }]);
    // Attached before the command went out, as the message is.
    const attachAt = engine.sent.findIndex((c) => c.type === "session.attach" && c.sessionId === "app-new");
    const goalAt = engine.sent.findIndex((c) => c.type === "session.goal.set");
    expect(attachAt).toBeGreaterThanOrEqual(0);
    expect(attachAt).toBeLessThan(goalAt);
    expect(store.getState().drafts["m-1"]).toBeUndefined();
  });

  it("does not replay a draft's command into an awakened conversation", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {}, "m-1", { text: "first" });
    engine.fire(createdFor(requestIdOf(engine), "app-new"));

    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {}, "m-1", undefined, { kind: "loopStatus", status: "paused" });
    engine.fire(createdFor(requestIdOf(engine, 1), "app-new"));

    expect(engine.sent.some((c) => c.type === "session.loop.setStatus")).toBe(false);
  });

  it("drops a draft's command on a refused spawn, and leaves the draft whole", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    store.getState().setDraft("m-1", { path: "/work", vendor: "claude", model: "default", text: "/goal keep me" });

    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {}, "m-1", undefined, { kind: "goal", objective: "keep me" });
    const requestId = requestIdOf(engine);
    engine.fire({
      type: "session.event", sessionId: "app-dead", seq: -1, ts: "2026-06-15T09:30:00.000Z", requestId,
      event: { kind: "error", data: { message: "cwd does not exist" } },
    });
    expect(store.getState().drafts["m-1"]).toMatchObject({ text: "/goal keep me" });

    engine.fire(createdFor(requestId, "app-other"));
    expect(goals(engine)).toHaveLength(0);
  });

  /**
   * A draft tab is not a session. `AppShell` mirrors the active editor back through `openSession`, so
   * focusing one would otherwise `session.attach` an id the daemon has never heard of -- and an orphan
   * error on an unknown session is exactly what the correlation above reads as a refused spawn.
   */
  /**
   * **The first message carries the origin the caller gave it (#1110).**
   *
   * Latent today — nothing under `plugins/` or the workbench calls `spawnTo`, so no turn is
   * misattributed right now — but it is the same shape that failed for `host.sendImage`: a second
   * path into `sendInput` with no way to carry an origin. The fix is the *parameter shape*
   * (`FirstMessage` rather than a bare string), so the test that matters is that a caller who
   * supplies an origin gets it onto the wire, and one who does not gets no key at all — the same
   * absence rule the composer path is held to.
   */
  it("delivers a plugin-started chat's first turn with its attribution", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    const origin = { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", name: "Asset Studio" };

    controller.spawnTo(
      { kind: "project", projectId: "p-1" }, "claude", {}, "m-1",
      { text: "start me a chat", pluginOrigin: origin },
    );
    engine.fire(createdFor(requestIdOf(engine), "app-new"));

    const sent = inputs(engine);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ text: "start me a chat", pluginOrigin: origin });
  });

  it("delivers a person's draft first turn with no origin at all", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    controller.spawnTo(
      { kind: "project", projectId: "p-1" }, "claude", {}, "m-1", { text: "hello" },
    );
    engine.fire(createdFor(requestIdOf(engine), "app-new"));

    const sent = inputs(engine);
    expect(sent).toHaveLength(1);
    // Absence, not `undefined` — a reader checks for the key.
    expect(sent[0]).not.toHaveProperty("pluginOrigin");
  });

  it("openSession refuses a draft pane id, so nothing is attached and nothing is made active", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    controller.openSession("draft:m-1");

    expect(engine.sent).toEqual([]);
    expect(store.getState().activeSessionId).toBeUndefined();
  });
});

/**
 * **A refused plugin turn is reported, not handed back as the person's draft (#1110).**
 *
 * The `draft` slot exists to preserve the reader's own words — assistant-ui has already cleared the
 * composer, so it is the only surviving copy — and it tells them to send it again. That is exactly
 * wrong for a turn a plugin composed: no composer ever held this text, and the draft returns through
 * the human composer, whose `sendInput` passes no origin. Resending would record a **human** turn,
 * which is the misattribution the attribution field exists to prevent, arrived at from the other end.
 *
 * So the refusal names the plugin and drops the text. Both halves are asserted: the text is absent
 * from the failure (so nothing offers it back) and the plugin is named (so the reader is told what
 * happened rather than left with a silent no-op).
 */
describe("a refused plugin turn", () => {
  const refusal = (sessionId: string, requestId: string, message: string): DaemonEventMsg => ({
    type: "session.event",
    sessionId,
    seq: -1,
    ts: "2026-06-15T09:30:00.000Z",
    // `requestId` is the `clientMsgId` the daemon echoes; the error event carries it so the client
    // can tie the refusal to the message it sent.
    event: { kind: "error", data: { message }, },
    requestId,
  });

  function sent(plugin: boolean) {
    const store = createSessionStore();
    store.getState().setUserId("tester");
    const engine = fakeEngine();
    const controller = createController(store, engine);
    const origin = { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", name: "Asset Studio" };
    controller.sendInput("s-1", "draw a knight", undefined, plugin ? origin : undefined);
    const clientMsgId = (engine.sent.find((c) => c.type === "session.input") as { clientMsgId: string }).clientMsgId;
    return { store, engine, controller, clientMsgId };
  }

  /**
   * **#1371.** `unknown session <id>` about the conversation the reader is looking at is true and
   * useless - sending again only earns it again. The notice says what will help instead, and still
   * hands the typed text back.
   */
  it("an unknown-session refusal says to start a new conversation, and keeps the draft", () => {
    const { store, engine, clientMsgId } = sent(false);
    engine.fire(refusal("s-1", clientMsgId, "unknown session s-1"));

    const failure = store.getState().sendFailures.get("s-1");
    expect(failure?.reason).toMatch(/Start a new conversation to carry on/);
    expect(failure?.reason).not.toMatch(/unknown session/);
    expect(failure?.draft).toBe("draw a knight");
  });

  it("quotes any other refusal verbatim", () => {
    const { store, engine, clientMsgId } = sent(false);
    engine.fire(refusal("s-1", clientMsgId, "unknown session s-1 was renamed"));

    expect(store.getState().sendFailures.get("s-1")?.reason).toBe("unknown session s-1 was renamed");
  });

  it("does not come back as a composer draft", () => {
    const { store, engine, clientMsgId } = sent(true);
    engine.fire(refusal("s-1", clientMsgId, "observer role is read-only"));

    const failure = store.getState().sendFailures.get("s-1");
    expect(failure?.reason).toBe("observer role is read-only");
    // Nothing offers the plugin's words as the reader's own to resend.
    expect(failure?.draft).toBeUndefined();
    // And it says which plugin, so this is not a silent drop.
    expect(failure?.plugin).toBe("Reported by the plugin Asset Studio");
  });

  /**
   * **A send the transport never carried is handled the same way (#1110 review).**
   *
   * The refusal path answers through the daemon's error event; this one never reaches the daemon at
   * all — `engine.send` returns `false` and the `failure` callback is what the reader sees. It was
   * still supplying an unconditional `draft: text`, so a plugin's message that never left came back
   * as the person's words to resend: the same misattribution, on the path where no daemon answer
   * ever arrives to correct it.
   */
  it("a plugin's send that never left is reported, not offered as a draft", () => {
    const store = createSessionStore();
    store.getState().setUserId("tester");
    const engine = fakeEngine();
    // The transport drops it: `send` returning false is "it never left this app".
    engine.send = () => false;
    const controller = createController(store, engine);
    const origin = { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", name: "Asset Studio" };
    controller.sendInput("s-1", "draw a knight", undefined, origin);

    const failure = store.getState().sendFailures.get("s-1");
    expect(failure?.draft).toBeUndefined();
    expect(failure?.plugin).toBe("Reported by the plugin Asset Studio");
    // And no daemon answer is implied: `reason` stays absent, which is how the notice knows to say
    // "there is no connection" rather than quoting a refusal that never happened.
    expect(failure?.reason).toBeUndefined();
  });

  /**
   * **A plugin's refusal does not destroy a draft the reader is still holding (#1110 review).**
   *
   * The sequence is ordinary: a person's send fails and the notice holds their only surviving copy,
   * then a plugin sends, then *that* send is refused. `undelivered` answers a plugin's turn with a
   * textless notice, and writing it unconditionally would take the person's words with it. `send`
   * has always refused this overwrite; the refusal path acquired the hazard when it learned to
   * produce a textless notice, which is why the rule is one named function now.
   */
  it("does not overwrite a held draft with a plugin's refusal", () => {
    const store = createSessionStore();
    store.getState().setUserId("tester");
    const engine = fakeEngine();
    const controller = createController(store, engine);
    // A draft-bearing failure, as `send` leaves behind when a message never left.
    store.getState().setSendFailure("s-1", {
      sessionId: "s-1", what: "Your message was not sent", draft: "words worth keeping",
    });

    const origin = { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", name: "Asset Studio" };
    controller.sendInput("s-1", "draw a knight", undefined, origin);
    const clientMsgId = (engine.sent.find((c) => c.type === "session.input") as { clientMsgId: string }).clientMsgId;
    engine.fire({
      type: "session.event", sessionId: "s-1", seq: -1, ts: "2026-06-15T09:30:00.000Z",
      requestId: clientMsgId,
      event: { kind: "error", data: { message: "observer role is read-only" } },
    });

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("words worth keeping");
  });

  /** A person's undelivered message still comes back, which is what makes the rule about the origin. */  /** A person's undelivered message still comes back, which is what makes the rule about the origin. */
  it("a person's send that never left still comes back as a draft", () => {
    const store = createSessionStore();
    store.getState().setUserId("tester");
    const engine = fakeEngine();
    engine.send = () => false;
    const controller = createController(store, engine);
    controller.sendInput("s-1", "hello");

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("hello");
  });

  /** **A person's refused turn is unchanged**, which is what makes the rule about the origin. */  /** **A person's refused turn is unchanged**, which is what makes the rule about the origin. */
  it("a person's refused turn still comes back as a draft", () => {
    const { store, engine, clientMsgId } = sent(false);
    engine.fire(refusal("s-1", clientMsgId, "observer role is read-only"));

    const failure = store.getState().sendFailures.get("s-1");
    expect(failure?.draft).toBe("draw a knight");
    expect(failure?.plugin).toBeUndefined();
  });

  /**
   * **The resubmit records the plugin, not the person** — which is the property the refusal rule is
   * protecting. A refused *plugin* turn has nothing to resubmit, so the only way a plugin's words
   * reach the daemon again is a fresh plugin call, and that one carries its own origin.
   */
  it("and a fresh plugin send carries its origin, so a retry is not misrecorded", () => {
    const { engine, clientMsgId } = sent(true);
    engine.fire(refusal("s-1", clientMsgId, "session is not writable"));
    engine.sent.length = 0;

    // What a plugin does instead: calls again, which goes through the same funnel with its own
    // attribution. The point is that nothing in this client can turn the *refused* text into a
    // human turn.
    const origin = { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", name: "Asset Studio" };
    const store2 = createSessionStore();
    store2.getState().setUserId("tester");
    createController(store2, engine).sendInput("s-1", "draw a knight", undefined, origin);
    const retried = engine.sent.filter((c) => c.type === "session.input");
    expect(retried).toHaveLength(1);
    expect(retried[0]).toMatchObject({ pluginOrigin: origin });
  });
});

/**
 * The one command behind the composer's model picker.
 *
 * Its own block because the *shape* is the claim: `session.setModel` and not `session.rebind`. The
 * narrow command exists so a model picker needs no tier machinery - the daemon turns it into a `T0`
 * rebind with `acceptTier: "T0"`, which is what makes a vendor that would need a restart a refusal
 * rather than a silent one. A `session.rebind` appearing here would be that machinery coming back,
 * and with it the chance of a client asking for `T1` by accident.
 */
describe("switching a live session's model", () => {
  it("sends session.setModel, not a rebind", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    controller.setModel("s-1", "claude-opus-5");

    expect(engine.sent).toContainEqual({ type: "session.setModel", sessionId: "s-1", model: "claude-opus-5" });
    expect(engine.sent.filter((command) => command.type === "session.rebind")).toEqual([]);
  });

  /**
   * A switch that never left has to say so, and this is the failure that most needs saying: the
   * picker would sit on the new model while every following prompt ran on the old one. Told success,
   * got the wrong model - the shape `rebind.rs`'s #149 C6 comment records as already having cost us
   * once, arrived at from the other end.
   */
  it("reports a switch that never reached the daemon", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    // No transport, so `send` answers false - the one thing that distinguishes "not sent" from
    // "sent and refused", which the daemon reports for itself in the transcript.
    engine.send = () => false;
    const controller = createController(store, engine);

    controller.setModel("s-1", "claude-opus-5");

    expect(store.getState().sendFailures.get("s-1")?.what).toBe("Your model change was not sent");
  });
});

/*
 * Key-access failures used to raise a workbench notice per machine, because "connected, online and
 * unable to decrypt a single frame" was reachable in silence. It is not any more: the relay resolves
 * `/keys` through the same lattice as `/sessions`, and a machine the user genuinely may not read
 * says so through the badge under its name. What is left of the seam is diagnosis.
 */
describe("a machine whose keys the relay will not release", () => {
  function recorder() {
    const logged: string[] = [];
    return { logged, handlers: keyAccessHandlers((line) => logged.push(line)) };
  }

  it("records which machine and why, on both kinds of failure", () => {
    const r = recorder();

    r.handlers.onKeyAccessFailure({
      machineId: "m-9", status: 401, reason: "the relay refused the key grants (401)", permanent: true,
    });
    r.handlers.onKeyAccessFailure({
      machineId: "m-8", status: 503, reason: "the relay refused the key grants (503)", permanent: false,
    });
    r.handlers.onKeyAccessRestored("m-9");

    // The id, always: over a fan-out this can come from any of several machines, and the roster may
    // not have named it yet -- the transport fetches grants during `connect`, before `/machines`.
    expect(r.logged).toEqual([
      "key access failed for m-9: the relay refused the key grants (401) (permanent)",
      "key access failed for m-8: the relay refused the key grants (503)",
      "key access restored for m-9",
    ]);
  });

  it("drops the line when nobody is listening", () => {
    // Absent `onKeyAccessLog` is the default, and it must be a no-op rather than a throw: a
    // controller in a test, and the app itself, wire nothing here. The point of the case is that
    // there is no *other* path out of these handlers -- the signature takes one log seam and no
    // problem reporter, so a refusal cannot reach the workbench however it is constructed.
    const handlers = keyAccessHandlers(() => {});
    expect(() => {
      handlers.onKeyAccessFailure({ machineId: "m-9", status: 401, reason: "refused", permanent: true });
      handlers.onKeyAccessRestored("m-9");
    }).not.toThrow();
  });

  it("records only the refusals that pressing again cannot fix", () => {
    const recorded: [string, string | undefined][] = [];
    const handlers = keyAccessHandlers(() => {}, (machineId, reason) => recorded.push([machineId, reason]));

    handlers.onKeyAccessFailure({ machineId: "m-9", status: 401, reason: "refused (401)", permanent: true });
    // A later answer from the same relay about the same machine. A 5xx means the refusal is no
    // longer what we know, so the record must not be left standing behind it.
    handlers.onKeyAccessFailure({ machineId: "m-9", status: 503, reason: "refused (503)", permanent: false });
    handlers.onKeyAccessFailure({ machineId: "m-8", status: 403, reason: "refused (403)", permanent: true });
    handlers.onKeyAccessRestored("m-8");

    expect(recorded).toEqual([
      ["m-9", "refused (401)"],
      ["m-9", undefined],
      ["m-8", "refused (403)"],
      ["m-8", undefined],
    ]);
  });
});

/*
 * "I typed and nothing happened."
 *
 * A machine whose owner has not released a key admits this client to its room and then drops every
 * frame in both directions. The transport reports the refusal and now answers `false` for the
 * commands it is discarding, which is what gets a notice on screen at all -- and this is the half
 * that decides what the notice *says*. Without the reason it reads "there is no connection to the
 * daemon. Reconnect and send it again", which cannot work: the connection is fine.
 */
describe("a send dropped because the machine released no key", () => {
  function refusedSetup() {
    const store = createSessionStore();
    const engine = fakeEngine();
    // Nothing leaves: the relay client answers false for every frame it is discarding.
    engine.send = () => false;
    store.getState().setMachines([
      { machineId: "m-9", name: "DESKTOP-GKK8GOB", online: true },
    ] as never);
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "created",
      summary: {
        sessionId: "s-1", machineId: "m-9", vendor: "claude", cwd: "/w", name: "",
        status: "idle", startedAt: "2026-08-25T00:00:00.000Z", lastSeq: -1, state: "alive",
      },
    } as never);
    const controller = createController(store, engine, { reconnect: { enabled: false } });
    return { store, engine, controller };
  }

  it("names the machine and what to do about it, rather than blaming the connection", () => {
    const { store, controller } = refusedSetup();
    store.getState().setMachineKeyRefusal("m-9", "the relay refused the key grants (401)");

    controller.sendInput("s-1", "ship it");

    const failure = store.getState().sendFailures.get("s-1");
    // The roster name, not the id: the reader chose a host, not a cuid.
    expect(failure?.reason).toContain("DESKTOP-GKK8GOB");
    expect(failure?.reason).toContain("Ask its owner");
    // And their words survive - the composer has already cleared, so this is the only copy.
    expect(failure?.draft).toBe("ship it");
  });

  it("leaves an ordinary dead connection saying so", () => {
    const { store, controller } = refusedSetup();

    controller.sendInput("s-1", "ship it");

    // No refusal on record, so no reason: `SendFailureNotice` falls back to "reconnect and send it
    // again", which for a dropped socket is the right advice.
    expect(store.getState().sendFailures.get("s-1")?.reason).toBeUndefined();
  });

  it("says a spawn that never left, which had no voice at all", () => {
    const { store, controller } = refusedSetup();
    store.getState().setMachineKeyRefusal("m-9", "the relay refused the key grants (401)");

    controller.spawn("m-9", "claude", "/w");

    expect(store.getState().spawnFailure?.reason).toContain("DESKTOP-GKK8GOB");
  });

  /**
   * The other way a client goes away: not the whole controller, one machine.
   *
   * A refusal is never shown on its own - it is the *explanation* pinned to the next action that
   * fails - so a stale one is not a wrong badge, it is wrong advice. A machine that has dropped off
   * the registry fails the next send because it is gone, and telling the reader to go and ask its
   * owner for permission sends them after a problem they do not have.
   */
  it("forgets a machine's answer when the machine itself leaves the pool", async () => {
    const store = createSessionStore();
    activateRelayServer(store, {
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    });
    const engine = fakeEngine();
    const controller = createController(store, engine);
    await controller.connectRelayFanout();

    const connected = new Set<string>();
    const transport = engine.connectWithCalls[0]! as SessionTransport & {
      addMachine: (machineId: string) => Promise<void>;
      removeMachine: (machineId: string) => void;
      connectedMachines: () => string[];
      machineReady: (machineId: string) => boolean;
    };
    transport.addMachine = vi.fn(async (machineId: string) => { connected.add(machineId); });
    const removeMachine = vi.fn((machineId: string) => { connected.delete(machineId); });
    transport.removeMachine = removeMachine;
    transport.connectedMachines = () => [...connected];
    transport.machineReady = (machineId) => connected.has(machineId);

    store.getState().setMachines([
      { machineId: "m-9", name: "DESKTOP-GKK8GOB", online: true, lastSeenAt: "2026-08-25T00:00:00.000Z", capabilities: [] },
    ]);
    await vi.waitFor(() => expect(connected.has("m-9")).toBe(true));
    store.getState().setMachineKeyRefusal("m-9", "the relay refused the key grants (401)");

    store.getState().setMachines([
      { machineId: "m-9", name: "DESKTOP-GKK8GOB", online: false, lastSeenAt: "2026-08-25T00:00:00.000Z", capabilities: [] },
    ]);

    await vi.waitFor(() => expect(removeMachine).toHaveBeenCalledWith("m-9"));
    // The controller is still connected - this is one machine leaving, not the relay going down.
    expect(store.getState().connection).toBe("connected");
    expect(store.getState().machineKeyRefusals.has("m-9")).toBe(false);
    await controller.disconnect();
  });

  it("forgets the departing relay's answer on teardown", async () => {
    const { store, controller } = refusedSetup();
    store.getState().setMachineKeyRefusal("m-9", "the relay refused the key grants (401)");

    await controller.disconnect();

    expect(store.getState().machineKeyRefusals.size).toBe(0);
  });
});

/*
 * The badge under every machine name is fetched from `GET /machines/access`, on the org tree's own
 * triggers and immediately after it. Two things about that are easy to break without noticing,
 * because the call is fire-and-forget: it must land in the store at all, and it must fail quietly.
 */
describe("what this caller may do on each machine", () => {
  const workspace = { workspaceId: "ws-1", name: "Core", role: "owner", createdAt: "2026-08-08T00:00:00.000Z" };
  const orgRoutes = {
    "/workspaces": () => ({ body: workspace }),
    "/org": () => ({ body: { workspaces: [{ ...workspace, projects: [] }] } }),
  };

  it("fills the map from the relay once the org tree lands", async () => {
    const store = createSessionStore();
    activateRelayServer(store);
    const fetchImpl = fakeRelayFetch({
      ...orgRoutes,
      "/machines/access": () => ({
        body: [
          { machineId: "m-write", permission: "write" },
          { machineId: "m-read", permission: "read" },
          { machineId: "m-none", permission: "none" },
        ],
      }),
    });
    const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });

    await controller.createWorkspace("Core");

    // `refreshMachineAccess` is `void`-called after `setOrgTree`, so the answer arrives a few
    // microtasks behind the tree rather than with it.
    await vi.waitFor(() =>
      expect([...store.getState().machineAccess]).toEqual([
        ["m-write", "write"],
        ["m-read", "read"],
        ["m-none", "none"],
      ]),
    );

    controller.dispose?.();
  });

  it("keeps the answer it already had when the fetch refuses", async () => {
    // No retry and no notice by design - but "quietly" must not mean "clears the badges". A relay
    // that 500s for one refresh is not evidence that anybody's access changed, and every machine
    // silently losing its icon reads as a permission change that did not happen.
    const store = createSessionStore();
    const server = activateRelayServer(store);
    const access = { count: 0 };
    const fetchImpl = fakeRelayFetch({
      ...orgRoutes,
      "/machines/access": () => {
        access.count += 1;
        return access.count > 1 ? { status: 503, body: { error: "down" } } : { body: [{ machineId: "m-read", permission: "read" }] };
      },
    });
    const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });

    await controller.createWorkspace("Core");
    await vi.waitFor(() => expect(store.getState().machineAccess.get("m-read")).toBe("read"));

    await controller.createWorkspace("Core");
    await vi.waitFor(() => expect(access.count).toBe(2));
    expect(store.getState().machineAccess.get("m-read")).toBe("read");
    // And the org tree is unharmed: the badge fetch has its own catch precisely so a failure here
    // cannot become the reason the sidebar is empty.
    expect(store.getState().contexts.get(server.serverId)?.org?.workspaces).toHaveLength(1);

    controller.dispose?.();
  });

  it("lets a newer answer stand when an older one lands after it", async () => {
    /*
     * Two refreshes of the *same* relay can overlap - a `connect` and an inbound `org` event a
     * moment apart - and the network does not promise to return them in the order they were sent.
     * Without a stamp, the older reply landing second repaints a permission that has since changed,
     * and the badge is then confidently wrong until something else happens to ask again. This holds
     * the first access fetch open, lets the second one answer, and then releases the first.
     */
    const store = createSessionStore();
    activateRelayServer(store);
    let releaseStale: (() => void) | undefined;
    const staleHeld = new Promise<void>((resolve) => { releaseStale = resolve; });
    let staleRequested: (() => void) | undefined;
    const staleInFlight = new Promise<void>((resolve) => { staleRequested = resolve; });
    let accessCalls = 0;

    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/challenge")) {
        return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
      }
      if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
      if (url.endsWith("/workspaces")) return { ok: true, status: 200, json: async () => workspace };
      if (url.endsWith("/org")) return { ok: true, status: 200, json: async () => ({ workspaces: [{ ...workspace, projects: [] }] }) };
      if (url.endsWith("/machines/access")) {
        accessCalls += 1;
        if (accessCalls === 1) {
          staleRequested?.();
          await staleHeld;
          return { ok: true, status: 200, json: async () => [{ machineId: "m-1", permission: "write" }] };
        }
        return { ok: true, status: 200, json: async () => [{ machineId: "m-1", permission: "read" }] };
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as unknown as typeof fetch;

    const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });

    await controller.createWorkspace("Core");
    await staleInFlight;

    // The owner has since demoted this machine to read-only, and the second refresh says so.
    await controller.createWorkspace("Core");
    await vi.waitFor(() => expect(store.getState().machineAccess.get("m-1")).toBe("read"));

    releaseStale?.();
    // The stale reply still has its `res.json()` and its store write ahead of it, so this has to
    // give it room to land: asserting straight after the release would pass without a stamp at all.
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(accessCalls).toBe(2);
    expect(store.getState().machineAccess.get("m-1")).toBe("read");

    controller.dispose?.();
  });

  /*
    The status beside the map, which is what makes "the relay refused you" tellable from "nobody
    asked the relay". Before it both were an empty map, machine settings read that as permission to
    edit, and a viewer with `read` on somebody else's box was handed controls the daemon refused.
  */
  it("records a failure that never had an answer, rather than staying silent", async () => {
    const store = createSessionStore();
    const server = activateRelayServer(store);
    const lines: string[] = [];
    const fetchImpl = fakeRelayFetch({
      ...orgRoutes,
      "/machines/access": () => ({ status: 503, body: { error: "down" } }),
    });
    const controller = createController(store, fakeEngine(), {
      fetchImpl,
      reconnect: { enabled: false },
      onKeyAccessLog: (line) => lines.push(line),
    });

    await controller.createWorkspace("Core");

    await vi.waitFor(() =>
      expect(store.getState().contexts.get(server.serverId)?.machineAccessStatus).toBe("failed"),
    );
    // And it is not silent either. `main.tsx` attaches this seam now; before, nothing did, so a
    // relay whose access route was down left no trace anywhere at all (#439).
    expect(lines.some((line) => line.startsWith("machine access refresh failed:"))).toBe(true);

    controller.dispose?.();
  });

  /*
    A failed `GET /org` used to skip the access fetch entirely -- it was called at the end of the
    org success path -- so the status stayed `unasked`, which is the *optimistic* state. A relay
    that was down in the ordinary way therefore left machine settings editable and indistinguishable
    from a relay that had answered `write`.
  */
  it("still asks what the caller may do when the org tree fetch fails", async () => {
    const store = createSessionStore();
    const server = activateRelayServer(store);
    let asked = 0;
    const fetchImpl = fakeRelayFetch({
      "/workspaces": () => ({ body: workspace }),
      "/org": () => ({ status: 500, body: { error: "down" } }),
      "/machines/access": () => {
        asked += 1;
        return { body: [{ machineId: "m-1", permission: "read" }] };
      },
    });
    const controller = createController(store, fakeEngine(), {
      fetchImpl,
      reconnect: { enabled: false },
      // Silenced: this case counts access fetches, and the org retry is a background timer that
      // would keep re-triggering them.
      orgRetry: { enabled: false },
    });

    await controller.createWorkspace("Core");

    await vi.waitFor(() => expect(asked).toBeGreaterThan(0));
    await vi.waitFor(() => expect(store.getState().machineAccess.get("m-1")).toBe("read"));
    expect(store.getState().contexts.get(server.serverId)?.machineAccessStatus).toBe("loaded");

    controller.dispose?.();
  });

  /*
    The way out of a locked settings page. The fetch has no automatic retry on purpose, so the
    surface that is inconvenienced by the missing answer has to be able to ask again -- otherwise
    "read-only until we know" is read-only forever.
  */
  it("asks again on demand, and a local context has nothing to ask", async () => {
    const store = createSessionStore();
    const server = activateRelayServer(store);
    let asked = 0;
    const fetchImpl = fakeRelayFetch({
      ...orgRoutes,
      "/machines/access": () => {
        asked += 1;
        return asked === 1
          ? { status: 503, body: { error: "down" } }
          : { body: [{ machineId: "m-1", permission: "write" }] };
      },
    });
    const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });

    await controller.createWorkspace("Core");
    await vi.waitFor(() =>
      expect(store.getState().contexts.get(server.serverId)?.machineAccessStatus).toBe("failed"),
    );

    await controller.refreshMachineAccess();
    expect(store.getState().machineAccess.get("m-1")).toBe("write");
    expect(store.getState().contexts.get(server.serverId)?.machineAccessStatus).toBe("loaded");

    // And on the local context it is a no-op rather than a dial at `daemonUrl`: there is no relay
    // to ask, which is exactly why a local machine is never locked for want of an answer.
    const before = asked;
    store.getState().setActiveScope({ contextId: "local" });
    await controller.refreshMachineAccess();
    expect(asked).toBe(before);

    controller.dispose?.();
  });

  /*
    A torn-down controller must not write into a store its replacement is already using. The reply
    path has always checked `disposed`; the status write in front of it is newer and had to learn
    the same rule, because `refreshOrgTree`'s `finally` and a settings page's retry can both reach
    it after teardown. (Raised by an independent review.)
  */
  it("writes nothing once it has been disposed", async () => {
    const store = createSessionStore();
    const server = activateRelayServer(store);
    let asked = 0;
    const fetchImpl = fakeRelayFetch({
      ...orgRoutes,
      "/machines/access": () => {
        asked += 1;
        return { body: [{ machineId: "m-1", permission: "write" }] };
      },
    });
    const controller = createController(store, fakeEngine(), { fetchImpl, reconnect: { enabled: false } });

    controller.dispose?.();
    await controller.refreshMachineAccess();

    expect(asked).toBe(0);
    expect(store.getState().contexts.get(server.serverId)?.machineAccessStatus).toBe("unasked");
  });
});

/**
 * **Which machines we are still waiting on for a session list**, which is what a row needs before it
 * can choose between a count and a spinner.
 *
 * The *answer* cannot be attributed from the frame itself: `session.list.result` with `sessions: []`
 * names no machine anywhere in its payload, so a machine that answered with nothing and one that has
 * not answered send identical bytes. `MultiMachineTransport.onMachineEvent` is what attributes it
 * over a fan-out, and its own tests cover that channel.
 *
 * These cover the two transports with no channel of their own - where the *connection* is the
 * attribution - and the lifecycle rule that stops a question outliving the connection that asked it.
 */
describe("machines with a session list outstanding", () => {
  it("asks the local daemon, and settles on an empty answer", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine, { reconnect: { enabled: false } });

    await controller.connect();
    // Asked as part of the handshake, so the row spins rather than claiming a zero.
    expect(store.getState().awaitingSessionList.has("local")).toBe(true);

    // The empty answer is the whole point: nothing in this frame names a machine.
    engine.fire({ type: "session.list.result", sessions: [] });

    expect(store.getState().awaitingSessionList.has("local")).toBe(false);
    controller.dispose?.();
  });

  /*
    And the answer settles the id the row actually carries. `daemon.info.result` renames the local row
    from the `"local"` seed to the cuid it stamps its work with; an answer that settled only the seed
    would leave the renamed row spinning for the life of the window.
  */
  it("settles the id the local row has adopted", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine, { reconnect: { enabled: false } });
    await controller.connect();

    engine.fire({
      type: "daemon.info.result",
      machineId: "cm-adopted",
      capabilities: ["claude"],
      bindings: [],
    } as unknown as DaemonInfoResultMsg);
    // The question moved with the row's new name, so it is *still* outstanding - the answer has not
    // arrived, and adoption is not an answer.
    expect(store.getState().awaitingSessionList).toEqual(new Set(["cm-adopted"]));

    engine.fire({ type: "session.list.result", sessions: [] });

    expect(selectLocalMachineId(store.getState())).toBe("cm-adopted");
    /*
      Empty, not merely "the adopted id is gone". Settling only the new name would leave the `"local"`
      seed waiting for an answer nothing will ever file under it - invisible on this roster of one,
      and exactly the sort of leak that becomes a permanent spinner the first time an id is reused.
    */
    expect(store.getState().awaitingSessionList.size).toBe(0);
    controller.dispose?.();
  });

  /*
    A dial that never connected asked nothing, so nothing is outstanding.

    `addMachine` resolves either way and declines outright for a machine inside its backoff window,
    so the question is recorded optimistically before the call. `refusingRelay` fails every dial,
    which is the production shape of "the pool could not ask" - and a row left waiting on a request
    nobody made spins for as long as the window is open.
  */
  it("takes the question back when the dial never got as far as asking", async () => {
    vi.useFakeTimers();
    try {
      const store = createSessionStore();
      activateRelayServer(store);
      // Every request refused, which is what makes every dial fail: the pool cannot get as far as
      // sending `session.list` to anybody.
      const refusing = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }));
      const controller = createController(store, fakeEngine(), {
        fetchImpl: refusing as unknown as typeof fetch,
        reconnect: { enabled: false },
        orgRetry: { enabled: false },
      });
      await controller.connectRelayFanout();
      store.getState().setMachines([{
        machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "",
      }], selectActiveServer(store.getState())!.serverId);

      // Settles the dial (challenge, verify) without moving the clock.
      await vi.advanceTimersByTimeAsync(0);

      expect(store.getState().machineDialFailures.has("m-1")).toBe(true);
      expect(store.getState().awaitingSessionList.has("m-1")).toBe(false);
      controller.dispose?.();
    } finally {
      vi.useRealTimers();
    }
  });

  /* A single-machine relay dial needs no channel: the caller chose the machine. */
  it("asks and settles the machine a single-machine dial was pointed at", async () => {
    const store = createSessionStore();
    activateRelayServer(store);
    const engine = fakeEngine();
    const fetchImpl = fakeRelayFetch({
      "/org": () => ({ body: { workspaces: [] } }),
      "/machines/access": () => ({ body: [] }),
    });
    const controller = createController(store, engine, { fetchImpl, reconnect: { enabled: false } });

    await controller.connectRelay("m-1");
    expect(store.getState().awaitingSessionList.has("m-1")).toBe(true);

    engine.fire({ type: "session.list.result", sessions: [] });

    expect(store.getState().awaitingSessionList.has("m-1")).toBe(false);
    controller.dispose?.();
  });

  /*
    A question belongs to the connection that asked it. Carried across a teardown it would spin every
    row of the next connection from the moment it appeared, on questions nobody had asked it - and only
    a fresh answer could clear that, which a machine that is never dialled will never send.
  */
  it("forgets every outstanding question when the connection goes", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine, { reconnect: { enabled: false } });
    await controller.connect();
    expect(store.getState().awaitingSessionList.size).toBe(1);

    await controller.disconnect();

    expect(store.getState().awaitingSessionList.size).toBe(0);
    controller.dispose?.();
  });

  /* Nothing is outstanding before anything asks: a fresh store never spins. */
  it("has nothing outstanding on a store nobody has connected", () => {
    expect(createSessionStore().getState().awaitingSessionList.size).toBe(0);
  });
});

  /*
    **An uncorrelated VCS error must not settle a worktree write** (#1138, raised by an independent
    review).

    `session.event{sessionId: "vcs"}` is how *every* project and worktree failure is reported, and only
    `worktree.create` and `worktree.remove` carry a `requestId`. So an error with no id is a failed
    merge, a failed list, a failed `project.add` - anything - and rejecting the whole pending map for
    one would report an ongoing creation as failed while the command went on to succeed, leaving the
    caller with a promise it cannot recover. The 30-second deadline is the honest answer instead.
  */
  it("leaves a worktree write pending when an uncorrelated VCS error arrives", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    const mine = controller.createWorktree("p-1", "feat/mine");

    engine.fire({
      type: "session.event",
      sessionId: "vcs",
      seq: 0,
      ts: "2026-10-01T00:00:00.000Z",
      event: { kind: "error", data: { message: "git worktree add failed: fatal: something else went wrong" } },
    });

    let settled = false;
    void mine.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    // And it still settles on its own answer afterwards.
    const sent = engine.sent.find((c) => c.type === "worktree.create") as { requestId: string };
    engine.fire({
      type: "worktree.lifecycle",
      change: "created",
      requestId: sent.requestId,
      worktree: { worktreeId: "w-1", projectId: "p-1", ref: "feat/mine", path: "/w", isPrimary: false, status: { state: "clean", changedFiles: 0 } },
    });
    await expect(mine).resolves.toMatchObject({ worktreeId: "w-1" });
  });

describe("individual packaged-skill controls", () => {
  it("never sends an individual toggle to an older daemon that did not advertise support", async () => {
    const store = createSessionStore(), engine = fakeEngine(), controller = createController(store, engine, { fsTimeoutMs: 1000 });
    const pending = controller.setMachineSkillEnabled("local", "acme.camera", "framing", false);
    await vi.waitFor(() => expect(engine.sent.some(command => command.type === "machine.plugins.read")).toBe(true));
    const command = engine.sent.find(command => command.type === "machine.plugins.read")!;
    engine.fire({ type: "machine.plugins.result", machineId: "local", requestId: command.requestId,
      plugins: [{ manifest: { id: "acme.camera", name: "Camera", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [] }, enabled: true }] });
    await expect(pending).rejects.toThrow(/does not support/);
    expect(engine.sent.some(command => command.type === "machine.plugins.setEnabled")).toBe(false); await controller.disconnect();
  });
  it("checks scope again after capability discovery before a native toggle", async () => {
    const store = createSessionStore(), engine = fakeEngine(), controller = createController(store, engine, { fsTimeoutMs: 1000 });
    const pending = controller.setMachineSkillEnabled("local", "acme.camera", "framing", false, { stillWanted: () => false });
    await vi.waitFor(() => expect(engine.sent.some(command => command.type === "machine.plugins.read")).toBe(true));
    const command = engine.sent.find(command => command.type === "machine.plugins.read")!;
    engine.fire({ type: "machine.plugins.result", machineId: "local", requestId: command.requestId,
      plugins: [{ manifest: { id: "acme.camera", name: "Camera", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [] }, enabled: true, agentSkills: [{ name: "framing", enabled: true }] }] });
    await expect(pending).rejects.toThrow(/connection changed/);
    expect(engine.sent.some(command => command.type === "machine.plugins.setEnabled")).toBe(false); await controller.disconnect();
  });
});

it("sends an advertised individual skill toggle and receives the package still enabled", async () => {
  const store = createSessionStore(), engine = fakeEngine(), controller = createController(store, engine, { fsTimeoutMs: 1000 });
  const pending = controller.setMachineSkillEnabled("local", "acme.camera", "framing", false);
  await vi.waitFor(() => expect(engine.sent.some(command => command.type === "machine.plugins.read")).toBe(true));
  const read = engine.sent.find(command => command.type === "machine.plugins.read")!;
  const plugin = { manifest: { id: "acme.camera", name: "Camera", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [] }, enabled: true, agentSkills: [{ name: "framing", enabled: true }] };
  engine.fire({ type: "machine.plugins.result", machineId: "local", requestId: read.requestId, plugins: [plugin] });
  await vi.waitFor(() => expect(engine.sent.some(command => command.type === "machine.plugins.setEnabled")).toBe(true));
  const toggle = engine.sent.find(command => command.type === "machine.plugins.setEnabled")!;
  expect(toggle).toMatchObject({ machineId: "local", pluginId: "acme.camera", skill: "framing", enabled: false });
  engine.fire({ type: "machine.plugins.result", machineId: "local", requestId: toggle.requestId, plugins: [{ ...plugin, agentSkills: [{ name: "framing", enabled: false }] }] });
  const result = await pending; expect(result.plugins[0]?.enabled).toBe(true); expect(result.plugins[0]?.agentSkills?.[0]?.enabled).toBe(false); await controller.disconnect();
});
