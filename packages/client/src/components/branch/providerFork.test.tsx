import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Controller } from "../../store/controller.js";
import type { ForkDraft } from "../../store/forkDrafts.js";
import { createSessionStore } from "../../store/store.js";
import { AppProvider } from "../../react/context.js";
import { ProviderForkPicker } from "./ProviderForkPicker.js";
import { ForkDraftPanel } from "./ForkDraftPanel.js";
import { openDraftPane } from "../../workbench/openDraft.js";
import { resetEndpointModelsCache, rememberEndpointModels } from "../useEndpointModels.js";

vi.mock("../../workbench/openDraft.js", () => ({ openDraftPane: vi.fn(async () => {}), closeDraftPane: vi.fn(async () => {}) }));

const source: ForkDraft["source"] = { sessionId: "s-source", machineId: "fork-machine", vendor: "claude", cwd: "/repo",
  name: "Fix the migration", tracked: true, status: "ended", state: "dead", lastSeq: 0, startedAt: "2026-10-07T01:00:00Z" };
const seed: ForkDraft["seed"] = { text: "Frozen conversation and tool evidence", turns: 1, omittedTurns: 0,
  truncated: false, sourceVendor: "claude" };
function harness() {
  const store = createSessionStore();
  store.getState().setConnection("connected");
  store.getState().setMachines([{ machineId: source.machineId, name: "Studio", online: true,
    capabilities: ["claude", "codex", "gemini"], lastSeenAt: source.startedAt }]);
  store.getState().applyEvent({ type: "session.lifecycle", sessionId: source.sessionId, change: "created", summary: source });
  const functions = new Map<string, unknown>([
    ["exportBranch", vi.fn(async () => seed)], ["branchSession", vi.fn(async () => "s-target")],
  ]);
  const controller = new Proxy({}, { get: (_target, key: string) => {
    if (!functions.has(key)) functions.set(key, vi.fn(async () => undefined));
    return functions.get(key);
  } }) as Controller;
  const draft: ForkDraft = { contextId: store.getState().active.contextId, source, vendor: "codex", seed, events: [], text: "" };
  return { store, controller, draft };
}

