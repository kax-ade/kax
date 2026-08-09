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

  // A mirror's events are stamped when the tailer *reads* the line, so replaying a week-old
  // transcript on first attach must not re-date the session to "just now". Only the file's mtime,
  // which discovery feeds through markModified(), may move it.
  it("keeps a mirror's modifiedAt on the file mtime, not on the clock its replayed events carry", async () => {
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "2026-06-15T12:00:00.000Z" });
    const queue = new AsyncEventQueue<NormalizedEvent>();
    mgr.registerDeferredMirror({
      sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/x",
      modifiedAt: "2026-06-08T09:00:00.000Z",
      factory: async () => ({
        events: queue,
        async send() { throw new Error("read-only"); },
        async respondPermission() { throw new Error("read-only"); },
        async stop() { queue.close(); },
      }),
    });
    const summary = () => mgr.listSessionSummaries().find((s) => s.sessionId === "m-1");
    expect(summary()?.modifiedAt).toBe("2026-06-08T09:00:00.000Z");

    mgr.handle({ type: "session.attach", sessionId: "m-1", fromSeq: 0 }, { connectionId: "c1", reply: () => {} });
    await flush();
    queue.push({ kind: "transcript_line", data: { line: "replayed" } });
    await flush();

    expect(summary()?.lastSeq).toBeGreaterThanOrEqual(0);
    expect(summary()?.modifiedAt).toBe("2026-06-08T09:00:00.000Z");

    // The file itself moving is the one thing that does re-date it.
    mgr.markModified("m-1", "2026-06-15T11:59:00.000Z");
    expect(summary()?.modifiedAt).toBe("2026-06-15T11:59:00.000Z");
    // ...and never backwards, so a stat racing a newer one cannot undo it.
    mgr.markModified("m-1", "2026-06-10T00:00:00.000Z");
    expect(summary()?.modifiedAt).toBe("2026-06-15T11:59:00.000Z");
    await mgr.stopAll();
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

function recordingAdapter(
  id: string,
  vendor: "claude" | "codex" = "claude",
  vendorSessionId?: string,
) {
  const starts: Array<Record<string, unknown> | undefined> = [];
  const adapter: AgentAdapter = {
    id, vendor, capabilities: { interactiveApprovals: true },
    async start(opts) {
      starts.push(opts.args);
      const queue = new AsyncEventQueue<NormalizedEvent>();
      queue.close();
      return { events: queue, async send() {}, async respondPermission() {}, async stop() {}, vendorSessionId };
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

describe("SessionManager claims vendor-native ids", () => {
  it("claims an app-managed session's vendorSessionId so discovery can skip it", async () => {
    const { adapter } = recordingAdapter("codex-app-server", "codex", "ULID-1");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "app-1", now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "codex", cwd: "/x", args: {} });
    await flush();
    expect(mgr.isClaimed("ULID-1")).toBe(true);   // the codex thread id, not our sessionId
    expect(mgr.isClaimed("app-1")).toBe(true);     // our app-managed id (existing behavior)
  });

  it("evicts a bogus mirror when an app-managed session claims its native id", async () => {
    const { adapter } = recordingAdapter("codex-app-server", "codex", "ULID-RACE"); // app-managed reports this vendorSessionId
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `app-${++n}`, now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    // discovery adopted our own fresh session as a human-started mirror under the ULID (race lost)
    mgr.adopt({ sessionId: "ULID-RACE", machineId: "local", vendor: "codex", cwd: "/x", agent: readOnlyAgent() });
    await flush();
    expect(mgr.listSessions()).toContain("ULID-RACE");
    events.length = 0;
    // now the app-managed spawn completes and claims the same native id
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "codex", cwd: "/x", args: {} });
    await flush();
    // bogus mirror evicted
    expect(mgr.listSessions()).not.toContain("ULID-RACE");
    expect(events.some((e) => e.type === "session.lifecycle" && e.change === "ended" && e.sessionId === "ULID-RACE")).toBe(true);
    expect(mgr.isClaimed("ULID-RACE")).toBe(true);
  });
});

