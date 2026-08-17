import { describe, expect, it } from "vitest";
import type { AgentAdapter, AgentSession, NormalizedEvent } from "./adapter/index.js";
import { AsyncEventQueue } from "./adapter/index.js";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function readOnlyAgent(): AgentSession {
  const queue = new AsyncEventQueue<NormalizedEvent>();
  return {
    events: queue,
    async send() { throw new Error("read-only"); },
    async respondPermission() { throw new Error("read-only"); },
    async stop() { queue.close(); },
  };
}

function openAdapter(): AgentAdapter {
  return {
    id: "open",
    vendor: "claude",
    capabilities: { interactiveApprovals: true },
    async start() {
      const queue = new AsyncEventQueue<NormalizedEvent>();
      return {
        events: queue,
        async send() {},
        async respondPermission() {},
        async stop() { queue.close(); },
      };
    },
  };
}

describe("SessionManager binding ownership", () => {
  it("lists a managed session only for its owning binding", async () => {
    const registry = new AdapterRegistry();
    registry.register(openAdapter());
    const mgr = new SessionManager({ registry, newId: () => "s-1", now: () => "T" });
    const ctx = { connectionId: "relay-b1", bindingId: "b1", reply: () => {} };

    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "open" } }, ctx);
    await flush();

    expect(mgr.listSessionSummariesFor("b1").map((summary) => summary.sessionId)).toEqual(["s-1"]);
    expect(mgr.listSessionSummariesFor("b2")).toEqual([]);
    await mgr.stop("s-1");
  });

  it("lists an adopted mirror only for its owning binding", async () => {
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });

    mgr.adopt({ sessionId: "mirror-1", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent(), bindingId: "b2" });
    await flush();

    expect(mgr.listSessionSummariesFor("b1")).toEqual([]);
    expect(mgr.listSessionSummariesFor("b2").map((summary) => summary.sessionId)).toEqual(["mirror-1"]);
  });

  it("keeps untagged sessions in the full list but out of binding lists", async () => {
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });

    mgr.adopt({ sessionId: "local-1", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent() });
    await flush();

    expect(mgr.listSessionSummaries().map((summary) => summary.sessionId)).toEqual(["local-1"]);
    expect(mgr.listSessionSummariesFor("b1")).toEqual([]);
    expect(mgr.listSessionSummariesFor("b2")).toEqual([]);
  });
});
