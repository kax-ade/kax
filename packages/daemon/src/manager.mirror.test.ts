import { describe, it, expect } from "vitest";
import type { AgentAdapter, AgentSession, NormalizedEvent } from "@cadre/adapter";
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

function recordingAdapter(id: string, vendor: "claude" | "codex" = "claude") {
  const starts: Array<Record<string, unknown> | undefined> = [];
  const adapter: AgentAdapter = {
    id, vendor, capabilities: { interactiveApprovals: true },
    async start(opts) {
      starts.push(opts.args);
      const queue = new AsyncEventQueue<NormalizedEvent>();
      queue.close();
      return { events: queue, async send() {}, async respondPermission() {}, async stop() {} };
    },
  };
  return { adapter, starts };
}

describe("SessionManager claimed ids", () => {
  it("injects its own sessionId into args when spawning a claude session", async () => {
    const { adapter, starts } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "gen-1", now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} });
    await flush();
    expect(starts[0]).toMatchObject({ sessionId: "gen-1" });
  });

  it("isClaimed is true for an app-managed session id and false otherwise", async () => {
    const { adapter } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "app-1", now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} });
    await flush();
    expect(mgr.isClaimed("app-1")).toBe(true);
    expect(mgr.isClaimed("nope")).toBe(false);
  });

  it("does not inject sessionId for a codex session", async () => {
    const { adapter, starts } = recordingAdapter("codex-app-server", "codex");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "gen-1", now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "codex", cwd: "/x", args: {} });
    await flush();
    expect(starts[0] ?? {}).not.toHaveProperty("sessionId");
  });
});
