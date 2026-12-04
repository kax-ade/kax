import { describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg, MachineInfo, SessionSummary } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport/client";
import { createController } from "./controller.js";
import { createSessionStore } from "./store.js";
import { selectLoopbackMachineId } from "./context.js";

/**
 * The fan-out while the relay is unreachable — the bypass, and the rules that keep it from costing
 * anything.
 *
 * Built on the same pool stub `controller.plugins-fanout.test.ts` uses: the controller creates a real
 * `MultiMachineTransport`, and the test replaces its dial surface so the *reconciler's decisions* are
 * observable without a network.
 *
 * `rig()` installs the pool stub inside `engine.connectWith` — before `connectRelayFanoutActive`
 * runs its initial `reconcileFanout()` — so machines already in the store (as in the post-drop
 * redial case) go straight to the stub rather than starting a real dial into `pendingFanoutAdds`.
 */
function fakeEngine() {
  const handlers = new Set<(e: DaemonEventMsg) => void>();
  const sent: ClientCommandMsg[] = [];
  const connectWithCalls: SessionTransport[] = [];
  /**
   * The status subscription, **which this fake used to omit** — and that omission made the headline
   * regression test in this file vacuous.
   *
   * `onStatusChange` is optional on the `Engine` interface, so a fake without it silently registers
   * no teardown at all: the disconnect path the test claimed to exercise never ran, and the
   * assertion passed on state that was trivially true. It would have stayed green with the defect
   * put back. Raised by a second review. `drop()` below is what drives it.
   */
  const statusHandlers = new Set<(status: string) => void>();
  return {
    sent,
    connectWithCalls,
    async connect() {},
    async connectWith(transport: SessionTransport) { connectWithCalls.push(transport); },
    async disconnect() {},
    send: (c: ClientCommandMsg) => { sent.push(c); return true; },
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => true,
    onEvent: (h: (e: DaemonEventMsg) => void) => { handlers.add(h); return () => handlers.delete(h); },
    onStatusChange: (h: (status: string) => void) => {
      statusHandlers.add(h);
      return () => statusHandlers.delete(h);
    },
    lastCloseReason: () => "transport close",
    status: () => "connected" as const,
    transportInfo: () => undefined,
    fire: (e: DaemonEventMsg) => { for (const h of [...handlers]) h(e); },
    /** The connection goes away under us, which is what runs the controller's teardown. */
    drop: () => { for (const h of [...statusHandlers]) h("disconnected"); },
  };
}

const SERVER = {
  serverId: "http://relay.test#u-1",
  relayUrl: "http://relay.test",
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "Yihao",
};

const LOCAL = "m-here";
const REMOTE = "m-there";
const HERE_BINDING = [{ relayUrl: SERVER.relayUrl, machineId: LOCAL }];

const machine = (machineId: string, online = true): MachineInfo => ({
  machineId, name: machineId, online, lastSeenAt: "2026-09-10T10:00:00.000Z", capabilities: [],
});

const session = (sessionId: string, machineId: string): SessionSummary => ({
  sessionId, machineId, vendor: "claude", cwd: "/repo", name: sessionId,
  status: "running", startedAt: "2026-09-10T10:00:00.000Z", lastSeq: -1, state: "alive",
});

/** A relay context with nothing in it yet, active. */
function relayStore() {
  const store = createSessionStore();
  store.getState().addServer(SERVER);
  store.getState().ensureContextForServer(SERVER);
  store.getState().setActiveScope({ contextId: SERVER.serverId });
  return store;
}

/**
 * Replace the pool's dial surface, recording what the reconciler asks for.
 *
 * `refuse` names machines whose dial starts and never lands — the case a stub that always resolves
 * cannot pose, and the one where marking a row live on the strength of a *binding* rather than a
 * connection put a machine nothing could reach under ONLINE.
 */
