import { describe, it, expect } from "vitest";
import type { AgentAdapter, AgentSession, NormalizedEvent } from "@cadre/adapter";
import { AsyncEventQueue } from "@cadre/adapter";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

// Adapter whose sessions record stop() calls.
function stopTrackingAdapter() {
  const stops: string[] = [];
  let n = 0;
  const adapter: AgentAdapter = {
    id: "stoppy",
    vendor: "claude",
    capabilities: { interactiveApprovals: true },
    async start() {
      const label = `sess-${++n}`;
      const queue = new AsyncEventQueue<NormalizedEvent>();
      const session: AgentSession = {
        events: queue,
        async send() {},
        async respondPermission() {},
        async stop() { stops.push(label); queue.close(); },
      };
      return session;
    },
  };
  return { adapter, stops };
}

describe("SessionManager lifecycle", () => {
  it("stop() tears down a session and removes it", async () => {
    const { adapter, stops } = stopTrackingAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stoppy" } });
    await flush();
    await mgr.stop("s-1");
    expect(stops).toEqual(["sess-1"]);
    expect(mgr.listSessions()).toEqual([]);
  });

  it("stopAll() tears down every session", async () => {
    const { adapter, stops } = stopTrackingAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stoppy" } });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stoppy" } });
    await flush();
    await mgr.stopAll();
    expect(stops.sort()).toEqual(["sess-1", "sess-2"]);
    expect(mgr.listSessions()).toEqual([]);
  });
});
