import { describe, it, expect, afterEach } from "vitest";
import type { MachineInfo, ProjectInfo, SessionSummary } from "@cadre/protocol";
import { createSessionStore } from "./store.js";
import { SNAPSHOT_VERSION, type RelaySnapshot } from "./relaySnapshot.js";

const SERVER = {
  serverId: "http://relay.test#u-1",
  relayUrl: "http://relay.test",
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "Yihao",
};

const machine = (name: string, machineId = "m-1"): MachineInfo => ({
  machineId,
  name,
  online: true,
  lastSeenAt: new Date().toISOString(),
  capabilities: [],
});

const session: SessionSummary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude",
  cwd: "/repo",
  name: "cached conversation",
  status: "running",
  startedAt: new Date().toISOString(),
  lastSeq: -1,
  state: "alive",
};

const project = { projectId: "p-1", machineId: "m-1", name: "cadre", path: "/repo" } as unknown as ProjectInfo;

const snapshot = (patch: Partial<RelaySnapshot> = {}): RelaySnapshot => ({
  version: SNAPSHOT_VERSION,
  takenAt: 5_000,
  machines: [machine("stale name")],
  sessions: { "m-1": [session] },
  projects: { "m-1": [project] },
  ...patch,
});

/** A store with one relay context, active. */
function relayStore() {
  const store = createSessionStore();
  store.getState().addServer(SERVER);
  store.getState().ensureContextForServer(SERVER);
  store.getState().setActiveScope({ contextId: SERVER.serverId });
  return store;
}

describe("seeding a relay context from its snapshot", () => {
  afterEach(() => localStorage.clear());

  it("fills an empty relay context and marks every row seeded", () => {
    const store = relayStore();
    store.getState().seedRelaySnapshot(SERVER.serverId, snapshot());
    const state = store.getState();
    expect([...state.machines.keys()]).toEqual(["m-1"]);
    expect(state.seededMachines.has("m-1")).toBe(true);
    expect(state.snapshotTakenAt).toBe(5_000);
    // The sessions and projects come with it, so the sidebar has rows rather than an empty pane.
    expect(state.sessions.get("s-1")?.name).toBe("cached conversation");
    expect(state.projects.get("p-1")?.name).toBe("cadre");
  });

  /**
   * The race this feature is built around: the disk read and the dial run together, so the seed must
   * lose to a live answer whichever order they land in.
   */
  it("declines to overwrite a context that already has a live roster", () => {
    const store = relayStore();
    store.getState().setMachines([machine("live name")], SERVER.serverId);
    store.getState().setRelayReachability("online", SERVER.serverId);
    store.getState().seedRelaySnapshot(SERVER.serverId, snapshot());
    const state = store.getState();
    expect(state.machines.get("m-1")?.name).toBe("live name");
    expect(state.seededMachines.size).toBe(0);
    expect(state.snapshotTakenAt).toBeUndefined();
  });

  /**
   * **An empty roster is an answer, not an absence.**
   *
   * `GET /machines` returns only the machines of workspaces you are a member of, so somebody who has
   * left theirs legitimately sees none — and an emptiness test cannot tell that from "nothing has
   * arrived yet". Seeding over it would put back a full roster of machines the relay says they
   * cannot see, with no bar on screen to explain the cached marks, none of them dialled. Raised by
   * an independent review.
   */
  it("declines once the relay has answered, even with nothing", () => {
    const store = relayStore();
    store.getState().setMachines([], SERVER.serverId);
    store.getState().setRelayReachability("online", SERVER.serverId);
    store.getState().seedRelaySnapshot(SERVER.serverId, snapshot());
    expect(store.getState().machines.size).toBe(0);
    expect(store.getState().snapshotTakenAt).toBeUndefined();
  });

  /**
   * **A row for a machine this client is talking to beats the snapshot's copy of it.**
   *
   * The loopback dial routinely lands before the disk read, so an emptiness test threw the whole
   * cached roster away in exactly the case it exists for. The seed merges instead, and the live row
   * stays out of the seeded set so it keeps its `+`. Raised by an independent review.
   */
  it("merges around a live row rather than declining or replacing it", () => {
    const store = relayStore();
    // What `reviveLoopbackRow` leaves behind: one live row, nothing seeded, relay still unreachable.
    store.getState().setRelayReachability("offline", SERVER.serverId);
    store.getState().patchContext(SERVER.serverId, (ctx) => {
      ctx.machines = new Map([["m-1", { ...machine("reached directly"), online: true }]]);
    });
    store.getState().seedRelaySnapshot(SERVER.serverId, snapshot({
      machines: [machine("stale copy"), machine("somebody else", "m-2")],
    }));
    const state = store.getState();
    expect(state.machines.get("m-1")?.name).toBe("reached directly");
    expect(state.machines.get("m-2")?.name).toBe("somebody else");
    expect(state.seededMachines.has("m-1")).toBe(false);
    expect(state.seededMachines.has("m-2")).toBe(true);
    // Its sessions still come across: the snapshot is the only thing that has them.
    expect(state.sessions.get("s-1")?.name).toBe("cached conversation");
  });

  it("is a no-op on the local context, which has no relay to have a snapshot of", () => {
    const store = createSessionStore();
    store.getState().seedRelaySnapshot("local", snapshot());
    expect(store.getState().contexts.get("local")?.machines.size ?? 0).toBe(0);
  });

  it("keeps a live org tree rather than replacing it with a cached one", () => {
    const store = relayStore();
    const live = { workspaces: [{ workspaceId: "w-live", name: "live", role: "owner", createdAt: "", projects: [] }] } as never;
    store.getState().patchContext(SERVER.serverId, (ctx) => { ctx.org = live; });
    store.getState().seedRelaySnapshot(SERVER.serverId, snapshot({
      org: { workspaces: [{ workspaceId: "w-stale", name: "stale", role: "owner", createdAt: "", projects: [] }] } as never,
    }));
    // `GET /org` is fired beside the dial and is not gated on it, so it can land first.
    expect(store.getState().org).toBe(live);
  });
});

