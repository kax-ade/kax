import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchPoint, SessionRewindResultMsg } from "@cadre/protocol";
import type { Controller } from "../../store/controller.js";
import type { ForkDraft } from "../../store/forkDrafts.js";
import { createSessionStore } from "../../store/store.js";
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
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
describe("rewind recovery UI", () => {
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
    expect(screen.getByText("File restore is unavailable. Rewind leaves project files as they are.")).toBeTruthy();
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
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:rewind" /></AppProvider>);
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
});