function stubPool(transport: SessionTransport, refuse = new Set<string>()) {
  const connected = new Set<string>();
  const added: string[] = [];
  const removed: string[] = [];
  const pool = transport as SessionTransport & {
    addMachine: (machineId: string) => Promise<void>;
    removeMachine: (machineId: string) => void;
    connectedMachines: () => string[];
    machineReady: (machineId: string) => boolean;
    machineDialFailures: () => unknown[];
  };
  /**
   * Machines whose dial actually landed, as opposed to merely started.
   *
   * The pool draws that distinction itself (`clients` gains a slot the instant a dial begins;
   * `ready` gains the id only once `connect()` resolves) and the controller reads the second
   * question. So the stub has to model both, or a test cannot pose a dial that failed.
   */
  const ready = new Set<string>();
  pool.addMachine = vi.fn(async (machineId: string) => {
    added.push(machineId);
    connected.add(machineId);
    if (!refuse.has(machineId)) ready.add(machineId);
  });
  pool.removeMachine = vi.fn((machineId: string) => {
    removed.push(machineId);
    connected.delete(machineId);
    ready.delete(machineId);
  });
  pool.connectedMachines = () => [...connected];
  pool.machineReady = (machineId: string) => ready.has(machineId);
  pool.machineDialFailures = () => [];
  return { added, removed, connected, ready };
}

