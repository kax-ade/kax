import type { MachineInfo } from "@cadre/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { createSessionStore } from "./store.js";

/**
 * `registry.machine.updated` — the event that says a machine's row changed without saying anything
 * about whether it is up.
 *
 * It was in the protocol and **dropped by the store's switch**, which is the failure mode worth
 * pinning: a `default: break` swallows an event silently, so a rename would land on the relay, be
 * broadcast to everyone, and be invisible in every client until something else forced a roster
 * fetch. Nothing would have looked broken.
 */

function machineRow(overrides: Partial<MachineInfo> = {}): MachineInfo {
  return {
    machineId: "m-1",
    name: "Studio",
    online: true,
    capabilities: [],
    lastSeenAt: "2026-08-21T00:00:00.000Z",
    ...overrides,
  };
}

const RELAY_URL = "http://relay.test";
const SERVER_ID = `${RELAY_URL}#u-1`;

const RELAY_USER = {
  serverId: SERVER_ID,
  relayUrl: RELAY_URL,
  userId: "u-1",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Tester",
  relayOnly: true,
};

describe("registry.machine.updated", () => {
  let store: ReturnType<typeof createSessionStore>;

  beforeEach(() => {
    // A **relay** context, because the sticky-name rule turns on not being the local one -- and a
    // context that does not exist swallows the patch, which would make every case here vacuous.
    localStorage.clear();
    store = createSessionStore();
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
    store.getState().setMachines([machineRow()], SERVER_ID);
  });

  it("replaces the row with the renamed one", () => {
    store.getState().applyRegistryEvent(
      {
        type: "registry.machine.updated",
        machine: machineRow({ name: "The loud one", defaultName: "Studio", nameOverridden: true }),
      },
      SERVER_ID,
    );
    const row = store.getState().contexts.get(SERVER_ID)?.machines.get("m-1");
    expect(row?.name).toBe("The loud one");
    expect(row?.defaultName).toBe("Studio");
    expect(row?.nameOverridden).toBe(true);
  });

  /**
   * The reason this is not `registry.machine.online`: that event asserts the machine is up as part
   * of its meaning, so folding the two would resurrect an offline machine every time somebody
   * renamed it.
   */
  it("carries the machine's real liveness rather than asserting it is up", () => {
    store.getState().applyRegistryEvent(
      { type: "registry.machine.updated", machine: machineRow({ name: "Renamed", online: false }) },
      SERVER_ID,
    );
    expect(store.getState().contexts.get(SERVER_ID)?.machines.get("m-1")?.online).toBe(false);
  });

  /**
   * The sticky cache is what a machine renders as once it has dropped off the roster, so a rename
   * that did not reach it would put the old name back on screen the moment the machine went away.
   */
  it("keeps the remembered name in step", () => {
    store.getState().applyRegistryEvent(
      { type: "registry.machine.updated", machine: machineRow({ name: "The loud one" }) },
      SERVER_ID,
    );
    expect(store.getState().machineNames["m-1"]).toBe("The loud one");
  });

  /** Under the same guard `setMachines` applies: the local row's name is a UI placeholder. */
  it("never records the local context's placeholder", () => {
    store.getState().setMachines([machineRow({ machineId: "local", name: "This machine" })], "local");
    store.getState().applyRegistryEvent(
      { type: "registry.machine.updated", machine: machineRow({ machineId: "local", name: "This machine" }) },
      "local",
    );
    expect(store.getState().machineNames.local).toBeUndefined();
  });
});
