import { afterEach, describe, expect, it, vi } from "vitest";
import type { BranchPoint, SessionRewindResultMsg, SessionSummary } from "@cadre/protocol";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";
import { durableForkDrafts, loadForkDrafts } from "./forkDrafts.js";

const source: SessionSummary = { sessionId: "source", machineId: "m", vendor: "claude", cwd: "/repo", name: "Original",
  tracked: true, state: "alive", status: "running", lastSeq: 1, startedAt: "2026-11-06T00:00:00Z" };
const at: BranchPoint = { space: "history", seq: 42, side: "user" };
const recovery = { at, seed: { text: "prior context", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" as const },
  prompt: { text: "prompt", attachments: [{ mediaType: "image/png", base64: "aGVsbG8=" }] },
  followUps: [{ text: "later", attachments: [], name: "Other author" }], files: "unavailable" as const, retainedQueueCount: 0 };
function harness() {
  const handlers = new Set<(event: any) => void>();
  const engine = { send: vi.fn(() => true), sendBinary: vi.fn(() => false), onBinary: vi.fn(() => () => {}), canReceiveBinary: () => true,
    connect: vi.fn(), connectWith: vi.fn(), disconnect: vi.fn(), transportInfo: () => undefined, status: () => "connected" as const,
    onEvent(fn: (event: any) => void) { handlers.add(fn); return () => handlers.delete(fn); },
    emit(event: any) { for (const handler of handlers) handler(event); } };
  const store = createSessionStore(); const controller = createController(store, engine as any, { branchTimeoutMs: 20 });
  store.getState().applyEvent({ type: "session.list.result", sessions: [source] });
  return { engine, store, controller };
}
const result = (overrides: Partial<SessionRewindResultMsg> = {}): SessionRewindResultMsg => ({ type: "session.rewind.result", action: "preview",
  machineId: "m", sessionId: "source", requestId: "operation", outcome: "preview", version: "v1", recovery, ...overrides });

afterEach(() => { localStorage.clear(); vi.useRealTimers(); });
describe("durable rewind correlation", () => {
  it("identifies the exact recovered input in a transport delivery failure", () => {
    const { store, engine, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "prompt", submittedText: "prompt", events: [], rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    engine.send.mockReturnValue(false);
    controller.sendInput("target", "prompt");
    const id = store.getState().forkDrafts["fork:rewind"]?.clientMsgId;
    expect(id).toBeTypeOf("string");
    expect(store.getState().sendFailures.get("target")).toMatchObject({ clientMsgId: id });
    controller.dispose?.();
  });
  it("settles the old input while an explicit possible resend is being prepared", () => {
    const { store, engine, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "prompt", clientMsgId: "old-input", events: [], rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    engine.emit({ type: "session.inputAccepted", sessionId: "target", clientMsgId: "old-input" });
    expect(store.getState().forkDrafts["fork:rewind"]).toMatchObject({ text: "later", clientMsgId: undefined, rewind: { inputIndex: 1 } });
    controller.dispose?.();
  });
  it("retains an accepted cursor until recovery hydration can derive its next prompt", () => {
    const { store, engine, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "prompt", uncertain: true, clientMsgId: "old-input", events: [], rewind: { requestId: "operation", at, inputIndex: 0 } });
    engine.emit({ type: "session.inputAccepted", sessionId: "target", clientMsgId: "old-input" });
    expect(store.getState().forkDrafts["fork:rewind"]).toMatchObject({ text: "prompt", uncertain: undefined,
      rewind: { inputIndex: 0, acceptedInput: true } });
    controller.dispose?.();
  });
  it("unlocks pending recovered input into reconciliation when leaving a workspace", async () => {
    const { store, controller, engine } = harness();
    store.getState().applyEvent({ type: "session.lifecycle", change: "created", sessionId: "target", summary: { ...source, sessionId: "target" } });
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "prompt", submittedText: "prompt", events: [], rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    controller.sendInput("target", "prompt");
    await controller.disconnect();
    store.setState({ active: { contextId: "other" } });
    expect(store.getState().forkDrafts["fork:rewind"]).toMatchObject({ submittedText: undefined, uncertain: true, rewind: { inputIndex: 0 } });
    expect(engine.send.mock.calls.map(([value]: any) => value).filter((value) => value.type === "session.input")).toHaveLength(1);
    controller.dispose?.();
  });
  it.each(["session.lifecycle", "session.list.result"])("late %s discovery keeps a deferred continuation input unsent", (type) => {
    const { store, engine, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      requestId: "pending-branch", text: "prompt", uncertain: true, events: [], rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    const summary = { ...source, sessionId: "target", branchedFrom: { machineId: "m", sessionId: "source", vendor: "claude",
      requestId: "pending-branch", method: "fork" } };
    engine.emit(type === "session.lifecycle" ? { type, sessionId: "target", change: "created", requestId: "pending-branch", summary }
      : { type, sessions: [summary] });
    expect(store.getState().forkDrafts["fork:rewind"]).toMatchObject({ sessionId: "target", uncertain: undefined, rewind: { inputIndex: 0 } });
    expect(engine.send.mock.calls.map(([value]: any) => value).filter((value) => value.type === "session.input")).toHaveLength(0);
    controller.dispose?.();
  });
  it("accepts a correlated late acknowledgement after reconnect without another send", async () => {
    const { store, engine, controller } = harness();
    store.getState().applyEvent({ type: "session.lifecycle", change: "created", sessionId: "target", summary: { ...source, sessionId: "target" } });
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "prompt", submittedText: "prompt", events: [], rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    controller.sendInput("target", "prompt");
    const command = engine.send.mock.calls.map(([value]: any) => value).find((value) => value.type === "session.input");
    await controller.disconnect();
    engine.emit({ type: "session.inputAccepted", sessionId: "target", clientMsgId: command.clientMsgId });
    expect(store.getState().forkDrafts["fork:rewind"]).toMatchObject({ text: "later", uncertain: undefined, submittedText: undefined, rewind: { inputIndex: 1 } });
    controller.dispose?.();
  });
  it("does not let a duplicate branch creation erase a pending recovered send", () => {
    const { store, engine, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", requestId: "pending-branch", text: "prompt", submittedText: "prompt", events: [],
      rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    engine.emit({ type: "session.lifecycle", sessionId: "target", change: "created", requestId: "pending-branch", summary: { ...source, sessionId: "target" } });
    expect(store.getState().forkDrafts["fork:rewind"]?.submittedText).toBe("prompt");
    controller.dispose?.();
  });
  it("recovers through the saved machine when the original source is absent from the roster", async () => {
    const { engine, store, controller } = harness(); store.setState({ sessions: new Map() });
    const pending = controller.rewindSession({ sessionId: "source", machineId: "m", requestId: "operation", action: "apply", at });
    engine.emit(result({ action: "apply", outcome: "applied" }));
    expect((await pending).recovery).toEqual(recovery);
    expect(engine.send).toHaveBeenCalledWith(expect.objectContaining({ machineId: "m", sessionId: "source" }));
    const branching = controller.branchSession({ sourceSessionId: "source", machineId: "m", vendor: "claude",
      rewindRequestId: "operation", deferInput: true, requestId: "continue-recovered", focus: false });
    engine.emit({ type: "session.lifecycle", sessionId: "target", change: "created", requestId: "continue-recovered",
      summary: { ...source, sessionId: "target" } });
    expect(await branching).toBe("target");
  });
  it("ignores wrong machine, session and action replies before accepting the exact preview", async () => {
    const { engine, controller } = harness(); let settled = false;
    const pending = controller.rewindSession({ sessionId: "source", requestId: "operation", action: "preview", at });
    void pending.then(() => { settled = true; });
    engine.emit(result({ machineId: "other" })); engine.emit(result({ sessionId: "other" })); engine.emit(result({ action: "apply", outcome: "applied" }));
    await Promise.resolve(); expect(settled).toBe(false);
    engine.emit(result()); expect((await pending).version).toBe("v1");
    expect(engine.send).toHaveBeenCalledWith({ type: "session.rewind", machineId: "m", sessionId: "source", requestId: "operation", action: "preview", at });
    expect(engine.send.mock.calls.some(([command]: any) => command.type === "session.branch" || command.type === "session.input")).toBe(false);
  });
  it("preserves one operation ID across preview/apply and reports a suspended failure", async () => {
    const { engine, controller } = harness();
    const preview = controller.rewindSession({ sessionId: "source", requestId: "operation", action: "preview", at }); engine.emit(result()); await preview;
    const apply = controller.rewindSession({ sessionId: "source", requestId: "operation", action: "apply", at, expectedVersion: "v1" });
    engine.emit(result({ action: "apply", outcome: "error", error: "stop failed", sourceSuspended: true }));
    expect(await apply).toMatchObject({ sourceSuspended: true, error: "stop failed" });
  });
  it("refuses stale replies after a workspace switch", async () => {
    const { engine, controller, store } = harness();
    const pending = controller.rewindSession({ sessionId: "source", requestId: "operation", action: "apply", at, expectedVersion: "v1" });
    store.setState({ active: { contextId: "other" } }); engine.emit(result({ action: "apply", outcome: "applied" }));
    await expect(pending).rejects.toThrow("did not answer");
  });
  it("rejects pending requests on disconnect instead of resolving from the next connection", async () => {
    const { controller } = harness();
    const pending = controller.rewindSession({ sessionId: "source", requestId: "operation", action: "preview", at });
    const rejected = expect(pending).rejects.toThrow(); await controller.disconnect(); await rejected;
  });
  it("persists the operation and edits without copying media/history into settings", () => {
    const { store } = harness();
    const draft = { contextId: store.getState().active.contextId, source, vendor: source.vendor, seed: recovery.seed, text: "edited prompt", events: [],
      rewind: { requestId: "operation", at, inputIndex: 0, fileSelection: ["src/selected.ts"], recovery } };
    const saved = durableForkDrafts({ "fork:rewind": draft });
    expect(saved["fork:rewind"]?.rewind).toMatchObject({ requestId: "operation", inputIndex: 0, fileSelection: ["src/selected.ts"] });
    expect(loadForkDrafts(JSON.parse(JSON.stringify(saved)))["fork:rewind"]?.rewind?.fileSelection).toEqual(["src/selected.ts"]);
    expect(saved["fork:rewind"]?.rewind?.recovery).toBeUndefined(); expect(saved["fork:rewind"]?.text).toBe("edited prompt");
    expect(JSON.stringify(saved)).not.toContain("aGVsbG8="); expect(saved["fork:rewind"]?.seed?.text).toBe("");
  });
  it("advances a recovered follow-up only on acceptance and requires another explicit send", () => {
    const { store, engine, controller } = harness();
    store.getState().applyEvent({ type: "session.lifecycle", change: "created", sessionId: "target", summary: { ...source, sessionId: "target" } });
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "prompt", submittedText: "prompt", events: [], rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    controller.sendInput("target", "prompt"); const command = engine.send.mock.calls.map(([value]: any) => value).find((value) => value.type === "session.input");
    engine.emit({ type: "session.inputAccepted", sessionId: "target", clientMsgId: "wrong" });
    expect(store.getState().forkDrafts["fork:rewind"]?.rewind?.inputIndex).toBe(0);
    engine.emit({ type: "session.inputAccepted", sessionId: "target", clientMsgId: command.clientMsgId });
    expect(store.getState().forkDrafts["fork:rewind"]).toMatchObject({ text: "later", submittedText: undefined, rewind: { inputIndex: 1 } });
    expect(engine.send.mock.calls.map(([value]: any) => value).filter((value) => value.type === "session.input")).toHaveLength(1);
  });
});
