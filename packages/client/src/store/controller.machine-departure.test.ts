import { describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg, SessionSummary } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport/client";
import { createController } from "./controller.js";
import { createSessionStore } from "./store.js";

/**
 * What happens to a request that is **still in flight when its machine leaves the pool**.
 *
 * Its own file, small on purpose - CI shards by file - and separate from `controller.history.test.ts`
 * because it needs the fan-out transport that file's bare engine does not build.
 *
 * The leak this pins had two halves and they close in two places. `Controller.loadOlderHistory`
 * files its pending request under a `requestId` and, until now, recorded no machine at all, so a
 * `session.history.result` already on the wire when `reconcileFanout` dropped the machine still
 * arrived, still correlated, and still called `applyHistoryPage` - which asked nothing about the
 * roster and wrote the slice back into the map `removeMachineSessions` had just emptied. A machine
 * that comes back brings its sessions under the **same** `sessionId` (the id is the transcript's,
 * not the connection's), so the returning session adopted its predecessor's scrollback.
 */
function fakeEngine(): Engineish {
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
    status: () => "connected",
    transportInfo: () => undefined,
    fire: (e: DaemonEventMsg) => { for (const h of [...handlers]) h(e); },
  };
}

interface Engineish {
  sent: ClientCommandMsg[];
  connectWithCalls: SessionTransport[];
  connect: (url: string) => Promise<void>;
  connectWith: (transport: SessionTransport) => Promise<void>;
  disconnect: () => Promise<void>;
  send: (c: ClientCommandMsg) => boolean;
  sendBinary: () => boolean;
  onBinary: () => () => void;
  canReceiveBinary: () => boolean;
  onEvent: (h: (e: DaemonEventMsg) => void) => () => void;
  status: () => "connected";
  transportInfo: () => undefined;
  fire: (e: DaemonEventMsg) => void;
}

const summary: SessionSummary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude",
  cwd: "/x",
  name: "s-1",
  status: "running",
  startedAt: "2026-08-28T10:00:00.000Z",
  lastSeq: -1,
  state: "alive",
};

/**
 * A relay fan-out with one online machine and one session on it, ready to be taken away.
 *
 * `fsTimeoutMs` is deliberately a minute: every assertion below is that the promise settles
 * **now**, and a short deadline would let the timeout settle it for us and report green for the
 * wrong reason.
 */
async function fanoutWithMachine() {
  const store = createSessionStore();
  const server = {
    serverId: "http://relay.test#u-1",
    relayUrl: "http://relay.test",
    userId: "u-1",
    publicKey: "pk",
    secretKey: "sk",
    displayName: "Yihao",
  };
  store.getState().addServer(server);
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });

  const engine = fakeEngine();
  const controller = createController(store, engine as never, { fsTimeoutMs: 60_000 });
  await controller.connectRelayFanout();

  const connected = new Set<string>();
  const transport = engine.connectWithCalls[0]! as SessionTransport & {
    addMachine: (machineId: string) => Promise<void>;
    removeMachine: (machineId: string) => void;
    connectedMachines: () => string[];
  };
  transport.addMachine = vi.fn(async (machineId: string) => { connected.add(machineId); });
  transport.removeMachine = vi.fn((machineId: string) => { connected.delete(machineId); });
  transport.connectedMachines = () => [...connected];

  store.getState().setMachines([
    { machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-08-28T10:00:00.000Z", capabilities: [] },
  ]);
  await vi.waitFor(() => expect(connected.has("m-1")).toBe(true));
  store.getState().applyEvent({ type: "session.list.result", sessions: [summary] } as never);

  /** Take the machine offline, which is what drives `reconcileFanout` to forget it. */
  const departs = async () => {
    store.getState().setMachines([
      { machineId: "m-1", name: "dev-box", online: false, lastSeenAt: "2026-08-28T10:00:00.000Z", capabilities: [] },
    ]);
    await vi.waitFor(() => expect(store.getState().sessions.has("s-1")).toBe(false));
  };

  return { controller, departs, engine, store };
}