describe("marking a relay context stale", () => {
  afterEach(() => localStorage.clear());

  it("keeps the roster and marks it seeded when the relay goes away", () => {
    const store = relayStore();
    store.getState().setMachines([machine("workstation")], SERVER.serverId);
    store.getState().markContextStale(SERVER.serverId, 7_000);
    const state = store.getState();
    // Kept, not cleared. An emptied sidebar is what an outage used to amount to, and it answers
    // none of the questions a reader has at that moment.
    expect([...state.machines.keys()]).toEqual(["m-1"]);
    expect(state.machines.get("m-1")?.name).toBe("workstation");
    expect(state.seededMachines.has("m-1")).toBe(true);
    expect(state.snapshotTakenAt).toBe(7_000);
  });

  it("does nothing to a context with no roster to mark", () => {
    const store = relayStore();
    store.getState().markContextStale(SERVER.serverId, 7_000);
    expect(store.getState().snapshotTakenAt).toBeUndefined();
  });

  /**
   * **A second drop must not re-date data that was already stale.**
   *
   * The transport can drop more than once during one outage — the loopback socket dies when the
   * daemon restarts, and the redial announces another close. Each of those runs the teardown, and a
   * stamp taken there would move "last synced" forward through an outage in which nothing synced:
   * the bar would report a week-old roster as seconds old, which is worse than reporting no date.
   */
  it("keeps the original date when a second drop lands during the same outage", () => {
    const store = relayStore();
    store.getState().seedRelaySnapshot(SERVER.serverId, snapshot({ takenAt: 1_000 }));
    expect(store.getState().snapshotTakenAt).toBe(1_000);
    store.getState().markContextStale(SERVER.serverId, 9_999);
    expect(store.getState().snapshotTakenAt).toBe(1_000);
  });

  it("dates the roster from the moment it stopped being live, on the first drop", () => {
    const store = relayStore();
    store.getState().setMachines([machine("workstation")], SERVER.serverId);
    store.getState().markContextStale(SERVER.serverId, 7_000);
    // Live until this instant, so "as of now" is the honest answer here.
    expect(store.getState().snapshotTakenAt).toBe(7_000);
    // And a fresh roster makes it live again, so the next drop may re-date it.
    store.getState().setMachines([machine("workstation")], SERVER.serverId);
    store.getState().markContextStale(SERVER.serverId, 12_000);
    expect(store.getState().snapshotTakenAt).toBe(12_000);
  });

  it("a live roster clears the seeded set again", () => {
    const store = relayStore();
    store.getState().setMachines([machine("workstation")], SERVER.serverId);
    store.getState().markContextStale(SERVER.serverId, 7_000);
    // The relay came back. A machine still absent from this answer is gone, which is why the set
    // empties wholesale rather than being pruned row by row.
    store.getState().setMachines([machine("workstation")], SERVER.serverId);
    expect(store.getState().seededMachines.size).toBe(0);
  });
});