/** A controller over a stubbed pool, with every background timer silenced. */
async function rig(store: ReturnType<typeof relayStore>, refuse?: Set<string>) {
  const engine = fakeEngine();
  let pool: ReturnType<typeof stubPool> | undefined;
  const baseConnectWith = engine.connectWith;
  engine.connectWith = async (transport: SessionTransport) => {
    pool = stubPool(transport, refuse);
    await baseConnectWith(transport);
  };
  const controller = createController(store, engine as never, {
    fsTimeoutMs: 60_000,
    reconnect: { enabled: false },
    orgRetry: { enabled: false },
    fetchImpl: (async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as typeof fetch,
  });
  await controller.connectRelayFanout();
  return { controller, engine, pool: pool! };
}

/**
 * The state a boot with an unreachable relay lands in: reachability first, then the cached roster.
 *
 * That order is the real one — the registry exhausts its retries before the snapshot read resolves —
 * and it is also the only order this suite can assert against, because a roster that arrives while
 * reachability is still `unknown` is legitimately dialled as live.
 */
function goOffline(store: ReturnType<typeof relayStore>, machines = [machine(LOCAL), machine(REMOTE)]) {
  store.getState().setRelayReachability("offline", SERVER.serverId);
  store.getState().setDaemonBindings(HERE_BINDING);
  store.getState().seedRelaySnapshot(SERVER.serverId, {
    version: 1,
    takenAt: Date.now() - 60_000,
    machines,
    sessions: { [LOCAL]: [session("s-here", LOCAL)], [REMOTE]: [session("s-there", REMOTE)] },
    projects: {},
  });
}

/**
 * The routing rule itself, which the pool's `clientFactory` and the reconciler both consult. Tested
 * directly because it is the one thing a stubbed dial cannot show: a factory is only consulted when a
 * real dial happens, and a real dial needs a network.
 */
describe("which machine may be reached without the relay", () => {
  it("names this machine only while the relay is unreachable", () => {
    const store = relayStore();
    store.getState().setDaemonBindings(HERE_BINDING);

    // Reachable relay: nothing to bypass, and the relay path is the one that carries sender
    // identity for shared sessions.
    store.getState().setRelayReachability("online", SERVER.serverId);
    expect(selectLoopbackMachineId(store.getState())).toBeUndefined();

    store.getState().setRelayReachability("offline", SERVER.serverId);
    expect(selectLoopbackMachineId(store.getState())).toBe(LOCAL);
  });

  it("names nothing while reachability is still unknown", () => {
    const store = relayStore();
    store.getState().setDaemonBindings(HERE_BINDING);
    // A boot that bypassed during the first HTTP round trip would dial loopback on every launch.
    expect(selectLoopbackMachineId(store.getState())).toBeUndefined();
  });

  it("names nothing when the daemon is bound elsewhere, or not at all", () => {
    const store = relayStore();
    store.getState().setRelayReachability("offline", SERVER.serverId);
    expect(selectLoopbackMachineId(store.getState())).toBeUndefined();
    store.getState().setDaemonBindings([{ relayUrl: "http://elsewhere.test", machineId: "theirs" }]);
    expect(selectLoopbackMachineId(store.getState())).toBeUndefined();
  });

  it("names nothing in the local context, which has no relay to bypass", () => {
    const store = createSessionStore();
    store.getState().setDaemonBindings(HERE_BINDING);
    expect(selectLoopbackMachineId(store.getState())).toBeUndefined();
  });
});

describe("the fan-out while the relay is unreachable", () => {
  it("dials the machine this window is running on, and no other cached machine", async () => {
    const store = relayStore();
    const { controller, pool } = await rig(store);
    goOffline(store);

    await vi.waitFor(() => expect(pool.added).toEqual([LOCAL]));
    /*
      The second rule, and it matters as much as the first: a cached remote row is
      relay-unreachable by definition, so dialling it can only fail - once per backoff window, for
      as long as the window is open, stamping the row with a failure it did not earn.
    */
    expect(pool.added).not.toContain(REMOTE);
    controller.dispose?.();
  });

  it("dials nothing at all when the daemon reports no binding for this relay", async () => {
    const store = relayStore();
    const { controller, pool } = await rig(store);
    store.getState().setRelayReachability("offline", SERVER.serverId);
    store.getState().setDaemonBindings([{ relayUrl: "http://elsewhere.test", machineId: "theirs" }]);
    store.getState().seedRelaySnapshot(SERVER.serverId, {
      version: 1, takenAt: Date.now() - 60_000, machines: [machine(LOCAL), machine(REMOTE)], sessions: {}, projects: {},
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    // No guess: a wrong id would point a loopback socket at somebody else's machine and file every
    // session it listed under their row.
    expect(pool.added).toEqual([]);
    controller.dispose?.();
  });

  it("keeps the loopback member even though the cached roster cannot vouch for it", async () => {
    const store = relayStore();
    const { controller, pool } = await rig(store);
    goOffline(store);
    await vi.waitFor(() => expect(pool.added).toEqual([LOCAL]));

    /*
      The roster now says this machine is *offline* - which is what a snapshot recorded as the relay
      went away looks like. The eviction pass reads exactly that field, so without its exemption it
      would drop the one connection that is working, on the pass right after dialling it.
    */
    store.getState().patchContext(SERVER.serverId, (ctx) => {
      ctx.machines = new Map([[LOCAL, machine(LOCAL, false)], [REMOTE, machine(REMOTE, false)]]);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pool.removed).not.toContain(LOCAL);
    expect(pool.connected.has(LOCAL)).toBe(true);
    controller.dispose?.();
  });

  /**
   * **Recovery must complete on the update that announces it**, not on some later one.
   *
   * The swap runs before the add loop for exactly this reason. After it, the member was still in
   * `connected` when the add loop read it, so the re-dial waited on a *subsequent* store update —
   * which on an otherwise-idle, fully-disconnected client may never arrive. Raised by an independent
   * review; this asserts against the reachability flip alone, with no roster push to supply the
   * missing tick.
   */
  it("swaps the loopback member back onto the relay in one pass, without dropping its sessions", async () => {
    const store = relayStore();
    const { controller, pool } = await rig(store);
    goOffline(store);
    await vi.waitFor(() => expect(pool.added).toEqual([LOCAL]));

    // The relay answers. Nothing else happens - no roster push, no other traffic.
    store.getState().setRelayReachability("online", SERVER.serverId);

    // The route lives in the client object, so the only way back onto the relay is a fresh dial.
    expect(pool.removed).toEqual([LOCAL]);
    expect([...pool.added].sort()).toEqual([LOCAL, LOCAL, REMOTE]);
    /*
      And the sessions survive it. The machine id is identical on either route, so dropping them
      would blank the sidebar at the exact moment the outage ended - which is why the swap does not
      go through `forgetMachine`.
    */
    expect(store.getState().sessions.has("s-here")).toBe(true);
    expect(store.getState().sessions.has("s-there")).toBe(true);
    controller.dispose?.();
  });

  /**
   * **The transport dropping is not the relay going away**, and conflating them broke the ordinary
   * reconnect.
   *
   * The teardown used to mark every row a cached report. Nothing but a roster *snapshot* clears that
   * set, and the registry socket's own reconnect does not fetch one — so after any pool-emptying
   * drop with a perfectly healthy relay (a relay restart, or just one machine's daemon restarting)
   * the reconciler declined to dial anything, forever, with a green relay and a full sidebar and no
   * bar on screen to explain it. Raised by an independent review.
   */
  it("keeps dialling after a transport drop that the relay had nothing to do with", async () => {
    const store = relayStore();
    const { controller, engine, pool } = await rig(store);
    store.getState().setRelayReachability("online", SERVER.serverId);
    store.getState().setMachines([machine(LOCAL), machine(REMOTE)], SERVER.serverId);
    await vi.waitFor(() => expect([...pool.added].sort()).toEqual([LOCAL, REMOTE]));

    /*
      **The connection goes away under us while the relay is still answering** — a relay restart, or
      one machine's daemon restarting. This is the line the test was missing: without a status
      subscription on the fake engine the teardown never ran, and the assertion below was trivially
      true. It would have passed with the defect restored.
    */
    engine.drop();

    // Nothing about the roster has changed, so nothing about it may be marked. Marking here is what
    // stopped the reconciler ever dialling again, with a green relay and a full sidebar.
    expect(store.getState().seededMachines.size).toBe(0);
    expect(store.getState().snapshotTakenAt).toBeUndefined();

    // A fresh pool, as the redial builds - and it must still find both machines worth dialling.
    const second = await rig(store);
    store.getState().applyEvent({ type: "session.list.result", sessions: [] } as never);
    await vi.waitFor(() => expect([...second.pool.added].sort()).toEqual([LOCAL, REMOTE]));
    controller.dispose?.();
    second.controller.dispose?.();
  });

  /**
   * **A boot with the relay down and no snapshot at all.**
   *
   * The dial works — the reconciler's target list is a list precisely so it need not find the
   * machine in a roster it does not have. But the *sidebar* is built from the roster, so without a
   * row the reader's own machine arrives as a synthetic group: `known: false`, no `+`, no way to
   * start the session the daemon is sitting there ready to run. That is the whole capability the
   * offline mode exists to keep, missing in the one case where nothing else works either.
   */
  it("gives the machine it reached a roster row, so a chat can still be started on it", async () => {
    const store = relayStore();
    const { controller, pool } = await rig(store);
    // No snapshot: reachability and a binding, and nothing else.
    store.getState().setRelayReachability("offline", SERVER.serverId);
    store.getState().setDaemonBindings(HERE_BINDING);

    await vi.waitFor(() => expect(pool.added).toEqual([LOCAL]));
    // The row exists, is live (nothing cached about a machine answering right now), and is not
    // marked seeded - so `buildChatListModel` reports it `known` and the `+` works.
    await vi.waitFor(() => expect(store.getState().machines.get(LOCAL)).toBeDefined());
    expect(store.getState().machines.get(LOCAL)?.online).toBe(true);
    expect(store.getState().seededMachines.has(LOCAL)).toBe(false);
    controller.dispose?.();
  });

  it("invents no row when the daemon names no machine on this relay", async () => {
    const store = relayStore();
    const { controller } = await rig(store);
    store.getState().setRelayReachability("offline", SERVER.serverId);
    store.getState().setDaemonBindings([{ relayUrl: "http://elsewhere.test", machineId: "theirs" }]);

    await new Promise((resolve) => setTimeout(resolve, 20));
    // A row for a machine nothing is talking to would be a claim with no evidence behind it.
    expect(store.getState().machines.size).toBe(0);
    controller.dispose?.();
  });

  /**
   * **A binding is not a connection**, and the row claims `online: true`.
   *
   * The daemon saying it is enrolled here does not mean the dial that follows lands — a refused
   * socket, the wrong port, a daemon still starting. Marking the row on the binding alone put the
   * reader's own machine under ONLINE with a live `+`, no cached badge and no date, for a machine
   * nothing could reach: the same two-surfaces-disagreeing defect this feature set out to remove.
   * Raised by a second review, of the fix that introduced it.
   */
  it("invents no row when the dial to this machine never lands", async () => {
    const store = relayStore();
    const { controller, pool } = await rig(store, new Set([LOCAL]));
    goOffline(store);

    // Dialled, and it never became ready.
    await vi.waitFor(() => expect(pool.added).toEqual([LOCAL]));
    expect(pool.ready.has(LOCAL)).toBe(false);
    // So the row stays exactly what the snapshot said it was: a dated report.
    expect(store.getState().seededMachines.has(LOCAL)).toBe(true);
    controller.dispose?.();
  });

  it("marks the row the moment that dial does land", async () => {
    const store = relayStore();
    const { controller, pool } = await rig(store);
    goOffline(store);
    await vi.waitFor(() => expect(pool.ready.has(LOCAL)).toBe(true));
    // The evidence is a socket, so now the claim is backed and the row is live.
    await vi.waitFor(() => expect(store.getState().seededMachines.has(LOCAL)).toBe(false));
    expect(store.getState().machines.get(LOCAL)?.online).toBe(true);
    controller.dispose?.();
  });

  it("lets a live roster replace the row it synthesized", async () => {
    const store = relayStore();
    const { controller, pool } = await rig(store);
    store.getState().setRelayReachability("offline", SERVER.serverId);
    store.getState().setDaemonBindings(HERE_BINDING);
    await vi.waitFor(() => expect(pool.added).toEqual([LOCAL]));

    // The relay answers with the machine's real name, which supersedes the placeholder wholesale.
    store.getState().setRelayReachability("online", SERVER.serverId);
    store.getState().setMachines([{ ...machine(LOCAL), name: "the real name" }], SERVER.serverId);
    expect(store.getState().machines.get(LOCAL)?.name).toBe("the real name");
    expect(store.getState().machines.size).toBe(1);
    controller.dispose?.();
  });

  it("dials every online machine once the relay is up", async () => {
    const store = relayStore();
    const { controller, pool } = await rig(store);
    store.getState().setRelayReachability("online", SERVER.serverId);
    store.getState().setMachines([machine(LOCAL), machine(REMOTE)], SERVER.serverId);

    await vi.waitFor(() => expect([...pool.added].sort()).toEqual([LOCAL, REMOTE]));
    controller.dispose?.();
  });
});

/**
 * #750 row 6: the relay transport's telemetry reaches the app instead of `console.error`, which is
 * "a place nobody can look" in a packaged build. Asserted on the transport the controller actually
 * built, because the wiring is a spread at the construction site and nothing else would notice it
 * going missing.
 */
describe("relay transport telemetry", () => {
  it("hands every relay client the app's log sink", async () => {
    const store = relayStore();
    const engine = fakeEngine();
    const lines: string[] = [];
    const controller = createController(store, engine as never, {
      fsTimeoutMs: 60_000,
      reconnect: { enabled: false },
      orgRetry: { enabled: false },
      fetchImpl: (async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as typeof fetch,
      onRelayLog: (line) => lines.push(line),
    });
    await controller.connectRelayFanout();
    const pool = engine.connectWithCalls[0] as unknown as { options: { log?: (line: string) => void } };
    expect(pool.options.log).toBeTypeOf("function");
    pool.options.log?.("[cadre:relay] chunk dropped: test");
    expect(lines).toEqual(["[cadre:relay] chunk dropped: test"]);
    await controller.disconnect();
  });

  it("hands the single-machine relay client the same sink", async () => {
    const store = relayStore();
    const engine = fakeEngine();
    const lines: string[] = [];
    const controller = createController(store, engine as never, {
      fsTimeoutMs: 60_000,
      reconnect: { enabled: false },
      orgRetry: { enabled: false },
      fetchImpl: (async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as typeof fetch,
      onRelayLog: (line) => lines.push(line),
    });
    await controller.connectRelay(REMOTE);
    const client = engine.connectWithCalls[0] as unknown as { options: { log?: (line: string) => void } };
    expect(client.options.log).toBeTypeOf("function");
    client.options.log?.("[cadre:relay] refused to send a 1-byte x frame");
    expect(lines).toEqual(["[cadre:relay] refused to send a 1-byte x frame"]);
    await controller.disconnect();
  });
});
