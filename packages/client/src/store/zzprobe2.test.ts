import { describe, expect, it } from "vitest";
import type { MachineInfo } from "@cadre/protocol";
import { createSessionStore } from "./store.js";

const SERVER = {
  serverId: "http://relay.test#u-1",
  relayUrl: "http://relay.test",
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "Y",
};

const machine = (machineId: string): MachineInfo => ({
  machineId, name: machineId, online: true, lastSeenAt: "2026-09-10T10:00:00.000Z", capabilities: [],
});

describe("probe2", () => {
  it("re-stamps snapshotTakenAt on a second outage", async () => {
    const store = createSessionStore();
    store.getState().addServer(SERVER);
    store.getState().ensureContextForServer(SERVER);
    store.getState().setActiveScope({ contextId: SERVER.serverId });
    store.getState().setMachines([machine("m1")], SERVER.serverId);
    store.getState().setRelayReachability("online", SERVER.serverId);
    store.getState().setRelayReachability("offline", SERVER.serverId);
    const first = store.getState().contexts.get(SERVER.serverId)!.snapshotTakenAt;

    await new Promise((r) => setTimeout(r, 30));
    store.getState().setRelayReachability("online", SERVER.serverId);
    const midCtx = store.getState().contexts.get(SERVER.serverId)!;
    // eslint-disable-next-line no-console
    console.log("MID reach=", midCtx.relayReachability, "seeded=", [...midCtx.seededMachines],
      "takenAt=", midCtx.snapshotTakenAt, "machines=", midCtx.machines.size);
    await new Promise((r) => setTimeout(r, 30));
    store.getState().setRelayReachability("offline", SERVER.serverId);
    const ctx = store.getState().contexts.get(SERVER.serverId)!;
    // eslint-disable-next-line no-console
    console.log("END reach=", ctx.relayReachability, "seeded=", [...ctx.seededMachines],
      "first=", first, "second=", ctx.snapshotTakenAt, "delta=", (ctx.snapshotTakenAt ?? 0) - (first ?? 0),
      "now=", Date.now(), "now-first=", Date.now() - (first ?? 0), "sameCtx=", ctx === midCtx);
    expect(ctx.snapshotTakenAt).toBeDefined();
  });
});