describe("SessionManager takeover", () => {
  it("forks a human-started mirror into a writable app-managed session", async () => {
    const { adapter: claude, starts } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(claude);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `gen-${++n}`, now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));

    mgr.adopt({ sessionId: "human-9", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent(), resumeId: "human-9" });
    await flush();
    events.length = 0;

    mgr.handle({ type: "session.takeover", sessionId: "human-9", userId: "u", clientMsgId: "c" });
    await flush();

    const changes = events
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> => e.type === "session.lifecycle")
      .map((e) => `${e.change}:${e.summary.class}`);
    expect(changes).toContain("ended:human-started");
    expect(changes).toContain("created:app-managed");
    expect(starts.at(-1)).toMatchObject({ resume: "human-9", forkSession: true, sessionId: "gen-1" });
    expect(mgr.isClaimed("human-9")).toBe(true);
  });

  it("forks a mirror whose tailer was never materialised", async () => {
    const { adapter: claude, starts } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(claude);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `gen-${++n}`, now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));

    mgr.registerDeferredMirror({
      sessionId: "human-lazy", machineId: "local", vendor: "claude", cwd: "/x", resumeId: "human-lazy",
      factory: async () => { throw new Error("takeover must not materialise the mirror"); },
    });
    await flush();
    events.length = 0;

    mgr.handle({ type: "session.takeover", sessionId: "human-lazy", userId: "u", clientMsgId: "c" });
    await flush();

    const changes = events
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> => e.type === "session.lifecycle")
      .map((e) => `${e.change}:${e.summary.class}`);
    expect(changes).toContain("ended:human-started");
    expect(changes).toContain("created:app-managed");
    expect(starts.at(-1)).toMatchObject({ resume: "human-lazy", forkSession: true, sessionId: "gen-1" });
    expect(mgr.isClaimed("human-lazy")).toBe(true);
    // The retired mirror leaves no phantom summary behind.
    expect(mgr.listSessionSummaries().map((s) => s.sessionId)).toEqual(["gen-1"]);
  });

  it("ignores a concurrent duplicate takeover (only forks once)", async () => {
    const { adapter: claude, starts } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(claude);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `gen-${++n}`, now: () => "T" });
    mgr.adopt({ sessionId: "human-2", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent(), resumeId: "human-2" });
    await flush();
    // fire two takeovers back-to-back (synchronous dispatch, before awaits resolve)
    mgr.handle({ type: "session.takeover", sessionId: "human-2", userId: "u", clientMsgId: "c1" });
    mgr.handle({ type: "session.takeover", sessionId: "human-2", userId: "u", clientMsgId: "c2" });
    await flush();
    const forks = starts.filter((a) => a && (a as Record<string, unknown>).forkSession === true);
    expect(forks).toHaveLength(1);
  });

  it("rejects takeover on an app-managed session", async () => {
    const { adapter } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "a-1", now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} });
    await flush();
    events.length = 0;
    mgr.handle({ type: "session.takeover", sessionId: "a-1", userId: "u", clientMsgId: "c" });
    await flush();
    const err = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
        e.type === "session.event" && e.event.kind === "error",
    );
    expect(err?.event.data).toMatchObject({ message: expect.stringContaining("not a read-only mirror") });
  });
});

describe("SessionManager codex takeover", () => {
  it("resumes a human-started codex mirror via resumeThreadId (no fork)", async () => {
    const { adapter, starts } = recordingAdapter("codex-app-server", "codex", "ULID-9");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `gen-${++n}`, now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.adopt({ sessionId: "ULID-9", machineId: "local", vendor: "codex", cwd: "/x", agent: readOnlyAgent(), resumeId: "ULID-9" });
    await flush();
    events.length = 0;
    mgr.handle({ type: "session.takeover", sessionId: "ULID-9", userId: "u", clientMsgId: "c" });
    await flush();
    const changes = events
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> => e.type === "session.lifecycle")
      .map((e) => `${e.change}:${e.summary.class}`);
    expect(changes).toContain("ended:human-started");
    expect(changes).toContain("created:app-managed");
    expect(starts.at(-1)).toEqual({ resumeThreadId: "ULID-9" });   // NO forkSession/resume/sessionId
    expect(mgr.isClaimed("ULID-9")).toBe(true);
  });
});
