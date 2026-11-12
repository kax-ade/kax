import { act, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchPoint, SessionRewindResultMsg } from "@cadre/protocol";
import type { Controller } from "../../store/controller.js";
import type { ForkDraft } from "../../store/forkDrafts.js";
import { adoptConfig, createSessionStore, flushConfigWritesForTests, resetConfigLocationForTests, settingsFromDocument } from "../../store/store.js";
import { createLocalConfigStore } from "../../store/configStore.js";
import { AppProvider } from "../../react/context.js";
import { RewindDialog } from "./RewindDialog.js";
import { ForkDraftPanel } from "./ForkDraftPanel.js";

vi.mock("../../workbench/openDraft.js", () => ({ openDraftPane: vi.fn(async () => {}), closeDraftPane: vi.fn(async () => {}) }));
const source: ForkDraft["source"] = { sessionId: "source", machineId: "m", vendor: "claude", cwd: "/repo", name: "Original",
  tracked: true, state: "alive", status: "running", lastSeq: 1, startedAt: "2026-11-06T00:00:00Z" };
const at: BranchPoint = { space: "history", seq: 42, side: "user" };
const recovery = { at, seed: { text: "Earlier conversation preserved by the native fork", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" as const },
  prompt: { text: "original prompt", attachments: [{ name: "diagram.png", mediaType: "image/png", base64: "aGVsbG8=" }] },
  followUps: [{ text: "later prompt", attachments: [], name: "Original author" }], files: "unavailable" as const, retainedQueueCount: 0 };
function harness() {
  const store = createSessionStore(); store.getState().setConnection("connected");
  store.getState().setMachines([{ machineId: "m", name: "Machine", online: true, capabilities: ["claude"], lastSeenAt: source.startedAt }]);
  store.getState().applyEvent({ type: "session.lifecycle", sessionId: source.sessionId, change: "created", summary: source });
  const functions = new Map<string, unknown>([
    ["rewindSession", vi.fn(async (request: Parameters<Controller["rewindSession"]>[0]) => ({ type: "session.rewind.result", ...request, machineId: "m",
      outcome: request.action === "preview" ? "preview" : request.action === "discard" ? "discarded" : "applied", version: "v1", recovery } satisfies SessionRewindResultMsg))],
    ["branchSession", vi.fn(async () => "target")],
  ]);
  const controller = new Proxy({}, { get: (_target, key: string) => {
    if (!functions.has(key)) functions.set(key, vi.fn(async () => undefined)); return functions.get(key);
  } }) as Controller;
  return { store, controller };
}
beforeEach(async () => { await flushConfigWritesForTests(); localStorage.clear(); vi.clearAllMocks(); resetConfigLocationForTests(); });
afterEach(async () => { await flushConfigWritesForTests(); resetConfigLocationForTests(); vi.restoreAllMocks(); });
describe("rewind recovery UI", () => {
  it.each(["workspace", "unmount", "replacement"])("does not apply a late discard to a changed %s", async change => {
    const { store, controller } = harness(), real = vi.mocked(controller.rewindSession).getMockImplementation()!;
    let release!: () => void;
    const finished = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(controller.rewindSession).mockImplementation(async request => { const result = await real(request); await finished; return result; });
    const original = { contextId: store.getState().active.contextId, source, vendor: "claude" as const, seed: recovery.seed,
      text: "draft", events: [], rewind: { requestId: "original", at, inputIndex: 0, recovery } };
    store.getState().setForkDraft("fork:discard", original);
    const view = render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:discard" /></AppProvider>);
    await userEvent.click(screen.getByRole("button", { name: "Discard recovered draft" }));
    if (change === "unmount") view.unmount();
    else act(() => {
      if (change === "workspace") store.setState({ active: { ...store.getState().active, contextId: "other" } });
      else store.getState().setForkDraft("fork:discard", { ...original, rewind: { ...original.rewind, requestId: "replacement" } });
    });
    await act(async () => release());
    expect(store.getState().forkDrafts["fork:discard"]?.rewind?.requestId).toBe(change === "replacement" ? "replacement" : "original");
    expect(controller.openSession).not.toHaveBeenCalled();
  });
  it("reconciles a lost apply after the source reports its rewind suspension", async () => {
    const { store, controller } = harness(), real = vi.mocked(controller.rewindSession).getMockImplementation()!;
    vi.mocked(controller.rewindSession).mockImplementation(request => request.action === "apply" ? Promise.reject(new Error("reply lost")) : real(request));
    const closed = vi.fn();
    const view = render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={closed} /></AppProvider>);
    await screen.findByText("original prompt"); await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await screen.findByRole("alert");
    view.rerender(<AppProvider value={{ store, controller }}><RewindDialog source={{ ...source, suspension: {
      reason: "rewound", requestId: "saved-operation", targetVendor: "claude", at: source.startedAt,
    } }} at={at} onClose={closed} /></AppProvider>);
    vi.mocked(controller.rewindSession).mockImplementation(real);
    await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(vi.mocked(controller.rewindSession).mock.calls.filter(([request]) => request.action === "apply")).toHaveLength(2);
  });
  it("preserves a late recovery without closing a replacement confirmation", async () => {
    const { store, controller } = harness(), real = vi.mocked(controller.rewindSession).getMockImplementation()!;
    let release!: (result: SessionRewindResultMsg) => void;
    let applied!: SessionRewindResultMsg;
    vi.mocked(controller.rewindSession).mockImplementation(async request => {
      const result = await real(request);
      if (request.action !== "apply") return result;
      applied = result;
      return new Promise<SessionRewindResultMsg>(resolve => { release = resolve; });
    });
    const closed = vi.fn();
    const view = render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={closed} /></AppProvider>);
    await screen.findByText("original prompt"); await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await waitFor(() => expect(release).toBeDefined());
    view.rerender(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={{ ...at, seq: 43 }} onClose={closed} /></AppProvider>);
    await act(async () => release(applied));
    expect(Object.values(store.getState().forkDrafts)[0]?.rewind?.recovery).toBeDefined();
    expect(closed).not.toHaveBeenCalled();
  });
  it("cannot apply an earlier preview after a failed reconnect refresh", async () => {
    const { store, controller } = harness();
    render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={vi.fn()} /></AppProvider>);
    await screen.findByText("original prompt");
    vi.mocked(controller.rewindSession).mockRejectedValueOnce(new Error("refresh failed"));
    await act(async () => store.getState().setConnection("disconnected"));
    await act(async () => store.getState().setConnection("connected"));
    await screen.findByRole("alert");
    expect(screen.getByRole("button", { name: "Stop and recover draft" })).toHaveProperty("disabled", true);
    expect(vi.mocked(controller.rewindSession).mock.calls.every(([request]) => request.action === "preview")).toBe(true);
  });
  it("keeps a lost apply selection frozen across dialog retries", async () => {
    const { store, controller } = harness(), real = vi.mocked(controller.rewindSession).getMockImplementation()!;
    vi.mocked(controller.rewindSession).mockImplementation(async request => {
      if (request.action === "apply") throw new Error("reply lost");
      return { ...await real(request), recovery: { ...recovery, filePreview: { state: "available", omitted: 0,
        files: [{ path: "first.txt", change: "restore", bytes: 3 }, { path: "second.txt", change: "restore", bytes: 3 }] } } };
    });
    render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={vi.fn()} /></AppProvider>);
    await userEvent.click(await screen.findByRole("checkbox", { name: /first.txt/ }));
    await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await screen.findByRole("alert");
    await userEvent.click(screen.getByRole("checkbox", { name: /first.txt/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /second.txt/ }));
    await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await waitFor(() => expect(vi.mocked(controller.rewindSession).mock.calls.filter(([request]) => request.action === "apply")).toHaveLength(2));
    expect(vi.mocked(controller.rewindSession).mock.calls.filter(([request]) => request.action === "apply").map(([request]) => request.fileSelection))
      .toEqual([["first.txt"], ["first.txt"]]);
  });
  it("requires a new confirmation when the same panel displays another cancelled preflight", async () => {
    const { store, controller } = harness();
    for (const id of ["one", "two"]) store.getState().setForkDraft(`fork:${id}`, {
      contextId: store.getState().active.contextId, source, vendor: "claude", text: "draft", events: [],
      rewind: { requestId: id, at, inputIndex: 0, applyPending: false, version: "v1" },
    });
    const view = render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:one" /></AppProvider>);
    await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await waitFor(() => expect(store.getState().forkDrafts["fork:one"]?.rewind?.recovery).toBeDefined());
    view.rerender(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:two" /></AppProvider>);
    await act(async () => {});
    expect(controller.rewindSession).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Stop and recover draft" })).toBeTruthy();
  });
  it("does not claim files were kept while a selected restore outcome is unknown", async () => {
    const { store, controller } = harness();
    vi.mocked(controller.rewindSession).mockRejectedValue(new Error("reply lost"));
    store.getState().setForkDraft("fork:pending", { contextId: store.getState().active.contextId, source, vendor: "claude", text: "draft", events: [],
      rewind: { requestId: "pending", at, inputIndex: 0, applyPending: true, version: "v1", fileSelection: ["first.txt"] } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:pending" /></AppProvider>);
    await screen.findByRole("alert");
    expect(screen.queryByText("Project files were kept. No file restoration was selected.")).toBeNull();
  });
  it.each([undefined, "other-input"])("keeps a pending recovered input locked for another same-text failure (%s)", async (clientMsgId) => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "prompt", submittedText: "prompt", clientMsgId: "my-input", events: [],
      rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    act(() => store.getState().setSendFailure("target", { sessionId: "target", what: "Your message", draft: "prompt", clientMsgId }));
    expect(store.getState().forkDrafts["fork:rewind"]?.submittedText).toBe("prompt");
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", true);
  });
  it("unlocks a recovered input when its own message is refused", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "prompt", submittedText: "prompt", clientMsgId: "my-input", events: [],
      rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    act(() => store.getState().setSendFailure("target", { sessionId: "target", what: "Your message", draft: "prompt", clientMsgId: "my-input" }));
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", false);
  });
  it("persists the resolved target and delivery marker before sending recovered input", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "edited prompt", events: [], rewind: { requestId: "operation", at, inputIndex: 0,
        recovery: { ...recovery, prompt: { ...recovery.prompt, attachments: [] } } } });
    let release!: () => void;
    const saved = new Promise<void>((resolve) => { release = resolve; });
    const write = vi.fn(async () => saved);
    adoptConfig({ settings: settingsFromDocument(undefined), external: true, migrated: false }, { ...createLocalConfigStore(), external: true, write });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    const wasSentBeforeSave = vi.mocked(controller.sendInput).mock.calls.length;
    await act(async () => { release(); });
    expect(wasSentBeforeSave).toBe(0);
    await waitFor(() => expect(controller.sendInput).toHaveBeenCalledOnce());
    expect(write.mock.calls.some((call) => {
      const saved = JSON.parse((call as unknown as [string, string])[1]);
      return saved.forkDrafts?.["fork:rewind"]?.sessionId === "target" && saved.forkDrafts["fork:rewind"].submittedText === "edited prompt";
    })).toBe(true);
  });
  it.each(["unmount", "disconnect"])("does not send while a delivery marker is saved after %s", async (change) => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "edited prompt", events: [], rewind: { requestId: "operation", at, inputIndex: 0,
        recovery: { ...recovery, prompt: { ...recovery.prompt, attachments: [] } } } });
    let release!: () => void;
    const saved = new Promise<void>((resolve) => { release = resolve; });
    adoptConfig({ settings: settingsFromDocument(undefined), external: true, migrated: false }, { ...createLocalConfigStore(), external: true, write: async () => saved });
    const view = render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    if (change === "unmount") view.unmount();
    else act(() => store.getState().setConnection("disconnected"));
    await act(async () => { release(); });
    expect(controller.sendInput).not.toHaveBeenCalled();
    expect(store.getState().forkDrafts["fork:rewind"]?.submittedText).toBeUndefined();
  });
  it("refuses recovered input delivery when its pending marker cannot be saved", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "edited prompt", events: [], rewind: { requestId: "operation", at, inputIndex: 0,
        recovery: { ...recovery, prompt: { ...recovery.prompt, attachments: [] } } } });
    adoptConfig({ settings: settingsFromDocument(undefined), external: true, migrated: false }, { ...createLocalConfigStore(), external: true,
      write: async () => { throw new Error("disk full"); } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByRole("alert", {}, { timeout: 10_000 })).toHaveProperty("textContent", expect.stringContaining("recovery reference could not be saved"));
    expect(controller.sendInput).not.toHaveBeenCalled();
    expect(store.getState().forkDrafts["fork:rewind"]?.submittedText).toBeUndefined();
  });
  it("does not automatically apply a reference whose preflight was cancelled", async () => {
    const { store, controller } = harness();
    adoptConfig({ settings: settingsFromDocument(undefined), external: true, migrated: false }, {
      ...createLocalConfigStore(), external: true, write: vi.fn(async () => { throw new Error("disk full"); }),
    });
    const view = render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={vi.fn()} /></AppProvider>);
    await screen.findByText("original prompt"); await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await screen.findByRole("alert");
    const id = Object.keys(store.getState().forkDrafts)[0];
    view.unmount(); resetConfigLocationForTests();
    if (id) {
      render(<AppProvider value={{ store, controller }}><ForkDraftPanel id={id} /></AppProvider>);
      await act(async () => {});
    }
    expect(vi.mocked(controller.rewindSession).mock.calls.filter(([request]) => request.action === "apply")).toHaveLength(0);
  });
  it("requires reconciling uncertain delivery before another recovered input can be sent", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "edited prompt", events: [], uncertain: true, clientMsgId: "lost-ack",
      rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", true);
    await userEvent.click(screen.getByRole("button", { name: "Mark input delivered" }));
    expect(store.getState().forkDrafts["fork:rewind"]).toMatchObject({ text: "later prompt", rewind: { inputIndex: 1 } });
    expect(controller.sendInput).not.toHaveBeenCalled();
  });
  it("only prepares an uncertain input for an explicit resend", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "edited prompt", events: [], uncertain: true, clientMsgId: "lost-ack",
      rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    await userEvent.click(screen.getByRole("button", { name: "Prepare another send" }));
    expect(store.getState().forkDrafts["fork:rewind"]?.clientMsgId).toBe("lost-ack");
    expect(controller.sendInput).not.toHaveBeenCalled();
    expect(store.getState().forkDrafts["fork:rewind"]).toMatchObject({ text: "edited prompt", rewind: { inputIndex: 0 } });
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", false);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(controller.sendInput).toHaveBeenCalledOnce());
  });
  it("retries an uncertain continuation reservation without treating it as delivered input", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      requestId: "pending-branch", text: "edited prompt", events: [], uncertain: true,
      rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    expect(screen.queryByRole("button", { name: "Mark input delivered" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(controller.sendInput).toHaveBeenCalledOnce());
    expect(controller.branchSession).toHaveBeenCalledWith(expect.objectContaining({ requestId: "pending-branch", rewindRequestId: "operation" }));
  });
  it("requires a new confirmation for an undispatched durable reference", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      text: "edited prompt", events: [], rewind: { requestId: "operation", at, inputIndex: 0, applyPending: false, version: "v1" } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    await act(async () => {});
    expect(controller.rewindSession).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await waitFor(() => expect(controller.rewindSession).toHaveBeenCalledWith(expect.objectContaining({ action: "apply", requestId: "operation" })));
  });
  it("unlocks when recovery hydrates while an earlier lookup is still pending", async () => {
    const { store, controller } = harness();
    let release!: (result: SessionRewindResultMsg) => void;
    vi.mocked(controller.rewindSession).mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const initial: ForkDraft = { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "edited prompt", events: [], rewind: { requestId: "operation", at, inputIndex: 0 } };
    store.getState().setForkDraft("fork:rewind", initial);
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    await waitFor(() => expect(controller.rewindSession).toHaveBeenCalled());
    act(() => store.getState().setForkDraft("fork:rewind", { ...initial, rewind: { ...initial.rewind!, recovery } }));
    await act(async () => { release({ type: "session.rewind.result", machineId: "m", sessionId: "source", requestId: "operation", action: "apply", outcome: "applied", recovery }); });
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "Discard recovered draft" })).toHaveProperty("disabled", false);
  });
  it("cancels a prepared resend if the old input is accepted during the durable save", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "edited prompt", uncertain: true, clientMsgId: "old-input", events: [], rewind: { requestId: "operation", at, inputIndex: 0,
        recovery: { ...recovery, prompt: { ...recovery.prompt, attachments: [] } } } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    await userEvent.click(screen.getByRole("button", { name: "Prepare another send" }));
    let release!: () => void;
    const saved = new Promise<void>((resolve) => { release = resolve; });
    adoptConfig({ settings: settingsFromDocument(undefined), external: true, migrated: false }, { ...createLocalConfigStore(), external: true, write: async () => saved });
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    const pending = store.getState().forkDrafts["fork:rewind"]!;
    expect(pending.clientMsgId).toBe("old-input");
    act(() => store.getState().setForkDraft("fork:rewind", { ...pending, clientMsgId: undefined, submittedText: undefined, text: "later prompt",
      rewind: { ...pending.rewind!, inputIndex: 1 } }));
    await act(async () => { release(); });
    expect(controller.sendInput).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveProperty("value", "later prompt");
  });
  it("keeps the next input unlocked if the old input is accepted during attachment staging", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "edited prompt", uncertain: true, clientMsgId: "old-input", events: [],
      rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    let release!: () => void;
    vi.mocked(controller.writeFile).mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve; }));
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    await userEvent.click(screen.getByRole("button", { name: "Prepare another send" }));
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(controller.writeFile).toHaveBeenCalledOnce());
    const pending = store.getState().forkDrafts["fork:rewind"]!;
    act(() => store.getState().setForkDraft("fork:rewind", { ...pending, clientMsgId: undefined, submittedText: undefined, text: "later prompt",
      rewind: { ...pending.rewind!, inputIndex: 1 } }));
    await act(async () => { release(); });
    expect(controller.sendInput).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveProperty("value", "later prompt");
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", false));
    expect(screen.getByRole("button", { name: "Discard recovered draft" })).toHaveProperty("disabled", false);
  });
  it("hydrates the next input after acceptance arrived before recovery", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      sessionId: "target", text: "original prompt", events: [], rewind: { requestId: "operation", at, inputIndex: 0, acceptedInput: true } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveProperty("value", "later prompt"));
    expect(store.getState().forkDrafts["fork:rewind"]?.rewind?.inputIndex).toBe(1);
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", false);
  });
  it("offers explicit unchecked file selection and keeps conflicts disabled", async () => {
    const { store, controller } = harness();
    const real = vi.mocked(controller.rewindSession).getMockImplementation()!;
    vi.mocked(controller.rewindSession).mockImplementation(async (request) => ({ ...await real(request), recovery: { ...recovery,
      filePreview: { state: "available", files: [
        { path: "src/changed.ts", change: "restore", bytes: 20 },
        { path: "added.txt", change: "remove", bytes: 0 },
        { path: "person.txt", change: "restore", bytes: 10, conflict: "Changed outside a recorded answer" },
      ], omitted: 2 }, restoredFiles: request.action === "apply" ? request.fileSelection : undefined } }));
    render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={vi.fn()} /></AppProvider>);
    const selected = await screen.findByRole("checkbox", { name: /src\/changed.ts/ });
    const added = screen.getByRole("checkbox", { name: /added.txt/ });
    expect(selected).toHaveProperty("checked", false); expect(added).toHaveProperty("checked", false);
    expect(screen.getByRole("checkbox", { name: /person.txt/ })).toHaveProperty("disabled", true);
    await userEvent.click(selected);
    await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await waitFor(() => expect(controller.rewindSession).toHaveBeenCalledTimes(2));
    expect(vi.mocked(controller.rewindSession).mock.calls[1]?.[0].fileSelection).toEqual(["src/changed.ts"]);
    await waitFor(() => expect(Object.values(store.getState().forkDrafts)[0]?.rewind?.recovery?.restoredFiles).toEqual(["src/changed.ts"]));
    expect(controller.writeFile).not.toHaveBeenCalled(); expect(controller.sendInput).not.toHaveBeenCalled();
  });
  it("clears selection when reconnecting fetches a new checkpoint preview", async () => {
    const { store, controller } = harness(); const real = vi.mocked(controller.rewindSession).getMockImplementation()!;
    vi.mocked(controller.rewindSession).mockImplementation(async (request) => ({ ...await real(request), recovery: { ...recovery,
      filePreview: { state: "available", files: [{ path: "selected.txt", change: "restore", bytes: 20 }], omitted: 0 } } }));
    render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={vi.fn()} /></AppProvider>);
    const file = await screen.findByRole("checkbox", { name: /selected.txt/ }); await userEvent.click(file);
    expect(file).toHaveProperty("checked", true);
    await act(async () => store.getState().setConnection("disconnected"));
    await act(async () => store.getState().setConnection("connected"));
    await waitFor(() => expect(controller.rewindSession).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /selected.txt/ })).toHaveProperty("checked", false));
  });
  it("retains the exact selected paths in a durable pending reference after a lost apply reply", async () => {
    const { store, controller } = harness(); const real = vi.mocked(controller.rewindSession).getMockImplementation()!;
    vi.mocked(controller.rewindSession).mockImplementation(async (request) => {
      if (request.action === "apply") throw new Error("connection lost");
      return { ...await real(request), recovery: { ...recovery, filePreview: { state: "available", files: [{ path: "src/changed.ts", change: "restore", bytes: 20 }], omitted: 0 } } };
    });
    render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={vi.fn()} /></AppProvider>);
    await userEvent.click(await screen.findByRole("checkbox", { name: /src\/changed.ts/ }));
    await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await screen.findByRole("alert");
    expect(Object.values(store.getState().forkDrafts)[0]?.rewind).toMatchObject({ applyPending: true, fileSelection: ["src/changed.ts"] });
  });
  it("retries a reloaded pending operation with its frozen file selection", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", text: "my edit", events: [],
      rewind: { requestId: "operation", at, inputIndex: 0, applyPending: true, version: "v1", fileSelection: ["selected.txt"] } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    await waitFor(() => expect(controller.rewindSession).toHaveBeenCalledWith(expect.objectContaining({ action: "apply", fileSelection: ["selected.txt"] })));
    expect(controller.writeFile).not.toHaveBeenCalled(); expect(controller.sendInput).not.toHaveBeenCalled();
  });

  it("previews without stopping, then saves an unsent recovery after explicit confirmation", async () => {
    const { store, controller } = harness(); const closed = vi.fn();
    render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={closed} /></AppProvider>);
    await screen.findByText("original prompt");
    expect(controller.rewindSession).toHaveBeenCalledWith(expect.objectContaining({ action: "preview", at }));
    expect(controller.branchSession).not.toHaveBeenCalled(); expect(controller.writeFile).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await waitFor(() => expect(closed).toHaveBeenCalled());
    const draft = Object.values(store.getState().forkDrafts)[0]!;
    expect(draft).toMatchObject({ text: "original prompt", rewind: { recovery, inputIndex: 0 } });
    expect(controller.sendInput).not.toHaveBeenCalled(); expect(controller.branchSession).not.toHaveBeenCalled();
    const commands = vi.mocked(controller.rewindSession).mock.calls;
    expect(commands[1]?.[0]).toMatchObject({ requestId: commands[0]?.[0].requestId, action: "apply", expectedVersion: "v1" });
  });
  it("stages media and creates a deferred native continuation only on Send", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      text: "edited prompt", events: [], rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    expect(screen.getByText("diagram.png")).toBeTruthy(); expect(controller.writeFile).not.toHaveBeenCalled();
    expect(screen.getByText("Project files were kept. No file restoration was selected.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(controller.sendInput).toHaveBeenCalled());
    expect(controller.branchSession).toHaveBeenCalledWith(expect.objectContaining({ rewindRequestId: "operation", deferInput: true }));
    expect(vi.mocked(controller.branchSession).mock.calls[0]?.[0]).not.toHaveProperty("seed");
    expect(controller.writeFile).toHaveBeenCalledWith("m", expect.stringContaining(".cadre/attachments"), new Uint8Array([104, 101, 108, 108, 111]), { overwrite: false });
    expect(controller.sendInput).toHaveBeenCalledWith("target", expect.stringContaining("edited prompt"), [], undefined, recovery.prompt);
    expect(store.getState().forkDrafts["fork:rewind"]?.rewind?.inputIndex).toBe(0);
  });
  it("keeps raw edited text and all recovery after an attachment staging failure", async () => {
    const { store, controller } = harness(); vi.mocked(controller.writeFile).mockRejectedValue(new Error("disk full"));
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: recovery.seed,
      text: "edited prompt", events: [], rewind: { requestId: "operation", at, inputIndex: 0, recovery } });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("alert"); expect(controller.sendInput).not.toHaveBeenCalled();
    expect(store.getState().forkDrafts["fork:rewind"]).toMatchObject({ text: "edited prompt", sessionId: "target", rewind: { recovery } });
    expect(screen.getByRole("textbox")).toHaveProperty("value", "edited prompt");
  });
  it("restores media from the durable operation after reload while retaining current edits", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", seed: { ...recovery.seed, text: "" },
      text: "my unsent edit", events: [], rewind: { requestId: "operation", at, inputIndex: 0 } });
    render(<StrictMode><AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider></StrictMode>);
    await waitFor(() => expect(store.getState().forkDrafts["fork:rewind"]?.rewind?.recovery).toEqual(recovery));
    expect(screen.getByRole("textbox")).toHaveProperty("value", "my unsent edit"); expect(controller.writeFile).not.toHaveBeenCalled();
  });
  it("keeps recovery after a lost apply reply and reuses its operation reference", async () => {
    const { store, controller } = harness();
    const real = vi.mocked(controller.rewindSession).getMockImplementation()!;
    vi.mocked(controller.rewindSession).mockImplementation((request) => request.action === "apply" ? Promise.reject(new Error("connection lost")) : real(request));
    render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={vi.fn()} /></AppProvider>);
    await screen.findByText("original prompt"); await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await screen.findByRole("alert");
    expect(Object.values(store.getState().forkDrafts)[0]?.rewind).toMatchObject({ applyPending: true, version: "v1" });
    await act(async () => {});
  });
  it("waits for the pending recovery reference to reach desktop storage before stopping", async () => {
    const { store, controller } = harness(); const closed = vi.fn();
    let release!: () => void;
    const saved = new Promise<void>((resolve) => { release = resolve; });
    const write = vi.fn(async () => saved);
    adoptConfig({ settings: settingsFromDocument(undefined), external: true, migrated: false }, { ...createLocalConfigStore(), external: true, write });
    render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={closed} /></AppProvider>);
    await screen.findByText("original prompt"); await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    expect(write).toHaveBeenCalledOnce();
    expect(controller.rewindSession).toHaveBeenCalledTimes(1);
    expect(Object.values(store.getState().forkDrafts)[0]?.rewind?.applyPending).toBe(false);
    await act(async () => { release(); });
    await waitFor(() => expect(closed).toHaveBeenCalled());
    expect(vi.mocked(controller.rewindSession).mock.calls[1]?.[0].action).toBe("apply");
  });
  it("refuses to stop when desktop storage rejects the recovery reference", async () => {
    const { store, controller } = harness();
    adoptConfig({ settings: settingsFromDocument(undefined), external: true, migrated: false }, {
      ...createLocalConfigStore(), external: true, write: vi.fn(async () => { throw new Error("disk full"); }),
    });
    render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={vi.fn()} /></AppProvider>);
    await screen.findByText("original prompt"); await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    expect(await screen.findByRole("alert", {}, { timeout: 10_000 })).toHaveProperty("textContent", expect.stringContaining("recovery reference could not be saved"));
    expect(controller.rewindSession).toHaveBeenCalledTimes(1);
  });
  it("refuses to stop when browser storage cannot save the recovery reference", async () => {
    const { store, controller } = harness();
    const write = vi.fn(() => { throw new DOMException("quota", "QuotaExceededError"); });
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => null), setItem: write, removeItem: vi.fn(), clear: vi.fn(), key: vi.fn(() => null),
      get length() { return 0; },
    });
    resetConfigLocationForTests();
    try {
      render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={vi.fn()} /></AppProvider>);
      await screen.findByText("original prompt"); await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
      expect(await screen.findByRole("alert", {}, { timeout: 10_000 })).toHaveProperty("textContent", expect.stringContaining("recovery reference could not be saved"));
      expect(write).toHaveBeenCalled();
      expect(controller.rewindSession).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  }, 20_000);
  it.each(["disconnect", "workspace change", "access change", "discard"])("does not stop after %s while the recovery reference is being saved", async (change) => {
    const { store, controller } = harness(); let release!: () => void;
    const saved = new Promise<void>((resolve) => { release = resolve; });
    adoptConfig({ settings: settingsFromDocument(undefined), external: true, migrated: false }, { ...createLocalConfigStore(), external: true, write: async () => saved });
    render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={vi.fn()} /></AppProvider>);
    await screen.findByText("original prompt"); await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await act(async () => {
      if (change === "disconnect") store.getState().setConnection("disconnected");
      else if (change === "workspace change") store.setState({ active: { ...store.getState().active, contextId: "another-workspace" } });
      else if (change === "access change") store.setState({ machineAccess: new Map([["m", "read"]]) });
      else store.getState().setForkDraft(Object.keys(store.getState().forkDrafts)[0]!, undefined);
      release();
    });
    await screen.findByRole("alert"); expect(controller.rewindSession).toHaveBeenCalledTimes(1);
  });
  it("does not apply a pending recovery from another pane until its reference is saved", async () => {
    const { store, controller } = harness();
    store.getState().setForkDraft("fork:rewind", { contextId: store.getState().active.contextId, source, vendor: "claude", text: "my edit", events: [],
      rewind: { requestId: "operation", at, inputIndex: 0, applyPending: true, version: "v1" } });
    adoptConfig({ settings: settingsFromDocument(undefined), external: true, migrated: false }, {
      ...createLocalConfigStore(), external: true, write: vi.fn(async () => { throw new Error("disk full"); }),
    });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
    await screen.findByRole("alert"); expect(controller.rewindSession).not.toHaveBeenCalled();
  });
  it.each(["confirmation", "restored pane"])("does not stop after the %s unmounts during persistence", async (surface) => {
    const { store, controller } = harness(); let release!: () => void;
    const saved = new Promise<void>((resolve) => { release = resolve; });
    if (surface === "restored pane") store.getState().setForkDraft("fork:rewind", {
      contextId: store.getState().active.contextId, source, vendor: "claude", text: "my edit", events: [],
      rewind: { requestId: "operation", at, inputIndex: 0, applyPending: true, version: "v1" },
    });
    const write = vi.fn(async () => saved);
    adoptConfig({ settings: settingsFromDocument(undefined), external: true, migrated: false }, { ...createLocalConfigStore(), external: true, write });
    const view = render(<AppProvider value={{ store, controller }}>{surface === "confirmation"
      ? <RewindDialog source={source} at={at} onClose={vi.fn()} /> : <ForkDraftPanel id="fork:rewind" />}</AppProvider>);
    if (surface === "confirmation") {
      await screen.findByText("original prompt"); await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    }
    expect(write).toHaveBeenCalledOnce();
    view.unmount(); await act(async () => { release(); });
    expect(vi.mocked(controller.rewindSession).mock.calls.filter(([request]) => request.action === "apply")).toHaveLength(0);
  });
});
