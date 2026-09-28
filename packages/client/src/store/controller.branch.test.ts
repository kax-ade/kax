import { describe, expect, it, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

/**
 * `branchSession` (#1027): "Branch in new chat" from the controller's side — what goes on the wire,
 * and how the answer comes back. The harness is `controller.history.test.ts`'s, for its reason: a
 * bare `vi.fn()` send returns `undefined`, which reads as "never left".
 */
function makeEngine() {
  const handlers = new Set<(e: any) => void>();
  return {
    send: vi.fn(() => true),
    onEvent(fn: any) {
      handlers.add(fn);
      return () => handlers.delete(fn);
    },
    sendBinary: vi.fn(() => false),
    onBinary: vi.fn(() => () => {}),
    canReceiveBinary: () => true,
    connect: vi.fn(),
    connectWith: vi.fn(),
    disconnect: vi.fn(),
    transportInfo: () => undefined,
    status: () => "connected" as const,
    emit(e: any) {
      for (const fn of [...handlers]) fn(e);
    },
  };
}

function summary(sessionId: string, machineId: string) {
  return {
    sessionId,
    machineId,
    vendor: "claude",
    adapterId: "claude",
    cwd: "/repo",
    name: "repo",
    state: "alive",
    status: "idle",
    lastSeq: 0,
    createdAt: "2026-09-28T10:00:00.000Z",
    modifiedAt: "2026-09-28T10:00:00.000Z",
  } as any;
}

function harness(options: { branchTimeoutMs?: number } = {}) {
  const engine = makeEngine();
  const store = createSessionStore();
  const controller = createController(store, engine as any, options);
  store.getState().applyEvent({ type: "session.list.result", sessions: [summary("s-src", "m-1")] } as any);
  const sent = () => engine.send.mock.calls.map((call) => (call as unknown as any[])[0]);
  return { engine, controller, sent, store };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("controller branchSession (#1027)", () => {
  it("asks the source's own machine, and resolves with the session its created names", async () => {
    const { controller, engine, sent } = harness();
    const done = controller.branchSession({
      sourceSessionId: "s-src",
      at: { space: "live", seq: 7, side: "assistant" },
      vendor: "codex",
      model: "gpt-x",
      machineId: "m-1",
      followUp: "go on",
    });
    await flush();
    const branch = sent().find((c: any) => c.type === "session.branch");
    expect(branch).toMatchObject({
      machineId: "m-1",
      sourceSessionId: "s-src",
      at: { space: "live", seq: 7, side: "assistant" },
      vendor: "codex",
      model: "gpt-x",
      followUp: "go on",
    });
    // Same machine: no folder (the source's), no seed, no export.
    expect(branch.cwd).toBeUndefined();
    expect(branch.seed).toBeUndefined();
    expect(sent().some((c: any) => c.type === "session.branchExport")).toBe(false);
    engine.emit({
      type: "session.lifecycle",
      sessionId: "s-new",
      change: "created",
      requestId: branch.requestId,
      summary: summary("s-new", "m-1"),
    });
    await expect(done).resolves.toBe("s-new");
    // The new chat is opened, as a spawn's is.
    expect(sent().some((c: any) => c.type === "session.attach" && c.sessionId === "s-new")).toBe(true);
  });

  it("carries the conversation to another machine as the source machine rendered it", async () => {
    const { controller, engine, sent } = harness();
    const done = controller.branchSession({
      sourceSessionId: "s-src",
      vendor: "claude",
      machineId: "m-2",
      cwd: "/elsewhere",
    });
    await flush();
    const exported = sent().find((c: any) => c.type === "session.branchExport");
    expect(exported).toMatchObject({ machineId: "m-1", sessionId: "s-src", vendor: "claude" });
    expect(sent().some((c: any) => c.type === "session.branch")).toBe(false);
    const seed = { text: "<cadre-branched-conversation>…", turns: 3, omittedTurns: 0, truncated: false, sourceVendor: "claude" };
    engine.emit({ type: "session.branchExport.result", machineId: "m-1", requestId: exported.requestId, sessionId: "s-src", seed });
    await flush();
    const branch = sent().find((c: any) => c.type === "session.branch");
    expect(branch).toMatchObject({ machineId: "m-2", sourceMachineId: "m-1", cwd: "/elsewhere", seed });
    engine.emit({ type: "session.lifecycle", sessionId: "s-b", change: "created", requestId: branch.requestId, summary: summary("s-b", "m-2") });
    await expect(done).resolves.toBe("s-b");
  });

  it("rejects with the source machine's refusal and never asks the target", async () => {
    const { controller, engine, sent } = harness();
    const done = controller.branchSession({ sourceSessionId: "s-src", vendor: "claude", machineId: "m-2", cwd: "/x" });
    await flush();
    const exported = sent().find((c: any) => c.type === "session.branchExport");
    engine.emit({
      type: "session.branchExport.result",
      machineId: "m-1",
      requestId: exported.requestId,
      sessionId: "s-src",
      error: "this machine is not shared with you, so you cannot read its sessions",
    });
    await expect(done).rejects.toThrow("not shared with you");
    expect(sent().some((c: any) => c.type === "session.branch")).toBe(false);
  });

  it("answers a refused branch in its own promise, not in the spawn banner", async () => {
    const { controller, engine, sent, store } = harness();
    const done = controller.branchSession({ sourceSessionId: "s-src", vendor: "claude", machineId: "m-1" });
    await flush();
    const branch = sent().find((c: any) => c.type === "session.branch");
    engine.emit({
      type: "session.event",
      sessionId: `branch:${branch.requestId}`,
      seq: -1,
      ts: "2026-09-28T10:00:00.000Z",
      requestId: branch.requestId,
      event: { kind: "error", data: { message: "observer role is read-only" } },
    });
    await expect(done).rejects.toThrow("observer role is read-only");
    expect(store.getState().spawnFailure).toBeUndefined();
  });

  it("a branch that timed out leaves nothing for a late answer to be read against", async () => {
    const { controller, engine, sent, store } = harness({ branchTimeoutMs: 20 });
    const done = controller.branchSession({ sourceSessionId: "s-src", vendor: "claude", machineId: "m-1" });
    await flush();
    const branch = sent().find((c: any) => c.type === "session.branch");
    await expect(done).rejects.toThrow("did not answer");
    engine.emit({
      type: "session.event",
      sessionId: `branch:${branch.requestId}`,
      seq: -1,
      ts: "2026-09-28T10:00:00.000Z",
      requestId: branch.requestId,
      event: { kind: "error", data: { message: "late" } },
    });
    // Not ours any more, and certainly not a spawn's: no banner.
    expect(store.getState().spawnFailure).toBeUndefined();
  });

  it("a concurrent spawn neither takes the branch's new chat nor loses its own", async () => {
    const { controller, engine, sent } = harness();
    controller.spawnTo({ kind: "project", cwd: "/repo" } as any, "claude", {}, "m-1");
    const spawn = sent().find((c: any) => c.type === "session.spawn");
    const done = controller.branchSession({ sourceSessionId: "s-src", vendor: "claude", machineId: "m-1" });
    await flush();
    const branch = sent().find((c: any) => c.type === "session.branch");
    // The branch lands first: it opens its own chat and leaves the spawn's focus armed.
    engine.emit({ type: "session.lifecycle", sessionId: "s-b", change: "created", requestId: branch.requestId, summary: summary("s-b", "m-1") });
    await expect(done).resolves.toBe("s-b");
    engine.emit({ type: "session.lifecycle", sessionId: "s-s", change: "created", requestId: spawn.requestId, summary: summary("s-s", "m-1") });
    const attached = sent().filter((c: any) => c.type === "session.attach").map((c: any) => c.sessionId);
    expect(attached).toContain("s-b");
    expect(attached).toContain("s-s");
  });
});
