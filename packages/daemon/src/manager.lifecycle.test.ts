import { describe, it, expect } from "vitest";
import type { AgentAdapter, AgentSession, NormalizedEvent } from "./adapter/index.js";
import { AsyncEventQueue } from "./adapter/index.js";
import type { DaemonEventMsg } from "@cadre/protocol";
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
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stoppy" } }, { connectionId: "test", reply: () => {} });
    await flush();
    await mgr.stop("s-1");
    expect(stops).toEqual(["sess-1"]);
    expect(mgr.listSessions()).toEqual([]);
  });

  // The roster's "last worked on" for a session cadred itself runs. Kept on the in-memory summary
  // and published on the messages the daemon already sends - `session.list.result` and any
  // `session.lifecycle` - rather than broadcast per event, which would put the whole roster on the
  // wire at the rate an agent talks.
  it("advances modifiedAt with each emitted event of an app-managed session", async () => {
    const queue = new AsyncEventQueue<NormalizedEvent>();
    const registry = new AdapterRegistry();
    registry.register({
      id: "chatty", vendor: "claude", capabilities: { interactiveApprovals: true },
      async start() {
        return { events: queue, async send() {}, async respondPermission() {}, async stop() { queue.close(); } };
      },
    });
    let clock = "2026-06-15T09:00:00.000Z";
    const mgr = new SessionManager({ registry, newId: () => "s-1", now: () => clock });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "chatty" } }, { connectionId: "test", reply: () => {} });
    await flush();

    const summary = () => mgr.listSessionSummaries()[0];
    // Spawning is itself work, so a session with no events yet is dated, not left blank.
    expect(summary()?.modifiedAt).toBe("2026-06-15T09:00:00.000Z");

    clock = "2026-06-15T09:04:00.000Z";
    queue.push({ kind: "assistant_text", data: { text: "hi" } });
    await flush();
    expect(summary()?.modifiedAt).toBe("2026-06-15T09:04:00.000Z");

    clock = "2026-06-15T09:09:00.000Z";
    queue.push({ kind: "assistant_text", data: { text: "again" } });
    await flush();
    expect(summary()?.modifiedAt).toBe("2026-06-15T09:09:00.000Z");

    // The daemon's clock is a wall clock and can step back under NTP; the row must not.
    clock = "2026-06-15T09:06:00.000Z";
    queue.push({ kind: "assistant_text", data: { text: "after a clock step" } });
    await flush();
    expect(summary()?.modifiedAt).toBe("2026-06-15T09:09:00.000Z");

    expect(summary()?.startedAt).toBe("2026-06-15T09:00:00.000Z");
    await mgr.stopAll();
  });

  it("stopAll() tears down every session", async () => {
    const { adapter, stops } = stopTrackingAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stoppy" } }, { connectionId: "test", reply: () => {} });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stoppy" } }, { connectionId: "test", reply: () => {} });
    await flush();
    await mgr.stopAll();
    expect(stops.sort()).toEqual(["sess-1", "sess-2"]);
    expect(mgr.listSessions()).toEqual([]);
  });

  it("stop() also prunes the session summary", async () => {
    const { adapter } = stopTrackingAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stoppy" } }, { connectionId: "test", reply: () => {} });
    await flush();
    await mgr.stop("s-1");

    const replies: import("@cadre/protocol").DaemonEventMsg[] = [];
    mgr.handle({ type: "session.list" }, { connectionId: "test", reply: (e) => replies.push(e) });
    const result = replies[0] as { type: string; sessions: unknown[] };
    expect(result.type).toBe("session.list.result");
    expect(result.sessions).toEqual([]);
  });

  it("stopAll() also prunes all session summaries", async () => {
    const { adapter } = stopTrackingAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stoppy" } }, { connectionId: "test", reply: () => {} });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stoppy" } }, { connectionId: "test", reply: () => {} });
    await flush();
    await mgr.stopAll();

    const replies: import("@cadre/protocol").DaemonEventMsg[] = [];
    mgr.handle({ type: "session.list" }, { connectionId: "test", reply: (e) => replies.push(e) });
    const result = replies[0] as { type: string; sessions: unknown[] };
    expect(result.type).toBe("session.list.result");
    expect(result.sessions).toEqual([]);
  });
});

function scriptedAdapter(scripted: NormalizedEvent[], id = "scripted") {
  const adapter: AgentAdapter = {
    id,
    vendor: "claude",
    capabilities: { interactiveApprovals: true },
    async start() {
      const queue = new AsyncEventQueue<NormalizedEvent>();
      for (const e of scripted) queue.push(e);
      queue.close();
      return { events: queue, async send() {}, async respondPermission() {}, async stop() {} };
    },
  };
  return adapter;
}

describe("SessionManager list / attach / lifecycle", () => {
  it("emits session.lifecycle created then ended", async () => {
    const registry = new AdapterRegistry();
    registry.register(scriptedAdapter([{ kind: "assistant_text", data: { text: "hi" } }]));
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "2026-06-08T10:00:00Z" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "scripted" } }, { connectionId: "test", reply: () => {} });
    await flush();

    const lifecycles = events.filter((e) => e.type === "session.lifecycle");
    expect(lifecycles.map((e) => (e as { change: string }).change)).toEqual(["created", "ended"]);
  });

  it("session.list replies with the current summaries to the requester only", async () => {
    const registry = new AdapterRegistry();
    registry.register(scriptedAdapter([], "scripted"));
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "2026-06-08T10:00:00Z" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "scripted" } }, { connectionId: "test", reply: () => {} });
    await flush();

    const replies: DaemonEventMsg[] = [];
    mgr.handle({ type: "session.list" }, { connectionId: "test", reply: (e) => replies.push(e) });
    expect(replies).toHaveLength(1);
    const result = replies[0] as { type: string; sessions: Array<{ sessionId: string; vendor: string }> };
    expect(result.type).toBe("session.list.result");
    expect(result.sessions[0]).toMatchObject({ sessionId: "s-1", vendor: "claude", cwd: "/x", machineId: "m" });
  });

  it("session.attach replays buffered events to the requester only", async () => {
    const registry = new AdapterRegistry();
    registry.register(scriptedAdapter([{ kind: "assistant_text", data: { text: "hi" } }]));
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "2026-06-08T10:00:00Z" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "scripted" } }, { connectionId: "test", reply: () => {} });
    await flush();

    const replies: DaemonEventMsg[] = [];
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, { connectionId: "test", reply: (e) => replies.push(e) });
    const kinds = replies
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.event" }> => e.type === "session.event")
      .map((e) => e.event.kind);
    expect(kinds).toContain("assistant_text");
  });
});
