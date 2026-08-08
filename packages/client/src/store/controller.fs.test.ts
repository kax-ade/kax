import { describe, it, expect, vi, beforeEach } from "vitest";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

function makeEngine() {
  // A *set* of handlers, not one slot: the controller and the filesystem client each subscribe,
  // and a single-slot fake would silently let the later one evict the earlier.
  const handlers = new Set<(e: any) => void>();
  return {
    send: vi.fn(),
    onEvent(fn: any) { handlers.add(fn); return () => handlers.delete(fn); },
    sendBinary: vi.fn(() => false),
    onBinary: vi.fn(() => () => {}),
    canReceiveBinary: () => true,
    connect: vi.fn(),
    connectWith: vi.fn(),
    disconnect: vi.fn(),
    transportInfo: () => undefined,
    status: () => "connected" as const,
    emit(e: any) { for (const fn of [...handlers]) fn(e); },
  };
}

describe("controller fs.* correlator", () => {
  let engine: ReturnType<typeof makeEngine>;
  let controller: ReturnType<typeof createController>;
  beforeEach(() => {
    const store = createSessionStore();
    engine = makeEngine();
    controller = createController(store, engine as any);
  });

  it("browseDir sends fs.listDir and resolves on the matching result", async () => {
    const p = controller.browseDir("m1", "/tmp");
    const cmd = engine.send.mock.calls[0][0];
    expect(cmd.type).toBe("fs.listDir");
    expect(cmd.machineId).toBe("m1");
    const requestId = cmd.requestId;
    engine.emit({ type: "fs.listDir.result", requestId, machineId: "m1", path: "/tmp", parent: "/", entries: [] });
    await expect(p).resolves.toMatchObject({ path: "/tmp", entries: [] });
  });

  it("browseRoots sends fs.roots and resolves on the matching result", async () => {
    const p = controller.browseRoots("m1");
    const cmd = engine.send.mock.calls[0][0];
    expect(cmd.type).toBe("fs.roots");
    engine.emit({ type: "fs.roots.result", requestId: cmd.requestId, machineId: "m1", home: "/h", roots: [{ name: "/", path: "/" }], separator: "/" });
    await expect(p).resolves.toMatchObject({ home: "/h" });
  });

  it("rejects with error string when result carries error", async () => {
    const p = controller.browseDir("m1", "/nope");
    const cmd = engine.send.mock.calls[0][0];
    engine.emit({ type: "fs.listDir.result", requestId: cmd.requestId, machineId: "m1", path: "/nope", parent: null, entries: [], error: "ENOENT no such" });
    await expect(p).rejects.toThrow(/ENOENT/);
  });

  it("addDaemonProject sends project.add with a requestId and resolves on matching project.lifecycle", async () => {
    const p = controller.addDaemonProject("m1", "/p");
    const cmd = engine.send.mock.calls[0][0];
    expect(cmd.type).toBe("project.add");
    expect(cmd.machineId).toBe("m1");
    expect(typeof cmd.requestId).toBe("string");
    engine.emit({ type: "project.lifecycle", change: "added", project: { projectId: "pid", machineId: "m1", path: "/p", vcs: { kind: "none", config: {}, capabilities: { isolation: "none", review: "none" } }, name: "p", createdAt: "t", health: { state: "ok" } }, requestId: cmd.requestId });
    await expect(p).resolves.toMatchObject({ projectId: "pid" });
  });

  it("two controllers on one engine cannot settle each other's requests", async () => {
    // The correlator's ids used to restart at `cli-fs-1` per controller, and nothing disposed the
    // old one, so the *first* request of a second controller carried an id the first was still
    // waiting on - and whichever reply came back settled both.
    const store = createSessionStore();
    const shared = makeEngine();
    const first = createController(store, shared as any);
    const second = createController(createSessionStore(), shared as any);

    const a = first.browseDir("m1", "/a");
    const b = second.browseDir("m1", "/b");
    const idA = shared.send.mock.calls[0][0].requestId;
    const idB = shared.send.mock.calls[1][0].requestId;
    expect(idA).not.toBe(idB);

    shared.emit({ type: "fs.listDir.result", requestId: idB, machineId: "m1", path: "/b", parent: null, entries: [] });
    await expect(b).resolves.toMatchObject({ path: "/b" });
    shared.emit({ type: "fs.listDir.result", requestId: idA, machineId: "m1", path: "/a", parent: null, entries: [] });
    await expect(a).resolves.toMatchObject({ path: "/a" });

    // And a disposed controller lets go of the engine: its correlator stops listening.
    first.dispose?.();
    expect(() =>
      shared.emit({ type: "fs.listDir.result", requestId: idA, machineId: "m1", path: "/a", parent: null, entries: [] }),
    ).not.toThrow();
  });

  it("times out after the configured window", async () => {
    vi.useFakeTimers();
    try {
      const store = createSessionStore();
      const engine = makeEngine();
      const c = createController(store, engine as any, { fsTimeoutMs: 50 });
      const p = c.browseDir("m1", "/tmp");
      vi.advanceTimersByTime(100);
      await expect(p).rejects.toThrow(/timed out/i);
    } finally { vi.useRealTimers(); }
  });
});
