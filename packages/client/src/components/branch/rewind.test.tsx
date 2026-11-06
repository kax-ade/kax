import { act, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchPoint, SessionRewindResultMsg } from "@cadre/protocol";
import type { Controller } from "../../store/controller.js";
import type { ForkDraft } from "../../store/forkDrafts.js";
import { adoptConfig, createSessionStore, resetConfigLocationForTests, settingsFromDocument } from "../../store/store.js";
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
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); resetConfigLocationForTests(); });
afterEach(() => { resetConfigLocationForTests(); vi.restoreAllMocks(); });
describe("rewind recovery UI", () => {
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
    expect(Object.values(store.getState().forkDrafts)[0]?.rewind?.applyPending).toBe(true);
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
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("recovery reference could not be saved"));
    expect(controller.rewindSession).toHaveBeenCalledTimes(1);
  });
  it("refuses to stop when browser storage cannot save the recovery reference", async () => {
    const { store, controller } = harness();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("quota", "QuotaExceededError"); });
    render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={vi.fn()} /></AppProvider>);
    await screen.findByText("original prompt"); await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("recovery reference could not be saved"));
    expect(controller.rewindSession).toHaveBeenCalledTimes(1);
  });
  it.each(["disconnect", "workspace change", "discard"])("does not stop after %s while the recovery reference is being saved", async (change) => {
    const { store, controller } = harness(); let release!: () => void;
    const saved = new Promise<void>((resolve) => { release = resolve; });
    adoptConfig({ settings: settingsFromDocument(undefined), external: true, migrated: false }, { ...createLocalConfigStore(), external: true, write: async () => saved });
    render(<AppProvider value={{ store, controller }}><RewindDialog source={source} at={at} onClose={vi.fn()} /></AppProvider>);
    await screen.findByText("original prompt"); await userEvent.click(screen.getByRole("button", { name: "Stop and recover draft" }));
    await act(async () => {
      if (change === "disconnect") store.getState().setConnection("disconnected");
      else if (change === "workspace change") store.setState({ active: { ...store.getState().active, contextId: "another-workspace" } });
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
