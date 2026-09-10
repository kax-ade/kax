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
 * **The roster is applied after the stub, never before.** `connectRelayFanoutActive` reconciles
 * synchronously on its way out, so a machine already in the store at that moment is dialled by the
 * real `addMachine` — which puts it in `pendingFanoutAdds` and makes it invisible to everything
 * asserted below. The existing fan-out suites are written the same way for the same reason.
 */
function fakeEngine() {
  const handlers = new Set<(e: DaemonEventMsg) => void>();
  const sent: ClientCommandMsg[] = [];
  const connectWithCalls: SessionTransport[] = [];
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
    status: () => "connected" as const,
    transportInfo: () => undefined,
    fire: (e: DaemonEventMsg) => { for (const h of [...handlers]) h(e); },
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

/** Replace the pool's dial surface, recording what the reconciler asks for. */
function stubPool(transport: SessionTransport) {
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
  pool.addMachine = vi.fn(async (machineId: string) => { added.push(machineId); connected.add(machineId); });
  pool.removeMachine = vi.fn((machineId: string) => { removed.push(machineId); connected.delete(machineId); });
  pool.connectedMachines = () => [...connected];
  pool.machineReady = () => true;
  pool.machineDialFailures = () => [];
  return { added, removed, connected };
}

/** A controller over a stubbed pool, with every background timer silenced. */
async function rig(store: ReturnType<typeof relayStore>) {
  const engine = fakeEngine();
  const controller = createController(store, engine as never, {
    fsTimeoutMs: 60_000,
    reconnect: { enabled: false },
    orgRetry: { enabled: false },
    fetchImpl: (async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as typeof fetch,
  });
  await controller.connectRelayFanout();
  return { controller, engine, pool: stubPool(engine.connectWithCalls[0]!) };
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

  it("swaps the loopback member back onto the relay when the relay returns, without dropping its sessions", async () => {
    const store = relayStore();
    const { controller, pool } = await rig(store);
    goOffline(store);
    await vi.waitFor(() => expect(pool.added).toEqual([LOCAL]));

    // The relay answers again: a live roster clears the seeded set, and reachability follows.
    store.getState().setRelayReachability("online", SERVER.serverId);
    store.getState().setMachines([machine(LOCAL), machine(REMOTE)], SERVER.serverId);

    // The route lives in the client object, so the only way back onto the relay is a fresh dial.
    await vi.waitFor(() => expect(pool.removed).toEqual([LOCAL]));
    await vi.waitFor(() => expect([...pool.added].sort()).toEqual([LOCAL, LOCAL, REMOTE]));
    /*
      And the sessions survive it. The machine id is identical on either route, so dropping them
      would blank the sidebar at the exact moment the outage ended - which is why the swap does not
      go through `forgetMachine`.
    */
    expect(store.getState().sessions.has("s-here")).toBe(true);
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
