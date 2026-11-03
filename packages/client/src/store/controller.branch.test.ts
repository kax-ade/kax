import { describe, expect, it, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { BranchPendingError, createController } from "./controller.js";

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
    status: "running",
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
  it("exports a frozen snapshot without starting or changing any session", async () => {
    const { controller, engine, sent } = harness();
    const pending = controller.exportBranch({ sourceSessionId: "s-src", machineId: "m-1", vendor: "codex" });
    const exported = sent().find((command: any) => command.type === "session.branchExport");
    expect(sent().some((command: any) => command.type === "session.branch")).toBe(false);
    const seed = { text: "snapshot", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" };
    engine.emit({ type: "session.branchExport.result", requestId: exported.requestId, machineId: "m-1", sessionId: "s-src", seed });
    expect(await pending).toEqual(seed);
  });

  it("refuses virtual provider switching against a daemon that cannot defer input", async () => {
    const { controller, engine, sent } = harness();
    const pending = controller.exportBranch({ sourceSessionId: "s-src", machineId: "m-1", vendor: "codex", deferInput: true });
    const exported = sent().find((command: any) => command.type === "session.branchExport");
    engine.emit({ type: "session.branchExport.result", requestId: exported.requestId, machineId: "m-1", sessionId: "s-src",
      seed: { text: "snapshot", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" } });
    await expect(pending).rejects.toThrow("needs an update");
    expect(sent().some((command: any) => command.type === "session.branch")).toBe(false);
  });

  it("uses a supplied same-machine snapshot and defers focus until first-message acknowledgment", async () => {
    const { controller, engine, sent, store } = harness();
    const source = { ...summary("s-src", "m-1"), startedAt: "2026-10-07T01:00:00Z" };
    const seed = { text: "frozen", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" as const };
    store.getState().setForkDraft("fork:one", { source, seed, vendor: "codex", events: [], text: "continue",
      submittedText: "continue", clientMsgId: "input-1", requestId: "fork-request", contextId: store.getState().active.contextId });
    const pending = controller.branchSession({ sourceSessionId: "s-src", machineId: "m-1", vendor: "codex",
      seed, followUp: "continue", requestId: "fork-request", focus: false });
    expect(sent().find((command: any) => command.type === "session.branch")).toMatchObject({ seed });
    expect(sent().some((command: any) => command.type === "session.branchExport")).toBe(false);
    engine.emit({ type: "session.lifecycle", sessionId: "s-target", requestId: "fork-request", change: "created", summary: summary("s-target", "m-1") });
    expect(await pending).toBe("s-target");
    expect(store.getState().forkDrafts["fork:one"]?.sessionId).toBe("s-target");
    expect(store.getState().activeSessionId).not.toBe("s-target");
    engine.emit({ type: "session.event", sessionId: "s-target", seq: 1, ts: "2026-10-07T01:00:00Z", requestId: "input-1",
      event: { kind: "error", data: { message: "Delivery failed" } } });
    expect(store.getState().forkDrafts["fork:one"]).toMatchObject({ sessionId: "s-target", text: "continue", error: "Delivery failed" });
    store.getState().setForkDraft("fork:one", { ...store.getState().forkDrafts["fork:one"]!, submittedText: "continue", clientMsgId: "input-2" });
    engine.emit({ type: "session.event", sessionId: "s-target", seq: 2, ts: "2026-10-07T01:00:01Z",
      event: { kind: "user_message", data: { text: "continue" } } });
    expect(store.getState().forkDrafts["fork:one"]).toBeDefined();
    engine.emit({ type: "session.inputAccepted", sessionId: "s-target", clientMsgId: "input-2" });
    expect(store.getState().forkDrafts["fork:one"]).toBeUndefined();
    expect(store.getState().activeSessionId).toBe("s-target");
  });

  it("keeps a late creation answer after timeout instead of permitting another spawn", async () => {
    const { controller, engine, store } = harness({ branchTimeoutMs: 5 });
    const source = { ...summary("s-src", "m-1"), startedAt: "2026-10-07T01:00:00Z" };
    const seed = { text: "frozen", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" as const };
    store.getState().setForkDraft("fork:late", { source, seed, vendor: "codex", events: [], text: "continue",
      requestId: "late-request", contextId: store.getState().active.contextId });
    await expect(controller.branchSession({ sourceSessionId: "s-src", machineId: "m-1", vendor: "codex",
      seed, requestId: "late-request", focus: false })).rejects.toBeInstanceOf(BranchPendingError);
    engine.emit({ type: "session.lifecycle", sessionId: "s-late", requestId: "late-request", change: "created", summary: summary("s-late", "m-1") });
    expect(store.getState().forkDrafts["fork:late"]?.sessionId).toBe("s-late");
  });

  it("recovers a fork from the roster after reconnecting without starting another session", () => {
    const { engine, store, sent } = harness();
    const source = { ...summary("s-src", "m-1"), startedAt: "2026-10-07T01:00:00Z" };
    store.getState().setForkDraft("fork:recover", { contextId: store.getState().active.contextId, source,
      vendor: "codex", seed: { text: "frozen", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" },
      events: [], text: "keep", requestId: "recover-request", uncertain: true });
    engine.emit({ type: "session.list.result", sessions: [{ ...summary("s-target", "m-1"),
      branchedFrom: { requestId: "recover-request" } }] });
    expect(store.getState().forkDrafts["fork:recover"]).toMatchObject({ sessionId: "s-target", text: "keep", uncertain: true });
    expect(sent().some((command: any) => command.type === "session.branch")).toBe(false);
  });

  it("keeps the persisted draft when logging the input is followed by rejection", () => {
    const { controller, engine, store, sent } = harness();
    store.getState().setForkDraft("fork:rejected", { contextId: store.getState().active.contextId,
      source: { ...summary("s-src", "m-1"), startedAt: "2026-10-07T01:00:00Z" },
      vendor: "codex", seed: { text: "frozen", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" },
      events: [], sessionId: "s-target", text: "keep", submittedText: "keep" });
    controller.sendInput("s-target", "keep");
    const input = sent().find((command: any) => command.type === "session.input");
    expect(input.queueWhenBusy).toBe(false);
    engine.emit({ type: "session.event", sessionId: "s-target", seq: -1, ts: "2026-10-07T01:00:00Z", requestId: "another-client",
      event: { kind: "error", data: { message: "Unrelated failure" } } });
    expect(store.getState().forkDrafts["fork:rejected"]?.submittedText).toBe("keep");
    engine.emit({ type: "session.event", sessionId: "s-target", seq: 1, ts: "2026-10-07T01:00:00Z", event: { kind: "user_message", data: { text: "keep" } } });
    expect(store.getState().forkDrafts["fork:rejected"]?.submittedText).toBe("keep");
    engine.emit({ type: "session.event", sessionId: "s-target", seq: -1, ts: "2026-10-07T01:00:00Z", requestId: input.clientMsgId,
      event: { kind: "error", data: { message: "Rejected" } } });
    expect(store.getState().forkDrafts["fork:rejected"]?.text).toBe("keep");
    expect(createSessionStore().getState().forkDrafts["fork:rejected"]?.text).toBe("keep");
  });

  it("keeps an accepted draft uncertain when durable recovery could not be saved", () => {
    const { controller, engine, store, sent } = harness();
    store.getState().setForkDraft("fork:uncertain", { contextId: store.getState().active.contextId,
      source: { ...summary("s-src", "m-1"), startedAt: "2026-10-07T01:00:00Z" },
      vendor: "codex", seed: { text: "frozen", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" },
      events: [], sessionId: "s-target", text: "keep", submittedText: "keep" });
    controller.sendInput("s-target", "keep");
    const input = sent().find((command: any) => command.type === "session.input");
    engine.emit({ type: "session.inputAccepted", sessionId: "s-target", clientMsgId: input.clientMsgId, recoverySaved: false });
    expect(store.getState().forkDrafts["fork:uncertain"]).toMatchObject({ text: "keep", uncertain: true });
    expect(store.getState().forkDrafts["fork:uncertain"]?.submittedText).toBeUndefined();
  });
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

describe("provider switch capability", () => {
  it("never sends a provider switch to an older daemon", async () => {
    const { controller, engine, sent } = harness();
    const pending = controller.branchSession({ sourceSessionId: "s-src", machineId: "m-1", vendor: "codex", providerSwitch: true, deferInput: true });
    const request = sent().find((c: any) => c.type === "session.branchExport");
    engine.emit({ type: "session.branchExport.result", requestId: request.requestId, machineId: "m-1", sessionId: "s-src",
      deferInputSupported: true, seed: { text: "latest", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" } });
    await expect(pending).rejects.toThrow("needs an update");
    expect(sent().some((c: any) => c.type === "session.branch")).toBe(false);
  });
  it("negotiates the provider switch and lets the daemon read fresh history", async () => {
    const { controller, engine, sent } = harness();
    const pending = controller.branchSession({ sourceSessionId: "s-src", machineId: "m-1", vendor: "codex", providerSwitch: true, deferInput: true });
    const request = sent().find((c: any) => c.type === "session.branchExport");
    engine.emit({ type: "session.branchExport.result", requestId: request.requestId, machineId: "m-1", sessionId: "s-src",
      deferInputSupported: true, providerSwitchSupported: true,
      seed: { text: "probe snapshot must not be sent", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" } });
    await flush();
    const branch = sent().find((c: any) => c.type === "session.branch");
    expect(branch).toMatchObject({ providerSwitch: true, deferInput: true });
    expect(branch.seed).toBeUndefined();
    engine.emit({ type: "session.lifecycle", sessionId: "s-new", requestId: branch.requestId, change: "created", summary: summary("s-new", "m-1") });
    expect(await pending).toBe("s-new");
  });
});
