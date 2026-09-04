import { describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport/client";
import { createController } from "./controller.js";
import { createSessionStore } from "./store.js";

/**
 * The plugin roster over a relay fan-out. Its own file, small on purpose (CI shards by file), and
 * built on the same pool stub `controller.machine-departure.test.ts` uses.
 *
 * Two things a bare engine cannot show. The roster read for a pooled machine waits for the pool to
 * have *actually connected* it (`machineReady`), because the registry publishes a machine as online
 * well before the dial lands and a send to an undialled machine is refused -- which would file the
 * roster as `failed` until the machine's next online edge. And once it has connected, the read goes
 * out on its own, addressed to that machine: this is the reading a remote session's Plugins menu,
 * its Asset Studio and its Plugin Store all hang off, and it used to answer "local only".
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

describe("the plugin roster over a relay fan-out", () => {
  it("waits for the pool to have connected a machine, then asks it once, addressed by machine", async () => {
    const store = createSessionStore();
    const server = { serverId: "http://relay.test#u-1", relayUrl: "http://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Yihao" };
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().setActiveScope({ contextId: server.serverId });

    const engine = fakeEngine();
    const controller = createController(store, engine as never, { fsTimeoutMs: 60_000 });
    await controller.connectRelayFanout();

    const connected = new Set<string>();
    const ready = new Set<string>();
    const transport = engine.connectWithCalls[0]! as SessionTransport & {
      addMachine: (machineId: string) => Promise<void>;
      removeMachine: (machineId: string) => void;
      connectedMachines: () => string[];
      machineReady: (machineId: string) => boolean;
    };
    transport.addMachine = vi.fn(async (machineId: string) => { connected.add(machineId); });
    transport.removeMachine = vi.fn((machineId: string) => { connected.delete(machineId); ready.delete(machineId); });
    transport.connectedMachines = () => [...connected];
    transport.machineReady = (machineId: string) => ready.has(machineId);

    store.getState().setMachines([
      { machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-08-28T10:00:00.000Z", capabilities: [] },
    ]);
    await vi.waitFor(() => expect(connected.has("m-1")).toBe(true));
    const rosterReads = () => engine.sent.filter((c) => c.type === "machine.plugins.read");

    // Dialled but not yet connected: nothing is asked, and nothing is filed as failed.
    expect(rosterReads()).toHaveLength(0);
    await expect(controller.readMachinePlugins("m-1")).rejects.toThrow(/no connection to m-1 yet/);

    // The dial lands; the `session.list.result` it produces is the store update that re-asks.
    ready.add("m-1");
    store.getState().applyEvent({ type: "session.list.result", sessions: [] } as never);
    await vi.waitFor(() => expect(rosterReads()).toHaveLength(1));
    expect(rosterReads()[0]).toMatchObject({ type: "machine.plugins.read", machineId: "m-1" });

    // The answer lands on the machine's row, and the flood of updates it causes asks nothing more.
    engine.fire({
      type: "machine.plugins.result",
      machineId: "m-1",
      requestId: (rosterReads()[0] as { requestId: string }).requestId,
      plugins: [],
    } as never);
    await Promise.resolve();
    expect(store.getState().machines.get("m-1")!.plugins).toEqual([]);
    expect(rosterReads()).toHaveLength(1);

    await controller.disconnect();
  });
});