describe("relay reachability in the store", () => {
  afterEach(() => localStorage.clear());

  it("stamps the outage once and clears it on recovery", () => {
    const store = relayStore();
    store.getState().setRelayReachability("offline", SERVER.serverId);
    const first = store.getState().relayOfflineSince;
    expect(first).toBeGreaterThan(0);
    expect(store.getState().relayReachability).toBe("offline");
    store.getState().setRelayReachability("online", SERVER.serverId);
    expect(store.getState().relayOfflineSince).toBeUndefined();
    expect(store.getState().relayReachability).toBe("online");
  });

  /**
   * **Going offline is what makes the held roster a report** — not the transport dropping.
   *
   * The two are independent axes, and marking on the transport's drop meant an ordinary reconnect
   * with a healthy relay marked every row cached, after which nothing was ever dialled again.
   * Raised by an independent review; this pins the marking to the axis that means it.
   */
  it("marks the held roster only when the relay itself goes away", () => {
    const store = relayStore();
    store.getState().setMachines([machine("workstation")], SERVER.serverId);
    store.getState().setRelayReachability("online", SERVER.serverId);
    expect(store.getState().seededMachines.size).toBe(0);

    store.getState().setRelayReachability("offline", SERVER.serverId);
    expect(store.getState().seededMachines.has("m-1")).toBe(true);
    expect(store.getState().snapshotTakenAt).toBeGreaterThan(0);
  });

  /**
   * And the relay answering makes them live again **immediately**, not when its roster lands.
   *
   * The reconciler runs on this very update, and leaving the set standing until `setMachines` is
   * exactly the window in which nothing would be dialled.
   */
  it("clears the seeded set the moment the relay answers, before its roster arrives", () => {
    const store = relayStore();
    store.getState().setMachines([machine("workstation")], SERVER.serverId);
    store.getState().setRelayReachability("offline", SERVER.serverId);
    store.getState().setRelayReachability("online", SERVER.serverId);
    expect(store.getState().seededMachines.size).toBe(0);
    // The date survives until a live roster lands, which is what tells the snapshot writer that
    // what it is looking at still came from the cache.
    expect(store.getState().snapshotTakenAt).toBeGreaterThan(0);
    store.getState().setMachines([machine("workstation")], SERVER.serverId);
    expect(store.getState().snapshotTakenAt).toBeUndefined();
  });

  it("never writes reachability onto the local context", () => {
    const store = createSessionStore();
    store.getState().setRelayReachability("offline", "local");
    expect(store.getState().contexts.get("local")?.relayReachability).toBe("unknown");
  });

  it("does not publish an identical set of daemon bindings", () => {
    const store = relayStore();
    let publishes = 0;
    const unsubscribe = store.subscribe(() => { publishes += 1; });
    store.getState().setDaemonBindings([{ relayUrl: "http://relay.test", machineId: "m-1" }]);
    expect(publishes).toBe(1);
    // A fresh array with identical contents. The probe repolls every 10s and the fan-out reconciler
    // runs on every store update, so publishing this would put a reconcile pass on a 10s timer.
    store.getState().setDaemonBindings([{ relayUrl: "http://relay.test", machineId: "m-1" }]);
    expect(publishes).toBe(1);
    store.getState().setDaemonBindings([{ relayUrl: "http://relay.test", machineId: "m-2" }]);
    expect(publishes).toBe(2);
    unsubscribe();
  });
});
