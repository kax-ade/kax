import { describe, it, expect, vi, beforeEach } from "vitest";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

function makeEngine() {
  // A *set* of handlers, not one slot: the controller and the filesystem client each subscribe,
  // and a single-slot fake would silently let the later one evict the earlier.
  const handlers = new Set<(e: any) => void>();
  return {
    // `true`, like the real engine, and not a bare `vi.fn()`. `project.add` checks the return value
    // -- `false` means the frame never left -- so `undefined` would reject every add in this file
    // instantly and the tests would be measuring the fake. Same trap `controller.models.test.ts`
    // documents at its own fake.
    // The parameter is declared, not just the return: `vi.fn(() => true)` infers a *zero-arg* mock,
    // which types `send.mock.calls[0]` as an empty tuple and fails every `calls[0][0]` below.
    send: vi.fn((_command: any) => true),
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

  it("addDaemonProject rejects at once when the frame never left", async () => {
    engine.send.mockReturnValue(false);
    // No transport, or no route to that machine under fan-out. Knowable now, so spending the full
    // ten-second deadline to report it leaves the user watching a dialog that has already failed --
    // which read as "selecting a folder does nothing". `askModels` has always checked this.
    await expect(controller.addDaemonProject("m1", "/p")).rejects.toThrow(/no connection/);
  });

  it("addDaemonProject rejects on the daemon's vcs refusal instead of waiting out its deadline", async () => {
    // No `requestId` on this one: `ProjectManager`'s own failures reply with a bare message, and the
    // only handle then is that the error arrived on this connection's own reply channel. The
    // correlated case is the test below.
    const p = controller.addDaemonProject("m1", "/p");
    const cmd = engine.send.mock.calls[0][0];
    expect(cmd.type).toBe("project.add");
    engine.emit({
      type: "session.event",
      sessionId: "vcs",
      seq: 0,
      ts: "t",
      event: { kind: "error", data: { message: "only the machine's owner can change its projects and worktrees" } },
    });
    await expect(p).rejects.toThrow(/only the machine's owner/);
  });

  it("a correlated vcs refusal rejects only the add it names", async () => {
    // The owner gate in `cadred` stamps the refused command's id onto the error, so a refusal for
    // one add must not cancel another that is still perfectly alive. Uncorrelated errors still clear
    // everything - there is nothing else to go on - which is the test above.
    const first = controller.addDaemonProject("m1", "/a");
    const second = controller.addDaemonProject("m1", "/b");
    const idA = engine.send.mock.calls[0][0].requestId;
    const idB = engine.send.mock.calls[1][0].requestId;
    expect(idA).not.toBe(idB);

    engine.emit({
      type: "session.event",
      sessionId: "vcs",
      seq: 0,
      ts: "t",
      requestId: idA,
      event: { kind: "error", data: { message: "only the machine's owner can change its projects and worktrees" } },
    });
    await expect(first).rejects.toThrow(/only the machine's owner/);

    // The survivor is still waiting, and still settles on its own lifecycle event.
    engine.emit({ type: "project.lifecycle", change: "added", project: { projectId: "pid-b", machineId: "m1", path: "/b", vcs: { kind: "none", config: {}, capabilities: { isolation: "none", review: "none" } }, name: "b", createdAt: "t", health: { state: "ok" } }, requestId: idB });
    await expect(second).resolves.toMatchObject({ projectId: "pid-b" });
  });

  /*
    The awaited remove an unfile is built on. `project.remove` carries no request id, so it settles on
    the broadcast `removed` for its project -- and not on anything earlier, because the next write
    (re-adding the folder with no parent) must not leave until the daemon has really let go of it.
  */
  it("removeDaemonProject sends project.remove and settles only on that project's removal", async () => {
    let settled = false;
    const p = controller.removeDaemonProject("pid").then(() => { settled = true; });
    const cmd = engine.send.mock.calls[0][0];
    expect(cmd).toEqual({ type: "project.remove", projectId: "pid" });

    const project = (projectId: string) => ({ projectId, machineId: "m1", path: "/p", vcs: { kind: "none", config: {}, capabilities: { isolation: "none", review: "none" } }, name: "p", createdAt: "t", health: { state: "ok" } });
    // Another project's removal, and this one's *promoted* sibling being re-announced, are not it.
    engine.emit({ type: "project.lifecycle", change: "removed", project: project("other") });
    engine.emit({ type: "project.lifecycle", change: "added", project: project("pid") });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    engine.emit({ type: "project.lifecycle", change: "removed", project: project("pid") });
    await p;
    expect(settled).toBe(true);
  });

  it("removeDaemonProject rejects at once when the frame never left", async () => {
    engine.send.mockReturnValue(false);
    await expect(controller.removeDaemonProject("pid")).rejects.toThrow(/no connection/);
  });

  it("removeDaemonProject rejects on an uncorrelated refusal, and not on a correlated one", async () => {
    const p = controller.removeDaemonProject("pid");
    let rejected: unknown;
    p.catch((err: unknown) => { rejected = err; });
    const refusal = (requestId?: string) => ({
      type: "session.event", sessionId: "vcs", seq: 0, ts: "t",
      ...(requestId === undefined ? {} : { requestId }),
      event: { kind: "error", data: { message: "only the machine's owner can change its projects and worktrees" } },
    });
    // An id names some other request -- an add, a worktree write -- and must not end this wait.
    engine.emit(refusal("cli-someone-else"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rejected).toBeUndefined();

    engine.emit(refusal());
    await expect(p).rejects.toThrow(/only the machine's owner/);
  });

  /*
    A rejected wait is what tells an unfile not to register the folder again, so a refusal that is
    somebody else's -- a merge conflict, another project's unknown id -- must not end it: the removal
    would land with nothing to follow it, and the folder would be forgotten. Found by review.
  */
  it("removeDaemonProject is not ended by a refusal that is about something else", async () => {
    const mine = controller.removeDaemonProject("pid");
    const theirs = controller.removeDaemonProject("gone");
    const outcomes: string[] = [];
    mine.then(() => outcomes.push("mine resolved"), () => outcomes.push("mine rejected"));
    theirs.then(() => outcomes.push("theirs resolved"), () => outcomes.push("theirs rejected"));
    const refusal = (message: string) => ({
      type: "session.event", sessionId: "vcs", seq: 0, ts: "t", event: { kind: "error", data: { message } },
    });

    engine.emit(refusal("merge conflict in src/app.ts"));
    engine.emit(refusal("unknown project gone"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(outcomes).toEqual(["theirs rejected"]);

    engine.emit({ type: "project.lifecycle", change: "removed", project: { projectId: "pid", machineId: "m1", path: "/p", vcs: { kind: "none", config: {}, capabilities: { isolation: "none", review: "none" } }, name: "p", createdAt: "t", health: { state: "ok" } } });
    await mine;
    expect(outcomes).toEqual(["theirs rejected", "mine resolved"]);
  });

  it("removeDaemonProject shares one answer, and one deadline, between two callers", async () => {
    vi.useFakeTimers();
    try {
      const first = controller.removeDaemonProject("pid");
      const second = controller.removeDaemonProject("pid");
      // One frame: a second remove would be refused as unknown once the first landed.
      expect(engine.send.mock.calls.filter(([cmd]) => cmd.type === "project.remove")).toHaveLength(1);
      const both = Promise.allSettled([first, second]);
      vi.advanceTimersByTime(10_000);
      const settled = await both;
      expect(settled.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
    } finally { vi.useRealTimers(); }
  });

  it("request ids stay distinct across controllers even on a frozen clock", async () => {
    // A `project.lifecycle` is a machine-wide *broadcast*, so `settleAdd` keys on an id two clients
    // must never both be waiting on. The id used to be clock + per-controller counter, so two
    // clients that started inside the same millisecond minted `cli-<same>-1` and each other's
    // broadcast settled both. The per-controller random tag is what makes that impossible.
    vi.useFakeTimers();
    try {
      const engineA = makeEngine();
      const engineB = makeEngine();
      const a = createController(createSessionStore(), engineA as any);
      const b = createController(createSessionStore(), engineB as any);
      void a.addDaemonProject("m1", "/p").catch(() => {});
      void b.addDaemonProject("m1", "/p").catch(() => {});
      const idA: string = engineA.send.mock.calls[0][0].requestId;
      const idB: string = engineB.send.mock.calls[0][0].requestId;
      expect(idA).not.toBe(idB);
    } finally { vi.useRealTimers(); }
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