describe("provider fork", () => {
  beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); resetEndpointModelsCache(); });
  it.each(["occupied", "dead"] as const)("refuses provider changes on an untracked %s mirror", (state) => {
    const { store, controller } = harness();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: source.sessionId, change: "created",
      summary: { ...source, state, tracked: false } });
    render(<AppProvider value={{ store, controller }}><ProviderForkPicker sessionId={source.sessionId} /></AppProvider>);
    expect(screen.getByTestId("composer-provider")).toHaveProperty("disabled", true);
    expect(controller.exportBranch).not.toHaveBeenCalled();
  });

  it("keeps an occupied session's provider unavailable without write access", () => {
    const { store, controller } = harness();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: source.sessionId, change: "created",
      summary: { ...source, state: "occupied", status: "running" } });
    store.getState().setMachineAccess([{ machineId: source.machineId, permission: "read", manage: false }]);
    render(<AppProvider value={{ store, controller }}><ProviderForkPicker sessionId={source.sessionId} /></AppProvider>);
    expect(screen.getByTestId("composer-provider")).toHaveProperty("disabled", true);
  });

  it("warns and confirms a live placeholder without exporting or creating a session", async () => {
    const { store, controller } = harness();
    store.getState().setDraft(source.machineId, { path: "/other", text: "Ordinary draft" });
    render(<AppProvider value={{ store, controller }}><ProviderForkPicker sessionId={source.sessionId} /></AppProvider>);
    const user = userEvent.setup();
    await user.click(screen.getByTestId("composer-provider"));
    await user.click(await screen.findByRole("option", { name: "codex" }));
    expect(screen.getByRole("dialog").textContent).toContain("will fork this chat");
    expect(controller.exportBranch).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Switch provider" }));
    await waitFor(() => expect(Object.keys(store.getState().forkDrafts)).toHaveLength(1));
    const [id, fork] = Object.entries(store.getState().forkDrafts)[0]!;
    expect(id).toMatch(/^fork:/);
    expect(fork).toMatchObject({ vendor: "codex", liveSource: true, source, text: "" });
    expect(fork.seed).toBeUndefined();
    expect(openDraftPane).toHaveBeenCalledWith(id);
    expect(controller.branchSession).not.toHaveBeenCalled();
    expect(controller.probeMachineProviders).not.toHaveBeenCalled();
    expect(store.getState().drafts[source.machineId]?.text).toBe("Ordinary draft");
    expect(createSessionStore().getState().forkDrafts[id]?.liveSource).toBe(true);
    store.getState().closeDraft(id);
    expect(store.getState().forkDrafts[id]).toBeUndefined();
  });

  it("cancels without creating a fork draft or a provider session", async () => {
    const { store, controller } = harness();
    render(<AppProvider value={{ store, controller }}><ProviderForkPicker sessionId={source.sessionId} /></AppProvider>);
    const user = userEvent.setup();
    await user.click(screen.getByTestId("composer-provider"));
    await user.click(await screen.findByRole("option", { name: "codex" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(store.getState().forkDrafts).toEqual({});
    expect(controller.branchSession).not.toHaveBeenCalled();
  });

  it("does not open a blank fork dialog when the source provider changes", async () => {
    const { store, controller } = harness();
    render(<AppProvider value={{ store, controller }}><ProviderForkPicker sessionId={source.sessionId} /></AppProvider>);
    await act(async () => {
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: source.sessionId,
        change: "ended", summary: { ...source, vendor: "gemini" } });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(controller.exportBranch).not.toHaveBeenCalled();
  });

  it("restarts in place when switching between profiles of the same provider", async () => {
    const { store, controller } = harness();
    const profiles = [
      { id: "claude-work", name: "Work", baseUrl: "https://work.example/v1", hasToken: true, models: [] },
      { id: "claude-personal", name: "Personal", baseUrl: "https://personal.example/v1", hasToken: true, models: [] },
    ];
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: source.sessionId, change: "created",
      summary: { ...source, profileId: "claude-work" } });
    rememberEndpointModels(source.machineId, {
      providers: [{ vendor: "claude", mode: "profile", activeProfileId: "claude-work", profiles }],
      models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [],
    });
    render(<AppProvider value={{ store, controller }}><ProviderForkPicker sessionId={source.sessionId} /></AppProvider>);
    const user = userEvent.setup();
    await user.click(screen.getByTestId("composer-provider"));
    await user.click(await screen.findByRole("option", { name: "Personal" }));
    expect(controller.switchProvider).toHaveBeenCalledWith(source.sessionId, "claude-personal");
    expect(controller.branchSession).not.toHaveBeenCalled();
    expect(openDraftPane).not.toHaveBeenCalled();
  });

  it("does not offer a placeholder profile without an endpoint or token", async () => {
    const { store, controller } = harness();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: source.sessionId, change: "created",
      summary: { ...source, profileId: undefined } });
    rememberEndpointModels(source.machineId, {
      providers: [{ vendor: "claude", mode: "cli", profiles: [{ id: "placeholder", name: "Placeholder", hasToken: false, models: [] }] }],
      models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [],
    });
    render(<AppProvider value={{ store, controller }}><ProviderForkPicker sessionId={source.sessionId} /></AppProvider>);
    await userEvent.setup().click(screen.getByTestId("composer-provider"));
    expect(screen.queryByRole("option", { name: "Placeholder" })).toBeNull();
  });

  it("does not reopen an existing fork after the workspace changes", async () => {
    const { store, controller, draft } = harness();
    store.getState().setForkDraft("fork:existing", draft);
    render(<AppProvider value={{ store, controller }}><ProviderForkPicker sessionId={source.sessionId} /></AppProvider>);
    const user = userEvent.setup();
    await user.click(screen.getByTestId("composer-provider"));
    await user.click(await screen.findByRole("option", { name: "codex" }));
    await act(async () => store.setState({ active: { ...store.getState().active, contextId: "other" } }));
    await user.click(screen.getByRole("button", { name: "Switch provider" }));
    expect(openDraftPane).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("workspace");
    expect(store.getState().forkDrafts["fork:existing"]).toEqual(draft);
  });

  it("sends the frozen export only on Send and keeps text after failure", async () => {
    const { store, controller, draft } = harness();
    vi.mocked(controller.branchSession).mockRejectedValueOnce(new Error("Provider offline"));
    store.getState().setForkDraft("fork:test", draft);
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:test" /></AppProvider>);
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox"), "Continue the migration");
    expect(controller.branchSession).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("alert");
    expect(controller.branchSession).toHaveBeenCalledWith(expect.objectContaining({
      seed, deferInput: true, vendor: "codex", cwd: "/repo", focus: false,
    }));
    expect(store.getState().forkDrafts["fork:test"]?.text).toBe("Continue the migration");
    expect(store.getState().forkDrafts["fork:test"]?.requestId).toBeUndefined();
  });

  it("keeps the placeholder subscribed to the source and branches latest history only on Send", async () => {
    const { store, controller, draft } = harness();
    store.getState().setForkDraft("fork:live", { ...draft, liveSource: true, seed: undefined });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:live" /></AppProvider>);
    expect(controller.attach).toHaveBeenCalledWith(source.sessionId);
    await act(async () => store.getState().applyEvent({ type: "session.event", sessionId: source.sessionId,
      seq: 1, ts: source.startedAt, event: { kind: "assistant_text", data: { text: "Latest source evidence" } } }));
    expect(await screen.findByText("Latest source evidence")).toBeDefined();
    await userEvent.setup().type(screen.getByRole("textbox"), "Continue here");
    await userEvent.setup().click(screen.getByRole("button", { name: "Send" }));
    expect(controller.branchSession).toHaveBeenCalledWith(expect.objectContaining({ providerSwitch: true, deferInput: true }));
    expect(vi.mocked(controller.branchSession).mock.calls[0]![0].seed).toBeUndefined();
    expect(controller.detach).toHaveBeenCalledWith(source.sessionId);
  });

  it("retries in an already created session", async () => {
    const { store, controller, draft } = harness();
    store.getState().setForkDraft("fork:retry", { ...draft, sessionId: "s-target", text: "Keep my message" });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:retry" /></AppProvider>);
    await userEvent.setup().click(screen.getByRole("button", { name: "Send" }));
    expect(controller.sendInput).toHaveBeenCalledWith("s-target", "Keep my message");
    expect(controller.branchSession).not.toHaveBeenCalled();
    expect(store.getState().forkDrafts["fork:retry"]?.text).toBe("Keep my message");
  });

  it("does not unlock a pending input for an unrelated command failure", async () => {
    const { store, controller, draft } = harness();
    store.getState().setForkDraft("fork:pending", { ...draft, sessionId: "s-target", text: "Continue", submittedText: "Continue" });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:pending" /></AppProvider>);
    await act(async () => store.getState().setSendFailure("s-target", { sessionId: "s-target", what: "Stop", reason: "Unrelated" }));
    expect(store.getState().forkDrafts["fork:pending"]?.submittedText).toBe("Continue");
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("refuses a fork saved in another workspace", async () => {
    const { store, controller, draft } = harness();
    store.getState().setForkDraft("fork:scope", { ...draft, contextId: "other", text: "Continue" });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:scope" /></AppProvider>);
    await act(async () => {});
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    expect(controller.branchSession).not.toHaveBeenCalled();
  });

  it("keeps the created session but never sends through a changed workspace", async () => {
    const { store, controller, draft } = harness();
    let resolve!: (id: string) => void;
    vi.mocked(controller.branchSession).mockImplementation(() => new Promise((done) => { resolve = done; }));
    store.getState().setForkDraft("fork:race", { ...draft, text: "Keep this" });
    render(<AppProvider value={{ store, controller }}><ForkDraftPanel id="fork:race" /></AppProvider>);
    await userEvent.setup().click(screen.getByRole("button", { name: "Send" }));
    await act(async () => {
      store.getState().setActiveScope({ ...store.getState().active, contextId: "other" });
      resolve("s-created");
    });
    expect(controller.sendInput).not.toHaveBeenCalled();
    expect(store.getState().forkDrafts["fork:race"]).toMatchObject({ sessionId: "s-created", text: "Keep this" });
    expect(store.getState().forkDrafts["fork:race"]?.submittedText).toBeUndefined();
  });

  it("restores an interrupted send with an explicit inspect and retry path", async () => {
    const { store, controller, draft } = harness();
    store.getState().setForkDraft("fork:restored", { ...draft, sessionId: "s-created", text: "Keep this", submittedText: "Keep this" });
    const restored = createSessionStore();
    restored.getState().setConnection("connected");
    render(<AppProvider value={{ store: restored, controller }}><ForkDraftPanel id="fork:restored" /></AppProvider>);
    expect(screen.getByRole("alert").textContent).toContain("may already have arrived");
    await userEvent.setup().click(screen.getByRole("button", { name: "Open created chat" }));
    expect(controller.openSession).toHaveBeenCalledWith("s-created");
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("does not freeze a prompt boundary and keeps managed provider switching available during a response", async () => {
    const { store, controller } = harness();
    store.getState().applyEvent({ type: "session.event", sessionId: source.sessionId, seq: 1, ts: source.startedAt,
      event: { kind: "user_message", data: { text: "Frozen request" } } });
    render(<AppProvider value={{ store, controller }}><ProviderForkPicker sessionId={source.sessionId} /></AppProvider>);
    const user = userEvent.setup();
    await user.click(screen.getByTestId("composer-provider"));
    await user.click(await screen.findByRole("option", { name: "codex" }));
    expect(controller.exportBranch).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => {
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: source.sessionId, change: "created", summary: { ...source, state: "alive" } });
      store.getState().applyEvent({ type: "session.event", sessionId: source.sessionId, seq: 2, ts: source.startedAt,
        event: { kind: "state_update", data: { state: "running" } } });
    });
    expect((screen.getByTestId("composer-provider") as HTMLButtonElement).disabled).toBe(false);
  });
});
