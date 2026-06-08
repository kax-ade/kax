import { describe, it, expect } from "vitest";
import type { AgentSession, NormalizedEvent } from "@cadre/adapter";
import { AsyncEventQueue } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";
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

describe("SessionManager mirror adoption + read-only guard", () => {
  it("adopt() registers a human-started session and emits created lifecycle", async () => {
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.adopt({ sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent() });
    await flush();

    const created = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
        e.type === "session.lifecycle" && e.change === "created",
    );
    expect(created?.summary.class).toBe("human-started");
  });

  it("rejects session.input on a human-started session with an error event", async () => {
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.adopt({ sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent() });
    await flush();

    mgr.handle({ type: "session.input", sessionId: "m-1", userId: "u", text: "hi", clientMsgId: "c1" });
    const err = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
        e.type === "session.event" && e.event.kind === "error",
    );
    expect(err?.event.data).toMatchObject({ message: expect.stringContaining("read-only") });
  });
});