describe("a git read of a machine that leaves the pool", () => {
  /**
   * `vcs.summary` is parked in its own map (#1063), so it is swept by the same departure rather than
   * left to its deadline. Asserted separately from the history read because the failure it guards
   * against is a *map that was not added to `failPendingForMachine`*: the type checker cannot see
   * that list, and a read that hangs until the timeout is a card stuck on "Reading git…" for ten
   * seconds after the machine is already gone.
   */
  it("gives up on the git read immediately, naming the machine", async () => {
    const { controller, departs, engine } = await fanoutWithMachine();

    const inFlight = controller.readVcsSummary("s-1");
    const cmd = engine.sent.at(-1) as unknown as { type: string; requestId: string };
    expect(cmd.type).toBe("vcs.summary");

    await departs();
    await expect(inFlight).rejects.toThrow(/m-1 left the machine pool/);

    // And its answer cannot land afterwards: the entry is gone, so the reply finds nothing to settle.
    engine.fire({ type: "vcs.summary.result", requestId: cmd.requestId, sessionId: "s-1", notRepo: true } as never);
    await expect(inFlight).rejects.toThrow(/left the machine pool/);
  });
});

describe("a machine that leaves the pool mid-request", () => {
  /**
   * **The request gives up immediately, and its answer cannot land afterwards.**
   *
   * Three things, because "the promise rejected" alone is satisfied by the deadline this test
   * deliberately sets a minute out:
   *
   * 1. it rejects naming the machine, not with a timeout - only `failPendingForMachine` produces
   *    that sentence, and only if it ran in the same turn the machine departed;
   * 2. the late reply writes **nothing**, which is `applyHistoryPage`'s roster guard *and* the
   *    swept `pendingHistory` entry, either of which alone would do it - both are asserted, one
   *    here and one in `store.test.ts`; and
   * 3. the machine coming back with the same `sessionId` still holds no history, which is the state
   *    the reader would actually have seen.
   *
   * Drop the `failPendingForMachine` call in `forgetMachine` and (1) hangs until the test times out.
   */
  it("rejects a session.history read and refuses its late answer", async () => {
    const { controller, departs, engine, store } = await fanoutWithMachine();

    const inFlight = controller.loadOlderHistory("s-1");
    const cmd = engine.sent.at(-1) as unknown as { type: string; requestId: string };
    expect(cmd.type).toBe("session.history");

    await departs();
    await expect(inFlight).rejects.toThrow(/m-1 left the machine pool/);

    // The daemon's answer was already on the wire when the machine went. It arrives anyway.
    engine.fire({
      type: "session.history.result",
      requestId: cmd.requestId,
      machineId: "m-1",
      sessionId: "s-1",
      events: [{ seq: 4000, ts: "2026-08-28T09:00:00.000Z", event: { kind: "user_message", data: { text: "from the file" } } }],
      cursor: "4000:s-1",
      hasMore: true,
    } as never);
    expect(store.getState().history.has("s-1")).toBe(false);

    store.getState().applyEvent({ type: "session.list.result", sessions: [summary] } as never);
    expect(store.getState().history.get("s-1")).toBeUndefined();

    controller.dispose?.();
  });

  /** `session.taskOutput` parks a promise the same way, and is in the same sweep. */
  it("rejects a session.taskOutput read addressed to the departed machine", async () => {
    const { controller, departs, engine } = await fanoutWithMachine();

    const inFlight = controller.readTaskOutput("s-1", "bn0zrmlgx");
    const cmd = engine.sent.at(-1) as unknown as { type: string; requestId: string };
    expect(cmd.type).toBe("session.taskOutput");

    await departs();
    await expect(inFlight).rejects.toThrow(/m-1 left the machine pool/);

    controller.dispose?.();
  });

  /**
   * The same sweep covers the maps that already recorded a machine and never used it for this.
   *
   * `machine.models.read` is the representative: it parks a promise, relies on its own deadline, and
   * writes the answer onto the roster (`setMachineModels`) when it lands - so an answer accepted
   * after the machine left would advertise models for a machine no row can reach.
   */
  it("rejects a machine.models read addressed to the departed machine", async () => {
    const { controller, departs } = await fanoutWithMachine();

    const inFlight = controller.readMachineModels("m-1");
    await departs();
    await expect(inFlight).rejects.toThrow(/m-1 left the machine pool/);

    controller.dispose?.();
  });
});
