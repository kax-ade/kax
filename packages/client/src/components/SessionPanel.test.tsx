import type { SessionEventMsg } from "@cadre/protocol";
import { PTY_GATED } from "../test-support/pty-gate.js";
import { describe, it, expect, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import type { ProjectInfo, SessionSummary, SlashCommand } from "@cadre/protocol";
import { SessionPanel } from "./SessionPanel.js";
import { CADRE_COMMANDS } from "./transcript/slashCommands.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore as createStore, settingsFromDocument } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { emptyContext } from "../store/context.js";
import type { NodeRuntimeResolutionMsg } from "@cadre/protocol";
import { setPluginHostRuntime } from "../plugins/hostRuntime.js";
import { resetPluginRegistry, setMachinePlugins } from "../workbench/pluginRegistry.js";

/** A daemon that found no Node anywhere: what a fake controller answers `machine.node.*` with. */
const NO_NODE: NodeRuntimeResolutionMsg = {
  node: null, configured: null, system: null, systemError: "no `node` on PATH", managed: null,
  managedVersion: "22.12.0", minimumMajor: 22,
};

/**
 * The turn-lock experiment, **on** for this file.
 *
 * The turn-lock row is off by default (Settings › Experiments, `turnLockExperiment`, #752), and the
 * keyboard tests below drive it switched on. `the turn lock is an experiment, off by default` at the
 * bottom is the one place it runs with the real default - which nothing else in this file would
 * notice changing.
 */
/** Every store in this file, with the turn-lock experiment switched on. */
function createSessionStore(...args: Parameters<typeof createStore>): ReturnType<typeof createStore> {
  const store = createStore(...args);
  store.setState({ turnLockExperiment: true });
  return store;
}

/**
 * A store whose active context is a **relay** one: the only place other people's machines, owners
 * and turns exist. In a local context every human turn is the reader's ("You"), so a case about
 * somebody else's mirror has to be set on a relay to mean anything.
 */
function relaySessionStore(): ReturnType<typeof createStore> {
  const store = createSessionStore();
  store.setState({ contexts: new Map([...store.getState().contexts, ["relay-1", emptyContext("relay", "relay-1")]]) });
  store.getState().setActiveScope({ contextId: "relay-1" });
  return store;
}

function noop(): Controller {
  return {
    connect: vi.fn(async () => {}),
  searchSessions: vi.fn(async () => ({ hits: [], coverage: [], done: true })),
    connectRelay: vi.fn(async () => {}),
    connectRelayFanout: vi.fn(async () => {}),
    connectActive: vi.fn(async () => {}),
    reconnect: vi.fn(async () => {}),
    refreshMachineAccess: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    switchContext: vi.fn(async () => {}),
    disconnectContext: vi.fn(async () => {}),
    spawn: vi.fn(),
    spawnTo: vi.fn(),
    openSession: vi.fn(),
    branchSession: vi.fn(async () => "s-branched"),
    exportBranch: vi.fn(),
    rewindSession: vi.fn(),
    resumeSession: vi.fn(),
    renameSession: vi.fn(),
    setSessionDone: vi.fn(() => true),
    keepTranscriptCopy: vi.fn(() => true),
    setLoopStatus: vi.fn(() => true),
    setGoal: vi.fn(() => true),
    setGoalStatus: vi.fn(() => true),
    setLoop: vi.fn(() => true),
    recheckSession: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    sendInput: vi.fn(),
    removeQueued: vi.fn(),
    clearQueued: vi.fn(),
    flushQueued: vi.fn(),
    steerQueued: vi.fn(),
    deferQueued: vi.fn(),
    interrupt: vi.fn(),
    refreshMcp: vi.fn(),
    contextControl: vi.fn(),
    stopSubagent: vi.fn(),
    backgroundSubagent: vi.fn(),
    sendSubagentInput: vi.fn(),
    restartAgent: vi.fn(),
    restartMachineCodexDaemon: vi.fn(async () => {}),
    planProviderCliUpdate: vi.fn(async () => { throw new Error("no CLI update in this test"); }),
    updateProviderCli: vi.fn(async () => { throw new Error("no CLI update in this test"); }),
    setModel: vi.fn(),
    rebindModel: vi.fn(),
    setPermissionMode: vi.fn(),
    ptyAttach: vi.fn(() => () => {}),
    ptyResync: vi.fn(),
    sendPtyInput: vi.fn(),
    resizePty: vi.fn(),
    enterPtyMode: vi.fn(),
    decide: vi.fn(),
    answerQuestion: vi.fn(),
    takeover: vi.fn(),
    grantRole: vi.fn(),
    acquireTurn: vi.fn(),
    releaseTurn: vi.fn(),
    addProject: vi.fn(),
    removeProject: vi.fn(),
    reconnectProject: vi.fn(),
    listProjects: vi.fn(),
    listWorktrees: vi.fn(),
    createWorktree: vi.fn(),
    removeWorktree: vi.fn(),
    mergeWorktree: vi.fn(),
    openReview: vi.fn(),
    browseRoots: vi.fn(async () => ({ home: "", roots: [], separator: "/" })),
    openNative: vi.fn(async () => {}),
    browseDir: vi.fn(async () => ({ machineId: "", path: "", parent: null, entries: [] })),
    makeDir: vi.fn(async () => {}),
    writeFile: vi.fn(async () => {}),
    addDaemonProject: vi.fn(async () => ({ projectId: "", path: "" })),
    readMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
    readMachineName: vi.fn(async () => ({ name: null, hostname: "stub", version: "v0" })),
    inspectProject: vi.fn(),
    vetFolders: vi.fn(async () => []),
    checkMachineEnvironment: vi.fn(async () => []),
    fixMachineEnvironment: vi.fn(async () => { throw new Error("not in this test"); }),
    undoMachineEnvironment: vi.fn(async () => { throw new Error("not in this test"); }),
    writeMachineName: vi.fn(async () => ({ name: null, hostname: "stub", version: "v0" })),
    readMachineNode: vi.fn(async () => ({ resolution: NO_NODE, version: "v0", installing: false })),
    writeMachineNode: vi.fn(async () => ({ resolution: NO_NODE, version: "v0", installing: false })),
    installMachineNode: vi.fn(async () => ({ resolution: NO_NODE, version: "v0", installing: false })),
    readMachineComputerUse: vi.fn(async () => ({ resolution: { driver: null, error: "not installed", managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null }, enabled: true, installing: false, active: false })),
    writeMachineComputerUse: vi.fn(async () => ({ resolution: { driver: null, error: "not installed", managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null }, enabled: true, installing: false, active: false })),
    installMachineComputerUse: vi.fn(async () => ({ resolution: { driver: null, error: "not installed", managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null }, enabled: true, installing: false, active: false })),
    grantMachineComputerUse: vi.fn(async () => ({ resolution: { driver: null, error: "not installed", managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null }, enabled: true, installing: false, active: false })),
    readPromptEnhancement: vi.fn(async () => ({ settings: { enabled: false }, version: "v0", ready: false, blocked: "disabled" })),
    writePromptEnhancement: vi.fn(async () => ({ settings: { enabled: false }, version: "v0", ready: false, blocked: "disabled" })),
    enhancePrompt: vi.fn(async () => ({ type: "prompt.enhance.result" as const, machineId: "m", requestId: "r", outcome: "cancelled" as const })),
    renameMachine: vi.fn(async () => {}),
    refreshMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
    writeMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
    readMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    probeMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    readMachinePlugins: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    listCommands: vi.fn(async () => []),
    setMachineSkillEnabled: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    setMachinePluginEnabled: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    installMachinePlugin: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    uninstallMachinePlugin: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    readPluginConfig: vi.fn(async () => ({ values: {}, secretsSet: [] })),
    writePluginConfig: vi.fn(async () => ({ values: {}, secretsSet: [] })),
    writeMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    writeMachineProviderExecutable: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    loadOlderHistory: vi.fn(async () => ({ fetched: 0, hasMore: false })),
    readTaskOutput: vi.fn(async () => ({ text: "", offset: 0, size: 0 })),
    readVcsSummary: vi.fn(async (sessionId: string) => ({ type: "vcs.summary.result" as const, requestId: "r", sessionId, notRepo: true })),
    readVcsDiff: vi.fn(async (sessionId: string, target: string) => ({ type: "vcs.diff.result" as const, requestId: "r", sessionId, target, files: [] })),
    readVcsStatus: vi.fn(async (_m: string, root: string) => ({ type: "vcs.status.result" as const, requestId: "r", root, kind: "none", available: false, files: [] })),
    readVcsRemote: vi.fn(async (sessionId: string) => ({ type: "vcs.remote.result" as const, requestId: "r", sessionId, unavailable: "gh is not installed" })),
    readSessionHistory: vi.fn(async () => ({ type: "session.history.result" as const, requestId: "r", machineId: "m", sessionId: "s", events: [], hasMore: false })),
    discoverProviderModels: vi.fn(async () => ({
      vendor: "claude" as const,
      profileId: "p1",
      endpoint: "https://gw.example/v1/models",
      modelIds: [],
      reported: 0,
    })),
    createWorkspace: vi.fn(async () => ({ workspaceId: "", name: "", role: "owner" as const, createdAt: "", projects: [] })),
    joinWorkspace: vi.fn(async () => {}),
    renameWorkspace: vi.fn(async () => {}),
    createWorkspaceInvite: vi.fn(async () => ({ code: "", workspaceId: "", role: "member" as const, expiresAt: "" })),
    listWorkspaceMembers: vi.fn(async () => []),
    listProjectMembers: vi.fn(async () => []),
    setProjectMemberRole: vi.fn(async () => {}),
    transferProjectOwnership: vi.fn(async () => {}),
    ensureDirectory: vi.fn(async () => {}),
    addWorkspaceMember: vi.fn(async () => {}),
    setWorkspaceMemberRole: vi.fn(async () => {}),
    removeWorkspaceMember: vi.fn(async () => {}),
    createOrgProject: vi.fn(async () => ({ projectId: "", workspaceId: "", name: "", createdAt: "", checkouts: [] })),
    renameOrgProject: vi.fn(async () => {}),
    createCheckout: vi.fn(async () => ({ checkoutId: "", projectId: "", machineId: "", path: "", daemonProjectId: null, createdAt: "" })),
    deleteCheckout: vi.fn(async () => {}),
    deleteOrgProject: vi.fn(async () => {}),
    removeDaemonProject: vi.fn(async () => {}),
  };
}

function seed(
  store: ReturnType<typeof createSessionStore>,
  cls: "alive" | "occupied" | "dead",
  extra: Partial<SessionSummary> = {},
) {
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: cls, ...extra },
  });
  store.getState().applyEvent({
    type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-09T10:00:00Z",
    event: { kind: "assistant_text", data: { text: "hello world" } },
  });
}

/** One `agent_question` on the seeded session, in the shape the Claude adapter emits. */
function askQuestion(store: ReturnType<typeof createSessionStore>) {
  store.getState().applyEvent({
    type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
    event: {
      kind: "agent_question",
      data: {
        requestId: "q-1",
        vendorTool: "AskUserQuestion",
        allowNotes: true,
        questions: [{
          id: "q0",
          prompt: "Which auth method?",
          kind: "select",
          allowOther: false,
          options: [{ id: "q0o0", label: "OAuth" }, { id: "q0o1", label: "JWT" }],
        }],
      },
    },
  });
}

/**
 * The card has to be **answerable**, which is not the same as being on screen.
 *
 * This exists because it was not. `writable` is derived from `composerReason`, and folding "a
 * question is open" into that reason made `writable` false for exactly the state the card exists to
 * serve — so the card rendered, looked right in a screenshot, and had every control disabled with no
 * way out of the session at all. A render assertion passes on that; only pressing something catches
 * it.
 */
describe("SessionPanel with an agent question", () => {
  it("offers working controls, and only disables Send until there is an answer", () => {
    const store = createSessionStore(); seed(store, "alive"); askQuestion(store);
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

    const send = screen.getByRole("button", { name: "Send answer" });
    // Inert until the card holds an answer - a click aimed at a question that has just been
    // replaced must land on nothing.
    expect((send as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: /OAuth/ }));
    // The assertion the defect failed: choosing an option must arm Send.
    expect((send as HTMLButtonElement).disabled).toBe(false);
  });

  it("sends the chosen option ids, not the labels", () => {
    const store = createSessionStore(); seed(store, "alive"); askQuestion(store);
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);

    fireEvent.click(screen.getByRole("radio", { name: /JWT/ }));
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));

    expect(controller.answerQuestion).toHaveBeenCalledWith("s-1", "q-1", {
      outcome: "answered",
      // Ids, because a label is display text a re-ask can reword; the adapter resolves them back.
      answers: [{ questionId: "q0", optionIds: ["q0o1"] }],
    });
  });

  it("can always be skipped, which is a decision rather than an empty answer", () => {
    const store = createSessionStore(); seed(store, "alive"); askQuestion(store);
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);

    const skip = screen.getByRole("button", { name: "Skip" });
    // Armed on a timer, so it cannot be pressed by a click already in flight when the question
    // arrived - the mirror of the permission bar's guard on Allow.
    expect((skip as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the composer inert, and says why", () => {
    const store = createSessionStore(); seed(store, "alive"); askQuestion(store);
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(true);
    expect(screen.getByText(/Answer or skip the question above/)).toBeDefined();
  });
});

describe("SessionPanel", () => {
  it("renders the transcript and a writable input for a live session", () => {
    const store = createSessionStore(); seed(store, "alive");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByText("hello world")).toBeDefined();
    expect(screen.getByPlaceholderText("Type a message...")).toBeDefined();
  });

  /** Locked composer actions preserve confirmation before any external process is stopped. */
  describe("a session another process is running", () => {
    const occupiedSeed = (store: ReturnType<typeof createSessionStore>) =>
      seed(store, "occupied", { occupant: { kind: "process", pid: 4821, cwd: "/x" } });

    it("rechecks occupancy without taking over and confirms before forking", () => {
      const store = createSessionStore(); occupiedSeed(store);
      const controller = noop();
      render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(controller.recheckSession).toHaveBeenCalledWith("s-1");
      expect(controller.takeover).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Fork chat" }));
      expect(screen.getByTestId("branch-dialog")).toBeTruthy();
      expect(controller.branchSession).not.toHaveBeenCalled();
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
      expect(controller.branchSession).not.toHaveBeenCalled();
    });
    it("creates a separate chat only after the fork confirmation", async () => {
      const store = createSessionStore(); occupiedSeed(store);
      store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, lastSeenAt: "", capabilities: ["claude"] }]);
      const controller = noop();
      render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(controller.recheckSession).toHaveBeenCalledWith("s-1");
      expect(controller.takeover).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Fork chat" }));
      expect(screen.getByTestId("branch-dialog")).toBeTruthy();
      expect(controller.branchSession).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("branch-submit"));
      await waitFor(() => expect(controller.branchSession).toHaveBeenCalledWith(expect.objectContaining({ sourceSessionId: "s-1", vendor: "claude", machineId: "local" })));
    });

    it("draws two lines and three explicit actions above the disabled composer", () => {
      const store = createSessionStore(); occupiedSeed(store);
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
      expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(true);
      const region = screen.getByRole("button", { name: "Take over" });
      // The cwd is what made the old sentence wrap; it belongs in the dialog beside the caveat.
      expect(region.textContent).not.toMatch(/working in/);
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Fork chat" })).toBeTruthy();
      expect(screen.getByText("Close it there to continue here.")).toBeTruthy();
      expect(screen.getByText("This session is running in another program.").tagName).toBe("STRONG");
      expect(screen.getByRole("button", { name: "Retry" }).textContent).toBe("");
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    /**
     * A pid is a number a person cannot act on; the executable's name says which window to look for.
     * When the daemon read one it rides every sentence — the line, and the dialog, which emphasises
     * it because its confirm is the bare verb — and the pid stays beside it, because the name alone
     * is ambiguous on a machine running three of them.
     */
    it("names the process, not only its pid, wherever it speaks of it", () => {
      const store = createSessionStore();
      seed(store, "occupied", { occupant: { kind: "process", pid: 4821, cwd: "/x", processName: "claude.exe" } });
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
      const region = screen.getByRole("button", { name: "Take over" });
      fireEvent.click(region);
      const dialog = screen.getByRole("dialog", { name: "Take over this conversation?" });
      expect(dialog.textContent).toMatch(/being run by claude\.exe, process 4821, working in \/x/);
      // The confirm is the bare verb; the process it stops stands out in the sentence instead.
      expect(within(dialog).getByRole("button", { name: "Take over" })).toBeTruthy();
      expect(within(dialog).getByText("claude.exe, process 4821").tagName).toBe("STRONG");
    });

    it("keeps a named process's reported version in the notice and take-over dialog", () => {
      const store = createSessionStore();
      seed(store, "occupied", { occupant: { kind: "process", pid: 4821, processName: "codex 0.160.0" } });
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: "Take over" }));
      expect(within(screen.getByRole("dialog")).getByText("codex 0.160.0, process 4821").tagName).toBe("STRONG");
    });

    it("asks before it stops anything, and Cancel sends nothing", () => {
      const store = createSessionStore(); occupiedSeed(store);
      const controller = noop();
      render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: "Take over" }));
      const dialog = screen.getByRole("dialog", { name: "Take over this conversation?" });
      expect(dialog.textContent).toMatch(/being run by process 4821, working in \/x/);
      expect(dialog.textContent).toMatch(/asks the program to finish what it is writing and exit/);
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(controller.takeover).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("sends one take-over on confirm and acknowledges it on the overlay", () => {
      const store = createSessionStore(); occupiedSeed(store);
      const controller = noop();
      render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: "Take over" }));
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Take over" }));
      expect(controller.takeover).toHaveBeenCalledTimes(1);
      expect(controller.takeover).toHaveBeenCalledWith("s-1", false, false);
      expect(screen.queryByRole("dialog")).toBeNull();
      // ...and the region says so, and stays focusable: the dialog hands focus back to it, and a
      // `disabled` button cannot take focus - `TakeKeyboardConfirm` learned the same thing. The
      // guard against a second send lives in the dialog, whose confirm is now dead.
      const region = screen.getByRole<HTMLButtonElement>("button", { name: "Take over" });
      expect(region.disabled).toBe(false);
      expect(region.getAttribute("aria-busy")).toBe("true");
      fireEvent.click(region);
      const again = screen.getByRole("dialog");
      const confirm = within(again).getByRole<HTMLButtonElement>("button", { name: /Stopping that process/ });
      expect(confirm.disabled).toBe(true);
      fireEvent.click(confirm);
      expect(controller.takeover).toHaveBeenCalledTimes(1);
    });

    /**
     * Stopping a process outside CADRE takes seconds, so the locked composer says it is working with
     * a spinner - and says so in every pane, because the stop in flight is the store's, not this
     * pane's click.
     */
    it("spins on the composer while the store has a stop in flight", () => {
      const store = createSessionStore(); occupiedSeed(store);
      store.getState().setTakeoverStop("s-1", { pending: { clientMsgId: "c-1", kill: false } });
      const { container } = render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
      const stopping = container.querySelector("[data-takeover-stopping]");
      expect(stopping?.textContent).toMatch(/Stopping that process/);
      expect(stopping?.querySelector(".animate-spin")).not.toBeNull();
      expect(screen.getByRole("button", { name: "Take over" }).getAttribute("aria-busy")).toBe("true");
    });

    /**
     * Windows: the graceful stop can never be delivered, so the take-over came back `stopFailed`.
     * The overlay then offers a forced stop, and the dialog warns what it costs before it sends
     * `kill`.
     */
    it("offers a warned force stop once the graceful stop failed, and sends kill", () => {
      const store = createSessionStore(); occupiedSeed(store);
      store.getState().setTakeoverStop("s-1", { forceable: "take-over refused: cannot ask pid 4821" });
      const controller = noop();
      render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: "Force stop" }));
      const dialog = screen.getByRole("dialog", { name: "Force stop this process?" });
      expect(dialog.textContent).toMatch(/ends process 4821 immediately, without letting it finish/);
      expect(dialog.textContent).toMatch(/may be lost/);
      fireEvent.click(within(dialog).getByRole("button", { name: "Force stop" }));
      expect(controller.takeover).toHaveBeenCalledWith("s-1", false, true);
    });

    it("says it is force stopping while a kill is in flight", () => {
      const store = createSessionStore(); occupiedSeed(store);
      store.getState().setTakeoverStop("s-1", { pending: { clientMsgId: "c-2", kill: true }, forceable: "refused" });
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
      expect(screen.getByText(/Force stopping that process/)).toBeDefined();
    });

    /**
     * The question is about *this* occupancy. If the other process exits while the dialog is open,
     * the session is no longer occupied and there is nothing to confirm - and the answer must not be
     * kept for the next process that turns up, or a reader who never clicked would find the dialog
     * already open over a conversation they have not looked at yet.
     */
    it("drops an open confirmation when the occupancy ends, and does not reopen it for the next one", () => {
      const store = createSessionStore(); occupiedSeed(store);
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: "Take over" }));
      expect(screen.getByRole("dialog")).toBeDefined();
      const summary = store.getState().sessions.get("s-1")!;
      act(() => {
        store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary: { ...summary, state: "dead" } });
      });
      expect(screen.queryByRole("dialog")).toBeNull();
      act(() => {
        store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary: { ...summary, state: "occupied" } });
      });
      // Dialog first: an open modal hides the rest of the document from the role queries, so the
      // overlay's absence would otherwise be reported as the failure rather than its cause.
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByRole("button", { name: "Take over" })).toBeDefined();
    });

    /**
     * Found but not identified: the line says *appears*, the dialog says CADRE will stop nothing,
     * and the confirm is the bare verb - a label that named a process would promise one.
     */
    it("promises nothing for a process it cannot name", () => {
      const store = createSessionStore();
      seed(store, "occupied", { occupant: { kind: "unnamed", detail: "a codex process holds this conversation's writer lock" } });
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
      const region = screen.getByRole("button", { name: "Take over" });
      // The daemon's log line stays on the wire.
      expect(region.textContent).not.toMatch(/writer lock/);
      fireEvent.click(region);
      const dialog = screen.getByRole("dialog");
      expect(dialog.textContent).toMatch(/close this conversation in that program first/i);
      expect(dialog.textContent).not.toMatch(/stops process/i);
      expect(within(dialog).getByRole("button", { name: "Take over" })).toBeDefined();
    });

  /**
   * A subagent's transcript - a child the agent started, adopted as a session linked to its
   * parent - is read-only in every state: no composer, no take-over, no keyboard row, and a note
   * that says why with the parent as the way out. The daemon refuses all three anyway
   * (`subagent-read-only`); the pane's job is not to offer what will be refused.
   */
  it("reads a subagent's transcript and offers nothing but the parent", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-parent", change: "created",
      summary: { sessionId: "s-parent", machineId: "local", vendor: "claude", cwd: "/x", name: "Fix the flaky e2e", status: "running", startedAt: "2026-06-09T09:00:00Z", lastSeq: 0, state: "alive" },
    });
    // `occupied` on purpose: the state that would otherwise draw the take-over block.
    seed(store, "occupied", { parentSessionId: "s-parent", parentToolCallId: "toolu_01", occupant: { kind: "process", pid: 4821, cwd: "/x" } });
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);

    expect(screen.getByText("hello world")).toBeDefined();
    expect(screen.queryByPlaceholderText("Type a message...")).toBeNull();
    expect(screen.queryByText(/Take over/)).toBeNull();
    expect(screen.queryByText(/Keyboard free|Take the keyboard/)).toBeNull();
    const note = screen.getByTestId("subagent-read-only");
    expect(note.textContent).toMatch(/A subagent that Claude started for itself/);
    fireEvent.click(screen.getByText("open “Fix the flaky e2e”"));
    expect(controller.openSession).toHaveBeenCalledWith("s-parent");
  });
  });

  /**
   * A `dead` conversation is **not** read-only, and offers no take-over at all: typing into it is
   * what wakes it. This is the behaviour the old model could not express - `human-started` made it
   * read-only forever, and forever meant a ritual before every message.
   */
  it("offers no take-over for a dead session, and leaves the composer live", () => {
    const store = createSessionStore(); seed(store, "dead");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.queryByText(/Take over/)).toBeNull();
    expect(screen.getByPlaceholderText("Type a message...")).toBeDefined();
  });

  it("issue 646: a resolved approval does not cover a pending MCP call or a cancelled turn", () => {
    const store = createSessionStore(); seed(store, "alive");
    const events: SessionEventMsg["event"][] = [
      { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
      { kind: "approval_resolved", data: { requestId: "r-1", decision: "allow", name: "Alice" } },
      { kind: "tool_call", data: { toolCallId: "mcp-1", name: "mcp__cua_repl__js", input: { code: "await cua.getApp('game')" } } },
    ];
    for (const [i, event] of events.entries()) store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: i + 1, ts: "2026-09-08T02:21:40Z", event,
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.queryByText("Permission requested: Bash")).toBeNull();
    expect(screen.queryByText("Approved by Alice")).toBeNull();
    act(() => store.getState().applyEvent({ type: "session.event", sessionId: "s-1", seq: 4,
      ts: "2026-09-08T02:43:08Z", event: { kind: "state_update", data: { state: "idle", stopReason: "cancelled" } } }));
    expect(screen.queryByText("Permission requested: Bash")).toBeNull();
  });

  /**
   * `async`, and it waits for Allow to arm: **Allow is inert for the first moments a request is on
   * screen.** That guard exists because of this very selection rule — a newly arrived request
   * inherits the previous one's position and button, so the second click of a double-click was
   * measured approving a command the user had never read. The assertion is unchanged: the *later*
   * request is the one offered. It is just answered the way a user can answer it.
   */
  it("surfaces a later unresolved permission_request after an earlier one was resolved", async () => {
    const store = createSessionStore(); seed(store, "alive");
    // First prompt, then resolved.
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
      event: { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 2, ts: "2026-06-09T10:00:02Z",
      event: { kind: "approval_resolved", data: { requestId: "r-1", decision: "allow", userId: "u-1", name: "Alice" } },
    });
    // Second prompt, still pending.
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 3, ts: "2026-06-09T10:00:03Z",
      event: { kind: "permission_request", data: { requestId: "r-2", tool: "Write" } },
    });
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    // The second prompt's tool is shown, with live decision buttons.
    expect(screen.getByText("Permission requested: Write")).toBeDefined();
    const allow = screen.getByRole("button", { name: "Allow" }) as HTMLButtonElement;
    await waitFor(() => expect(allow.disabled).toBe(false));
    fireEvent.click(allow);
    expect(controller.decide).toHaveBeenCalledWith("s-1", "r-2", "allow");
  });

  /**
   * The ownership rule for a mirrored session, exercised where the facts live.
   *
   * A mirrored transcript records no identity for whoever typed, so its human turns arrive with no
   * author at all. What decides ownership is the session: untracked, on the machine this GUI runs
   * on, was typed by the reader.
   *
   * **Read off the fill, not off the side.** These assertions used to be `items-end` versus
   * `items-start`, and that stopped distinguishing anything when every human turn moved to the right
   * — a side check now passes for both answers, so it would have gone on reporting green over a
   * broken ownership rule. `bg-primary` is the reader's own turn; `bg-primary/25` is somebody
   * else's. See `TranscriptUserText`.
   */
  function mirrorTurn(store: ReturnType<typeof createSessionStore>, machineId: string) {
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "created",
      summary: { sessionId: "s-1", machineId, vendor: "claude", cwd: "/x", name: "x", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "occupied" as const },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-09T10:00:00Z",
      event: { kind: "user_message", data: { text: "ship it" } },
    });
  }

  /** The bubble's own box — the one carrying the fill that says whose turn this is. */
  function fillOf(text: string): string {
    const node = screen.getByText(text).closest<HTMLElement>('[data-turn="user"]');
    if (!node) throw new Error(`no user bubble around ${text}`);
    return node.className;
  }

  it("draws an unattributed turn as the reader's when the mirror is this machine's", () => {
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "studio", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" }]);
    mirrorTurn(store, "studio");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(fillOf("ship it")).toContain("bg-primary");
    expect(fillOf("ship it")).not.toContain("bg-primary/25");
  });

  it("does not claim it when the mirror is another machine's", () => {
    const store = relaySessionStore();
    store.getState().setMachines([{ machineId: "studio", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" }]);
    mirrorTurn(store, "laptop");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(fillOf("ship it")).toContain("bg-primary/25");
  });

  /**
   * The guard: with several machines advertised the client cannot say which one it is sitting at,
   * so `selectLocalMachineId` is `undefined` and *nothing* is claimed. A fallback that matched a
   * session id would be a guess deciding whose words these are.
   */
  it("claims nothing when the local machine cannot be identified", () => {
    const store = relaySessionStore();
    store.getState().setMachines([
      { machineId: "studio", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" },
      { machineId: "laptop", name: "Laptop", online: true, capabilities: ["codex"], lastSeenAt: "2026-06-09T10:00:00Z" },
    ]);
    mirrorTurn(store, "studio");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(fillOf("ship it")).toContain("bg-primary/25");
  });

  /** The heading over a bubble — what the transcript calls whoever typed it. */
  function speakerOf(text: string): string {
    const turn = screen.getByText(text).closest<HTMLElement>('[class*="items-"]');
    return turn?.querySelector("[data-turn-speaker]")?.textContent ?? "";
  }

  /**
   * A mirror from somebody else's machine is headed with **their name**, taken from the roster row.
   *
   * The mirrored transcript records no author -- the vendor files carry none -- so before the roster
   * carried an owner this said "Another person", which asserted a stranger from a flag that only
   * meant "not established as yours". Only the owner can reach that host's keyboard (CADRE sharing
   * is relay-level: a grantee gets `fs.*` and session access, never a shell), so the owner is the
   * answer, and it is a name rather than a description.
   */
  it("names the machine's owner on a mirror from somebody else's machine", () => {
    const store = relaySessionStore();
    // Two rows, so `selectLocalMachineId` cannot name one and `typedHere` is out of the picture:
    // this case is about the owner and nothing else.
    store.getState().setMachines([
      { machineId: "studio", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" },
      {
        machineId: "laptop", name: "Laptop", online: true, capabilities: ["claude"],
        lastSeenAt: "2026-06-09T10:00:00Z", ownerUserId: "u-grace", ownerName: "Grace",
      },
    ]);
    mirrorTurn(store, "laptop");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(speakerOf("ship it")).toBe("Grace");
    // Named, not claimed: the fill still says these are not the reader's words.
    expect(fillOf("ship it")).toContain("bg-primary/25");
  });

  /**
   * **A second machine you own is yours**, and this is the case `typedHere` could not see: it
   * matches the machine this GUI is connected to directly, so every unattributed turn mirrored from
   * another of the reader's own hosts (§5 fan-out) was drawn as a stranger's.
   *
   * Two machines are advertised deliberately, which is what makes the case load-bearing --
   * `selectLocalMachineId` is `undefined` with more than one, so the old rule claims nothing here.
   * Compare the case three above, whose machines carry no owner and where nothing is claimed still:
   * ownership is evidence, and an unidentifiable local machine remains a guess.
   */
  it("claims a mirror from a second machine the reader owns", () => {
    const store = createSessionStore();
    const me = store.getState().userId;
    store.getState().setMachines([
      {
        machineId: "studio", name: "Studio", online: true, capabilities: ["claude"],
        lastSeenAt: "2026-06-09T10:00:00Z", ownerUserId: me, ownerName: "Me",
      },
      {
        machineId: "laptop", name: "Laptop", online: true, capabilities: ["codex"],
        lastSeenAt: "2026-06-09T10:00:00Z", ownerUserId: me, ownerName: "Me",
      },
    ]);
    mirrorTurn(store, "laptop");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(fillOf("ship it")).toContain("bg-primary");
    expect(fillOf("ship it")).not.toContain("bg-primary/25");
    // `You`, not the reader's own display name: the panel withholds the author exactly here, so the
    // one turn nobody else's transcript has to agree with keeps the shorter label.
    expect(speakerOf("ship it")).toBe("You");
  });

  /**
   * A relay too old to name an owner, or an owner row it could not read. The label says only what is
   * known -- a person typed this, not the agent -- and invents neither a name nor a stranger.
   */
  it("says an unknown user, never the role noun, when the relay named no owner", () => {
    const store = relaySessionStore();
    store.getState().setMachines([
      { machineId: "studio", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" },
      { machineId: "laptop", name: "Laptop", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" },
    ]);
    mirrorTurn(store, "laptop");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(speakerOf("ship it")).toBe("Unknown user");
  });

  /** A name the relay already sent (presence, a roster) heads the turn when the roster row has none. */
  it("names the owner from known users when the roster row carries no name", () => {
    const store = relaySessionStore();
    store.getState().setMachines([
      { machineId: "studio", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" },
      { machineId: "laptop", name: "Laptop", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z", ownerUserId: "u-grace" },
    ]);
    store.getState().rememberUsers([{ userId: "u-grace", name: "Grace" }]);
    mirrorTurn(store, "laptop");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(speakerOf("ship it")).toBe("Grace");
  });

  /**
   * **Local mode: every human turn is "You".** No relay means no other people, so a turn nobody
   * attributed - a mirror, or a chat CADRE has since taken over (tracked), whose earlier turns the
   * vendor recorded with no author - is the reader's. It used to read "Human" on a tracked one.
   */
  it("calls every human turn You in local mode, a tracked chat's unattributed turns included", () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "studio", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" },
      { machineId: "laptop", name: "Laptop", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" },
    ]);
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "created",
      summary: { sessionId: "s-1", machineId: "laptop", vendor: "claude", cwd: "/x", name: "x", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive" as const, tracked: true },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-09T10:00:00Z",
      event: { kind: "user_message", data: { text: "ship it" } },
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(speakerOf("ship it")).toBe("You");
    expect(document.body.textContent).not.toMatch(/\bHuman\b/);
  });

  /**
   * **A session that has stopped is not a session that cannot be continued.**
   *
   * The composer was gated on `status`, which is the liveness of a *binding*, and refused every
   * session whose process was gone with "This session is no longer running, so it accepts no more
   * input." The daemon's own answer to the same message is the opposite: `ops.rs::input` routes a
   * `dead` conversation to `Next::Awaken`, resumes it in place at the same id, and then delivers the
   * text. So the pane was refusing the one command the daemon would have honoured -- and every
   * mirrored transcript reaches this state five minutes after anyone last typed in it
   * (`cadre-daemon-support`'s `DEFAULT_IDLE`), which is why the report was about *many* sessions.
   */
  it("takes input on a stopped session, because the daemon resumes it on send", async () => {
    const store = createSessionStore();
    seed(store, "dead", { status: "ended" });
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);

    // `Message`, not `getByRole("textbox")`: `SessionHeader`'s rename box is one too.
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    expect(box.disabled).toBe(false);
    expect(screen.queryByRole("note", { name: "session resumes on send" })).toBeNull();

    fireEvent.change(box, { target: { value: "carry on" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    // `waitFor`: the composer awaits its (empty) attachment tasks before calling through.
    await waitFor(() => expect(controller.sendInput).toHaveBeenCalledWith("s-1", "carry on", []));
  });

  /**
   * Stopped Antigravity (`gemini`) conversations resume in place over ACP (`session/resume` /
   * `session/load`), whether CADRE spawned them or discovered them from disk, so the composer stays
   * writable and never shows the old "cannot restart" refusal.
   */
  it.each([
    ["discovered", { tracked: false }],
    ["spawned", { tracked: true }],
    ["unreported", {}],
  ])("keeps the composer live so a stopped %s Antigravity conversation can resume in place", async (_kind, extra) => {
    const store = createSessionStore();
    seed(store, "dead", { status: "ended", vendor: "gemini", ...extra });
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);

    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    expect(box.disabled).toBe(false);
    expect(document.body.textContent).not.toMatch(/cannot restart/i);
    expect(document.body.textContent).not.toMatch(/can only begin a new conversation/i);

    fireEvent.change(box, { target: { value: "pick up where we left off" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(controller.sendInput).toHaveBeenCalledWith("s-1", "pick up where we left off", []));
  });

  /**
   * **The hole `status` opened at the other end.** An `occupied` session's take-over block was
   * gated on `status === "running"` as well as on the state -- and a transcript somebody else's
   * `claude` has not written to for five minutes flips to `ended` while that process is still
   * running. The pane then dropped the occupancy sentence and the take-over, and said "no longer
   * running" about a live process instead.
   */
  it("still offers the take-over when an occupied session's transcript has gone quiet", () => {
    const store = createSessionStore();
    seed(store, "occupied", {
      status: "ended",
      tracked: false,
      occupant: { kind: "process", pid: 4821, cwd: "/home/dev/acme" },
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

    expect(screen.getByRole("button", { name: "Take over" })).toBeTruthy();
    // The composer is drawn, locked - not replaced, and not saying "no longer running".
    expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(true);
    expect(document.body.textContent).not.toMatch(/no longer running/i);
  });

  /**
   * **What the round header may say about a round nobody has reported on.**
   *
   * A mirrored transcript carries no `state_update` — the daemon's lifecycle is never fed a re-read
   * file — so the newest round of a live, human-driven session looked to the header exactly like a
   * round that stopped mid-work, and was called "cancelled" nine tool uses in. The transcript's own
   * tests drive `TranscriptThread` with `settled` in hand; these go through the pane, because the
   * pane is where `settled` is *computed*, and a test that hands it the answer proves nothing about
   * the computation.
   */
  describe("the round header over a transcript with no word on its newest round", () => {
    type Applied = Parameters<ReturnType<ReturnType<typeof createSessionStore>["getState"]>["applyEvent"]>[0];
    type Ev = Extract<Applied, { type: "session.event" }>["event"];
    function push(store: ReturnType<typeof createSessionStore>, seq: number, event: Ev) {
      store.getState().applyEvent({
        type: "session.event", sessionId: "s-1", seq, ts: `2026-06-09T10:00:${String(seq).padStart(2, "0")}Z`, event,
      });
    }
    /** A prompt and a call with no result: what a session looks like mid-tool. */
    function work(store: ReturnType<typeof createSessionStore>, from: number) {
      push(store, from, { kind: "user_message", data: { text: "run the suite" } });
      push(store, from + 1, { kind: "tool_call", data: { toolCallId: "t-1", name: "Bash", input: { command: "pnpm test" } } });
    }
    function headers(): string[] {
      return [...document.querySelectorAll("[data-round-header]")].map((el) => el.textContent ?? "");
    }
    const show = (store: ReturnType<typeof createSessionStore>) =>
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

    /**
     * **A live mirror's newest round is treated as running, not merely as not-cancelled.** Fixing
     * only the word left a person watching their terminal session in CADRE with the round folded to
     * its last tool call and a stopwatch reading "cooked for 8m 6s" that never moved. The transcript's
     * silence is not evidence the round ended; the process going away is (the next test).
     */
    it("shows a mirrored session's newest round as live: ticking, active work visible, and not cancelled", () => {
      const store = createSessionStore();
      seed(store, "occupied", { occupant: { kind: "process", pid: 4821, cwd: "/x" } });
      work(store, 1);
      show(store);
      expect(headers().length).toBeGreaterThan(0);
      expect(headers().some((row) => row.includes("cooking for"))).toBe(true);
      expect(headers().some((row) => row.includes("cooked for"))).toBe(false);
      expect(headers().some((row) => row.includes("cancelled"))).toBe(false);
      // Without text output yet, the closing tool row stays visible without auto-expanding its card.
      expect(document.querySelector('[data-round-header] button[aria-expanded="false"]')).not.toBeNull();
      expect(document.querySelector('[data-tool-call="Bash"]')).not.toBeNull();
      expect(document.querySelector("[data-tool-card]")).toBeNull();
      expect(document.querySelector("[data-round-running]")).not.toBeNull();
    });

    it("does not let edges from before a terminal resume speak for the round in flight", () => {
      // CADRE ran this conversation once, so it has edges; a person then resumed it in a terminal,
      // and everything since is mirrored. Only the newest round's silence is the question.
      const store = createSessionStore();
      seed(store, "occupied", { occupant: { kind: "process", pid: 4821, cwd: "/x" } });
      push(store, 1, { kind: "state_update", data: { state: "running" } });
      push(store, 2, { kind: "state_update", data: { state: "idle", stopReason: "end_turn" } });
      work(store, 3);
      show(store);
      expect(headers().some((row) => row.includes("cancelled"))).toBe(false);
    });

    it("does call the round cancelled once the process behind it is known gone", () => {
      const store = createSessionStore();
      seed(store, "dead");
      work(store, 1);
      show(store);
      expect(headers().some((row) => row.includes("cancelled"))).toBe(true);
    });

    it("keeps an unprobed mirrored Antigravity session live while its transcript is active and settles once ended", () => {
      // VendorLiveness has no probe for gemini, so an active Antigravity CLI mirror reports
      // state: "dead" alongside status: "running" until DEFAULT_IDLE flips status to "ended".
      const store = createSessionStore();
      seed(store, "dead", { vendor: "gemini", status: "running" });
      work(store, 1);
      show(store);
      expect(headers().some((row) => row.includes("cancelled"))).toBe(false);
      expect(document.querySelector("[data-round-running]")).not.toBeNull();

      act(() => {
        store.getState().applyEvent({
          type: "session.lifecycle",
          sessionId: "s-1",
          change: "ended",
          summary: {
            sessionId: "s-1",
            machineId: "local",
            vendor: "gemini",
            cwd: "/x",
            name: "x",
            status: "ended",
            startedAt: "2026-06-09T10:00:00Z",
            lastSeq: 2,
            state: "dead",
          },
        });
      });
      expect(headers().some((row) => row.includes("cancelled"))).toBe(true);
    });

    it("does not call a round cancelled while it waits on a permission", () => {
      // `requires_action` is not `running`, and the header used to read that as ended — over the
      // very prompt asking the reader to decide.
      const store = createSessionStore();
      seed(store, "alive");
      push(store, 1, { kind: "user_message", data: { text: "run the suite" } });
      push(store, 2, { kind: "state_update", data: { state: "running" } });
      push(store, 3, { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } });
      push(store, 4, { kind: "state_update", data: { state: "requires_action" } });
      show(store);
      expect(headers().some((row) => row.includes("cancelled"))).toBe(false);
    });

    it("lets death outrank a last word of requires_action", () => {
      const store = createSessionStore();
      seed(store, "dead");
      push(store, 1, { kind: "user_message", data: { text: "run the suite" } });
      push(store, 2, { kind: "state_update", data: { state: "running" } });
      push(store, 3, { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } });
      push(store, 4, { kind: "state_update", data: { state: "requires_action" } });
      show(store);
      expect(headers().some((row) => row.includes("cancelled"))).toBe(true);
    });
  });

  it("says why the composer is disabled for an observer", () => {
    const store = createSessionStore();
    seed(store, "alive");
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

    // `Message`, not `getByRole("textbox")`: `SessionHeader`'s rename box is one too.
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    expect(box.disabled).toBe(true);
    const described = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toMatch(/observer/i);
  });

  /**
   * **A prompt nobody can answer any more must stop offering to be answered.**
   *
   * This is the defect the `permission_withdrawn` event exists for. The session is still `running`,
   * so none of the older guards (ended, read-only, observer) applies; the gate's deadline denied the
   * tool call ten minutes ago and the buttons were still live.
   */
  it("replaces the buttons with the reason when a request is withdrawn", () => {
    const store = createSessionStore(); seed(store, "alive");
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
      event: { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 2, ts: "2026-06-09T10:10:01Z",
      event: {
        kind: "permission_withdrawn",
        data: { requestId: "r-1", cause: "expired", reason: "nobody answered within 600s, so Bash was refused" },
      },
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
    // ...and it says why, rather than vanishing and leaving the reader to wonder what they missed.
    // Twice, deliberately: the pinned bar (which is where the buttons were) and the transcript line
    // that a reader scrolling back will find at the point it happened.
    expect(screen.getAllByText(/nobody answered within 600s/).length).toBeGreaterThanOrEqual(1);
    // Never phrased as somebody's decision: there is no one to name.
    expect(screen.queryByText(/Denied by/)).toBeNull();
    expect(screen.queryByText(/Approved by/)).toBeNull();
  });

  /**
   * The bar picks the *latest* request that is still a question, so the withdrawn one here is the
   * newer of the two. Withdrawing the older one would prove nothing: the search runs newest-first,
   * so it would skip it either way.
   */
  it("falls back to an older open request when the newest was withdrawn", async () => {
    const store = createSessionStore(); seed(store, "alive");
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
      event: { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 2, ts: "2026-06-09T10:00:02Z",
      event: { kind: "permission_request", data: { requestId: "r-2", tool: "Write" } },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 3, ts: "2026-06-09T10:00:03Z",
      event: { kind: "permission_withdrawn", data: { requestId: "r-2", cause: "expired", reason: "it expired" } },
    });
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByText("Permission requested: Bash")).toBeDefined();
    const allow = screen.getByRole("button", { name: "Allow" }) as HTMLButtonElement;
    await waitFor(() => expect(allow.disabled).toBe(false));
    fireEvent.click(allow);
    expect(controller.decide).toHaveBeenCalledWith("s-1", "r-1", "allow");
  });

  // #998 §4: an occupied mirror that an older daemon still reports `ended` is running. The list
  // shows it running, so the panel must name the occupant rather than say the session ended.
  it("explains a permission_request on an occupied session reported ended as occupied, not ended", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "ended",
      summary: { sessionId: "s-1", machineId: "local", vendor: "codex", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "occupied" as const, tracked: false },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-09T10:00:00Z",
      event: { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByText(/Something outside CADRE is running this session/)).toBeDefined();
    expect(screen.queryByText(/decision no longer applicable/)).toBeNull();
  });

  it("shows the disabled note (not an Allow button) for a permission_request on an ended session", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "ended",
      summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive" as const },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-09T10:00:00Z",
      event: { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByText(/decision no longer applicable/)).toBeDefined();
    expect(screen.queryByText("Allow")).toBeNull();
  });
});

/**
 * `chat | terminal | diff`, and the one entry in it that is not free.
 *
 * The terminal is gated on the live binding being a PTY, exactly as the diff is gated on a worktree
 * plus a VCS that reports file status (§7.1). *Entering* PTY mode is a different act: it is a T1
 * rebind that restarts the agent, and the design says in as many words that it "cannot be a silent
 * toggle" - so the button that does it has to ask first, and the protocol backs that up by making the
 * daemon refuse a restart the caller did not consent to.
 */
describe("the chat | terminal | diff switch", () => {
  function views(): string[] {
    return [...screen.getByRole("group", { name: "session views" }).querySelectorAll("button")].map(
      (button) => button.textContent ?? "",
    );
  }

  function panel(
    store: ReturnType<typeof createSessionStore>,
    controller: Controller,
    props: { kind?: "chat" | "terminal" | "diff"; onOpenView?: (kind: "chat" | "terminal" | "diff") => void } = {},
  ) {
    return render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" kind={props.kind ?? "chat"} onOpenView={props.onOpenView ?? vi.fn()} />
      </AppProvider>,
    );
  }

  const PROJECT: ProjectInfo = {
    projectId: "p-1",
    machineId: "local",
    name: "cadre",
    path: "/x",
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: {
        isolation: "worktree", branches: true, aheadBehind: true, merge: true,
        fileStatus: true, stage: false, needsConnection: false,
      },
    },
    health: "ok",
  };

  it("renders no switch at all for a session with only one view", () => {
    // A switch with one entry is noise: it offers no destination and says nothing the tab title does
    // not. An observer is the case that still has one - they may not rebind, so there is no terminal
    // to go to and the note beside it says why.
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "presence", sessionId: "s-1", viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
    });
    panel(store, noop());
    expect(screen.queryByRole("group", { name: "session views" })).toBeNull();
  });

  it.skipIf(PTY_GATED)("offers the terminal as the way *in*, not only once the binding already is one", () => {
    /**
     * **The switch is the entry point now.** It used to list `Terminal` only while `mode === "pty"`,
     * so reaching a terminal went through a separate "Run in a terminal…" button and its
     * confirmation dialog - two controls for one destination, and the switch beside them implying
     * the terminal did not exist. Asking for the view is the request; the rebind rides along.
     */
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    panel(store, noop());
    expect(views()).toEqual(["Chat", "Terminal"]);
  });

  it("still offers it once the binding is a pty", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    panel(store, noop());
    expect(views()).toEqual(["Chat", "Terminal"]);
  });

  it("orders the switch chat | terminal | diff when a session has both", () => {
    const store = createSessionStore();
    seed(store, "alive", { mode: "pty", projectId: "p-1", worktreeId: "w-1" });
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
    panel(store, noop());
    expect(views()).toEqual(["Chat", "Terminal", "Diff"]);
  });

  it("marks the view the reader is looking at, and leaves it reachable by keyboard", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    panel(store, noop(), { kind: "terminal" });
    const terminal = screen.getByRole("button", { name: "Terminal" });
    expect(terminal.getAttribute("aria-current")).toBe("page");
    // Not `disabled`: a disabled control leaves the tab order, so the entry the reader is on would
    // be the one they could not reach.
    expect(terminal.hasAttribute("disabled")).toBe(false);
  });

  it("keeps the current entry listed after its own condition stops holding", () => {
    // A terminal tab whose binding has gone back to sdk still has to say where the reader is; an
    // entry that vanished would leave the switch disagreeing with the pane above it.
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    panel(store, noop(), { kind: "terminal" });
    expect(views()).toEqual(["Chat", "Terminal"]);
  });

  it("switches the view of this pane, without opening a second tab", () => {
    // `onOpenView` is the pane's own setter (`workbench/panes.tsx`), not an `openEditor`. Chat and
    // terminal are two views of one editor, so switching cannot produce a tab.
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    const onOpenView = vi.fn();
    panel(store, noop(), { onOpenView });
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    expect(onOpenView).toHaveBeenCalledWith("terminal");
  });
});

/**
 * Entering PTY mode - **as a view switch, with no dialog in front of it**.
 *
 * The consent surface that used to live here ("Run this agent in a terminal?", with three
 * consequences and a size picker) is gone, and the reasoning is worth recording because two of its
 * three arguments expired rather than being overruled. Approvals no longer move into the TUI - a
 * `PreToolUse` hook raises the same `permission_request`, so `PermissionPrompt`, 3c routing and 3e
 * escalation all work in a terminal - and the size is no longer fixed, because `pty.resize` fits the
 * terminal to the pane. What is left is that the agent process restarts *losslessly* and that the
 * transcript arrives a block at a time, which is information rather than a decision, and is stated
 * where the terminal opens.
 *
 * **What did not become silent is the one case that stops somebody else's process**, and that
 * distinction is the whole of this block: `occupied` still shows a take-over control and still warns
 * about the process it will stop. The daemon-side consent tier is untouched - the client still sends
 * `acceptTier: "T1"`, and the daemon still computes the real tier and refuses anything above it.
 */
describe("entering PTY mode", () => {
  function panel(store: ReturnType<typeof createSessionStore>, controller: Controller, onOpenView = vi.fn()) {
    render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" onOpenView={onOpenView} />
      </AppProvider>,
    );
    return onOpenView;
  }

  it.skipIf(PTY_GATED)("rebinds and switches the view on one click, with nothing to confirm", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    const controller = noop();
    const onOpenView = panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));

    // Both halves, in the order §7.1 sets out: the rebind (T1, restarts the process) and the view
    // switch (free). No size: the terminal fits the pane it opens in.
    expect(controller.enterPtyMode).toHaveBeenCalledWith("s-1");
    expect(onOpenView).toHaveBeenCalledWith("terminal");
  });

  it.skipIf(PTY_GATED)("asks nothing, and offers no size to choose", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    panel(store, noop());
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    expect(screen.queryByText("Run this agent in a terminal?")).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "terminal size" })).toBeNull();
  });

  it.skipIf(PTY_GATED)("awakens a dead conversation into a terminal, which nothing here used to offer", () => {
    /**
     * The gap this closes. `canEnterPty` used to require `alive`, so a conversation nothing was
     * running offered no way into a terminal at all - while the note beside it read "opening a
     * terminal resumes it here, in place", promising something no control on the pane could do. The
     * daemon has always been able to: `doRebind` awakens a `dead` discovered conversation *into the
     * mode asked for* rather than refusing.
     */
    const store = createSessionStore(); seed(store, "dead", { mode: undefined });
    const controller = noop();
    const onOpenView = panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));

    expect(controller.enterPtyMode).toHaveBeenCalledWith("s-1");
    expect(onOpenView).toHaveBeenCalledWith("terminal");
  });

  it("does not restart a second time when the switch is clicked again mid-rebind", () => {
    /**
     * The window this closes is real and short: the pane switches to the terminal view at once
     * while the rebind is in flight, so for the second or two the restart takes the summary still
     * says `sdk` and `canEnterPty` is still true. The current entry stays clickable on purpose - a
     * disabled control leaves the tab order, and the entry the reader is *on* must stay reachable -
     * so an impatient second click would have torn the agent down and started it again.
     */
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    const controller = noop();
    render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" kind="terminal" onOpenView={vi.fn()} />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));

    expect(controller.enterPtyMode).not.toHaveBeenCalled();
  });

  it("does not rebind a session that is already in a terminal - it just shows it", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    const controller = noop();
    const onOpenView = panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));

    // A rebind here would restart the agent to arrive where it already is.
    expect(controller.enterPtyMode).not.toHaveBeenCalled();
    expect(onOpenView).toHaveBeenCalledWith("terminal");
  });

  it("does not offer it for a session another process is running - that is a take-over", () => {
    // **The distinction this whole change turns on.** Switching view is silent for a conversation
    // that is ours or nobody's; stopping somebody else's process is not a view change, so it keeps
    // a named control and the sentence that says what it will stop - **at the composer**, where
    // the reader looks for "why can I not type", and nowhere else. The view bar used to carry a
    // second copy of both, and two copies of one warning read as two warnings.
    const store = createSessionStore();
    seed(store, "occupied", { mode: undefined, occupant: { kind: "process", pid: 4821, cwd: "/x" } });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();
    expect(screen.queryByLabelText("terminal unavailable")).toBeNull();
    // One control, over the composer, and it names the process it is about.
    const regions = screen.getAllByRole("button", { name: /take over/i });
    expect(regions).toHaveLength(1);
    expect(screen.getByText("This session is running in another program.")).toBeTruthy();
  });

  it("does not offer it to an observer, who may not change the binding", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "presence", sessionId: "s-1", viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
    });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();
  });

  it("does not offer it on an ended session, which has nothing to restart", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "ended",
      summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive" as const, mode: "sdk" },
    });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();
  });

  it("does not offer it against a daemon that predates the split", () => {
    // No `mode` on an `alive` summary means the daemon has no binding concept at all, so a rebind
    // would be refused as an unknown command rather than doing anything. The mode is read only where
    // it means something - while the session is alive - and `undefined` there keeps that one meaning.
    const store = createSessionStore(); seed(store, "alive");
    panel(store, noop());
    expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();
  });
});

/**
 * Each of those refusals, *said out loud*.
 *
 * The block above is the whole of what this pane used to do about them: hide the button and render
 * nothing in its place. The view bar only appears when it has an action to hold, so a mirror - which
 * is most of a real roster, since every `claude` or `codex` a human starts in a terminal becomes one
 * - showed no switch, no button and no sentence. That was reported as "where is the terminal / chat
 * switch, I cannot find it", and it was unanswerable from the screen: an absent control and a broken
 * one look the same.
 *
 * The gates are not loosened here - the daemon enforces every one of them - so these tests assert the
 * *explanation*, and that the one refusal with an escape offers it.
 */
describe("saying why there is no terminal", () => {
  function panel(store: ReturnType<typeof createSessionStore>, controller: Controller) {
    render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" onOpenView={vi.fn()} />
      </AppProvider>,
    );
  }

  function note(): HTMLElement | null {
    return screen.queryByLabelText("terminal unavailable");
  }

  /**
   * The badge on the title row, opened.
   *
   * Three of the sentences this block used to assert on the bar live here now: the reasons that hold
   * whatever anybody does (`cli-missing`, `no-pty-adapter`, the Preview gate) are properties of the
   * *mode* rather than of this moment, and as a bar they were an unchanging paragraph above every
   * transcript. The assertions kept their shape and moved with them, which is the point - moving a
   * sentence out of the way must not be a way of deleting it.
   */
  function openModeBadge(): HTMLElement {
    fireEvent.click(screen.getByRole("button", { name: /interface mode/i }));
    return screen.getByRole("group", { name: /interface/i });
  }

  /**
   * An occupied session is **not** a terminal refusal, and the bar no longer says anything about
   * it. The explanation and the take-over live over the composer, where a reader looks for "why can
   * I not type here". This used to be asserted on the bar; it moved with the sentence, which is the
   * point - moving a sentence must not be a way of deleting it.
   */
  it("names the process holding a session over the composer, once, and takes it over from there", () => {
    const store = createSessionStore();
    seed(store, "occupied", { mode: undefined, occupant: { kind: "process", pid: 4821, cwd: "/x" } });
    const controller = noop();
    panel(store, controller);

    expect(note()).toBeNull();
    // One control for one command. The bar's copy is gone, so a double guard has nothing to pair.
    expect(screen.getAllByRole("button", { name: /take over/i })).toHaveLength(1);
    const region = screen.getByRole("button", { name: "Take over" });
    fireEvent.click(region);
    // The pid, not a category. CADRE knows which process it is about to stop, so it says so - and
    // it says where it is working, which is how a reader finds the window.
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toMatch(/being run by process 4821, working in \/x/);
    expect(dialog.textContent).toMatch(/asks the program to finish what it is writing and exit/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Take over" }));
    expect(controller.takeover).toHaveBeenCalledWith("s-1", false, false);
    // ...and it is acknowledged as sent on the region, which stays focusable for the dialog's
    // focus restore (the guard against a second send is the dialog's dead confirm).
    expect(screen.getByRole("button", { name: "Take over" }).getAttribute("aria-busy")).toBe("true");
  });

  /**
   * The sentence that prompted this whole distinction: a signal CADRE found but cannot attribute
   * must not be described as one it can. It says *appears*, and it does not promise to stop anything.
   *
   * And it says it in the catalog's words. `occupant.detail` is the daemon's own English, written
   * for a log line, and it used to be rendered here as the caveat - so the reader got "cannot tell
   * which one" twice, once translated and once not. Now the detail stays on the wire.
   */
  it("says a process was found but unidentifiable, without promising to stop it, and without the daemon's log line", () => {
    const store = createSessionStore();
    seed(store, "occupied", {
      mode: undefined,
      occupant: { kind: "unnamed", detail: "a codex process holds this conversation's writer lock" },
    });
    panel(store, noop());
    expect(note()).toBeNull();
    const region = screen.getByRole("button", { name: "Take over" });
    expect(region.textContent).not.toMatch(/writer lock/);
    fireEvent.click(region);
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toMatch(/cannot tell which one/i);
    expect(dialog.textContent).toMatch(/close this conversation in that program first/i);
    expect(dialog.textContent).not.toMatch(/stops process/i);
    expect(dialog.textContent).not.toMatch(/writer lock/);
  });

  it.skipIf(PTY_GATED)("tells an observer it is their role, and does not offer them a takeover that would be refused", () => {
    // `manager.ts` refuses takeover for observers too ("observer role is read-only"), so offering it
    // here would be exactly the invitation-to-be-refused that hiding the buttons was meant to avoid.
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "presence", sessionId: "s-1", viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
    });
    panel(store, noop());

    expect(note()?.textContent).toMatch(/collaborator/i);
    expect(within(note()!).queryByRole("button")).toBeNull();
  });

  it.skipIf(PTY_GATED)("names the daemon when the daemon is what cannot say how the session runs", () => {
    const store = createSessionStore(); seed(store, "alive");
    panel(store, noop());
    expect(note()?.textContent).toMatch(/daemon/i);
  });

  it.skipIf(PTY_GATED)("says nothing when the switch is there to be pressed", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    panel(store, noop());
    expect(screen.getByRole("button", { name: "Terminal" })).toBeDefined();
    expect(note()).toBeNull();
  });

  it.skipIf(PTY_GATED)("says nothing about a dead conversation, which the switch now simply opens", () => {
    // This used to read "Nothing is running this conversation. Opening a terminal resumes it here,
    // in place" - a promise with no control behind it, because the terminal entry was hidden for a
    // `dead` session. The control exists now, so the sentence is not needed.
    const store = createSessionStore(); seed(store, "dead", { mode: undefined });
    panel(store, noop());
    expect(note()).toBeNull();
    expect(screen.getByRole("button", { name: "Terminal" })).toBeDefined();
  });

  it("says nothing when the session is already in a terminal - the switch is the answer", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    panel(store, noop());
    expect(note()).toBeNull();
  });

  it("says nothing about an ended session, which the composer already explains", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "ended",
      summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "occupied" as const, mode: undefined },
    });
    panel(store, noop());
    expect(note()).toBeNull();
  });

  /**
   * The per-vendor limitation the liveness design §7 says "must be reported, not hidden" — and which
   * this pane was the surface hiding.
   *
   * A `dead` Codex conversation satisfied every gate above (running, collaborator, not occupied,
   * dead and therefore awakenable), so the switch offered `Terminal` exactly as it does for Claude.
   * There is no Codex PTY adapter, so the daemon refuses — into the **chat** transcript, which is
   * the tab the reader has just left. What is on screen is a terminal pane waiting for a terminal
   * that is never coming, which reads as a bug in CADRE rather than a boundary of it.
   */
  it("does not offer a terminal for a vendor CADRE has no terminal adapter for", () => {
    const store = createSessionStore(); seed(store, "dead", { vendor: "codex", mode: undefined });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();
  });

  /**
   * **The sentence D9 rewrote, asserted for both vendors because it is no longer about the vendor.**
   *
   * It read "Codex cannot run in a terminal: CADRE has no terminal adapter for it … a known limitation
   * of CADRE", which was true of Codex and, the moment `pty` was gated for every vendor, was shown to
   * Claude readers as well - where "CADRE has no terminal adapter" is simply wrong. The adapter exists,
   * compiles and is tested; it is held back for Preview because its approval hook can fail open.
   *
   * What the copy still has to do is unchanged, which is why the assertions keep their shape: name a
   * decision rather than a breakage, say what the conversation can be instead, and close off the three
   * instincts "no adapter" provokes - retry, another machine, file a bug.
   *
   * **Where it is said changed, and that is what the first two assertions are.** Since D9 this arm was
   * every chat session's arm, so the paragraph was a standing banner over every transcript - four lines
   * of unchanging product policy above the thing the reader opened the tab for. It is on the mode badge
   * beside the title now, and the rest of this test is the guarantee that "out of the way" did not
   * quietly become "gone".
   */
  it("keeps the terminal gate off the transcript and says all of it on the mode badge", () => {
    for (const vendor of ["codex", "claude"] as const) {
      const store = createSessionStore(); seed(store, "dead", { vendor, mode: undefined });
      const { unmount } = render(
        <AppProvider value={{ store, controller: noop() }}>
          <SessionPanel sessionId="s-1" onOpenView={vi.fn()} />
        </AppProvider>,
      );
      expect(note()).toBeNull();
      expect(document.body.textContent).not.toMatch(/not available in this release/i);

      const text = openModeBadge().textContent ?? "";
      expect(text).toMatch(/not available in this release/i);
      expect(text).toMatch(/chat binding/i);
      expect(text).toMatch(/same on every machine running this build/i);
      expect(text).not.toMatch(/CADRE has no terminal adapter/i);
      unmount();
    }
  });

  /**
   * **The ordering, and the half of it D9 inverted.**
   *
   * This asserted the opposite - the limitation *instead of* the pid, on the argument that answering
   * "why is there no terminal" with "stop that process" points at a route ending in the same place.
   * That argument still holds on its own terms, but once `pty` was gated for every vendor the
   * unsupported arm became *every* session's arm and took the pid and the take-over button out of the
   * pane with it. Two controls send `session.takeover` deliberately and are guarded together
   * (`session-panel-a11y.spec.ts`), and this note is the only place the pane names the process it would
   * stop: `scenarios.spec.ts` caught its loss end to end.
   *
   * So both are still said - and the split is now by *surface* rather than by clause order. The
   * occupancy sentence lives **above the composer** (it moved off this bar once the bar and the
   * composer were found saying it twice on one screen), beside the button that stops the process.
   * The gate half went with the rest of the gate copy onto the badge, where it is reachable from
   * every session rather than only from the arm a reader happened to land in - so both assertions
   * are still here, pointing at two surfaces, and the bar is asserted *empty* of it.
   */
  it("names the process above the composer and leaves the gate to the badge, with nothing on the bar", () => {
    const store = createSessionStore();
    seed(store, "occupied", { vendor: "codex", mode: undefined, occupant: { kind: "process", pid: 4821, cwd: "/x" } });
    panel(store, noop());
    expect(note()).toBeNull();
    const region = screen.getByRole("button", { name: "Take over" });
    // Not a copy of the gate either: that is the banner this change removed.
    expect(region.textContent).not.toMatch(/not available in this release/i);
    // ...and the reader is still not invited to take over for a terminal they will not get.
    expect(openModeBadge().textContent).toMatch(/not available in this release/i);
  });

  /**
   * ...and only the **product-wide** reason is said alongside the occupancy, which is the other half of
   * that decision.
   *
   * Appending a machine diagnosis instead reads as a contradiction: "something outside CADRE is running
   * this session (pid 4821)" beside "this machine cannot run Claude at all, so there is nothing to
   * attach a terminal to" asserts that the vendor is both running and unrunnable. The state is
   * reachable rather than hypothetical - a daemon whose `PATH` does not find the executable the user's
   * shell does - so the note says the occupancy and leaves the launch failure to the daemon's own
   * refusal if a take-over is actually attempted.
   */
  it("does not answer an occupancy with a machine diagnosis that contradicts it", () => {
    const said = "Claude Code was not found on PATH (looked for claude.exe).";
    const store = createSessionStore();
    seed(store, "occupied", { mode: undefined, occupant: { kind: "process", pid: 4821, cwd: "/x" } });
    store.getState().setMachines([{
      machineId: "local", name: "This machine", online: true, lastSeenAt: "",
      capabilities: [], adapters: [{ vendor: "codex", mode: "sdk" }],
      unavailable: [{ vendor: "claude", reason: said }],
    }]);
    panel(store, noop());
    expect(screen.getByRole("button", { name: "Take over" })).toBeTruthy();
    expect(screen.getByText("This session is running in another program.")).toBeTruthy();
    expect(document.querySelector("[data-occupied-composer-notice]")!.textContent).not.toMatch(/cannot run Claude at all/i);
    expect(document.body.textContent).not.toContain(said);
  });

  /**
   * And over the role, for the original reason and a sharper one than when it was written: "only a
   * collaborator can run this in a terminal" is **false** while `pty` is gated - no collaborator can
   * either - so it would send an observer to ask for a role that will not help. It used to be false
   * only for Codex; it is now false for every vendor, which is why this asserts it for `claude`.
   */
  it("still refuses to blame an observer's role, and answers them from the badge instead", () => {
    const store = createSessionStore(); seed(store, "alive", { vendor: "claude", mode: "sdk" });
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "presence", sessionId: "s-1", viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
    });
    panel(store, noop());
    // The unsupported arm still outranks the observer arm - it just renders nothing now, so the
    // false sentence is absent for the same reason it was before rather than for a new one.
    expect(note()).toBeNull();
    expect(document.body.textContent).not.toMatch(/Only a collaborator can run this in a terminal/i);
    expect(openModeBadge().textContent).toMatch(/not available in this release/i);
  });

  /**
   * **A machine that has advertised beats the constant**, so a static table cannot make a real
   * capability unreachable. `adapters` is what the daemon says it can execute; a client-side list of
   * terminal-capable vendors is only the fallback for a daemon that predates the field, and reading
   * it as authoritative would hide a PTY adapter somebody has actually registered.
   */
  it("believes a daemon that advertises a codex terminal over the client's own table", () => {
    const store = createSessionStore(); seed(store, "dead", { vendor: "codex", mode: undefined });
    store.getState().setMachines([{
      machineId: "local", name: "This machine", online: true, lastSeenAt: "",
      capabilities: ["codex"], adapters: [{ vendor: "codex", mode: "sdk" }, { vendor: "codex", mode: "pty" }],
    }]);
    panel(store, noop());
    expect(screen.getByRole("button", { name: "Terminal" })).toBeDefined();
    expect(note()).toBeNull();
  });

  /**
   * The other half of the same field, and the case that used to be a daemon refusal arriving after
   * the click: this machine's `node-pty` failed to load, so *this* daemon has no Claude terminal.
   * Named by machine, because Claude terminals exist and another machine may well have one.
   */
  it.skipIf(PTY_GATED)("blames the machine, not the vendor, when a claude daemon advertises no pty adapter", () => {
    const store = createSessionStore(); seed(store, "dead", { vendor: "claude", mode: undefined });
    store.getState().setMachines([{
      machineId: "local", name: "This machine", online: true, lastSeenAt: "",
      // `claude` in `capabilities` is what makes `node-pty` the honest diagnosis: this machine
      // resolved the CLI and still registered no PTY adapter.
      capabilities: ["claude"], adapters: [{ vendor: "claude", mode: "sdk" }],
    }]);
    panel(store, noop());
    expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();
    // On the badge, with the other two reasons - see `SessionModeBadge.test.tsx`, which covers the
    // same case without the pane around it.
    const said = openModeBadge().textContent ?? "";
    expect(said).toMatch(/This machine can run Claude, but not in a terminal/i);
    expect(said).toMatch(/node-pty/);
    expect(said).toMatch(/Another machine may still offer one/i);
    expect(said).not.toMatch(/known limitation of CADRE/i);
  });

  /**
   * The third reason, on the pane that offers the rebind.
   *
   * A machine that cannot launch the CLI advertises no `claude/pty` pair either - the probe drops
   * both - so this pane used to answer "why is there no Terminal button" with `node-pty`, which is a
   * native-module hunt for somebody who has simply never installed Claude Code. `capabilities` is
   * what separates the two, and `unavailable` carries the daemon's own words about it.
   */
  it("names the missing CLI, not node-pty and not the Preview gate, when the machine cannot launch the vendor at all", () => {
    const said = "Claude Code was not found on PATH (looked for claude.exe). Install Claude Code, or set CADRE_CLAUDE_PATH.";
    const store = createSessionStore(); seed(store, "dead", { vendor: "claude", mode: undefined });
    store.getState().setMachines([{
      machineId: "local", name: "This machine", online: true, lastSeenAt: "",
      capabilities: [], adapters: [{ vendor: "codex", mode: "sdk" }],
      unavailable: [{ vendor: "claude", reason: said }],
    }]);
    panel(store, noop());
    expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();
    /**
     * **No longer `skipIf(PTY_GATED)`, and that is the point of asserting it here.** `cli-missing` is
     * resolved *before* the gate is consulted (`terminalAvailability` reads `vendorAvailability`
     * first), so this arm is reachable while the gate stands - which makes it the case that proves
     * the badge does not answer every chat session with the Preview paragraph.
     */
    const badge = openModeBadge().textContent ?? "";
    expect(badge).toMatch(/This machine cannot run Claude at all/i);
    expect(badge).toMatch(/nothing to attach a terminal to/i);
    expect(badge).toContain(said);
    expect(badge).not.toMatch(/node-pty/);
    expect(badge).not.toMatch(/known limitation of CADRE/i);
    expect(badge).not.toMatch(/not available in this release/i);
  });

  it.skipIf(PTY_GATED)("still offers the terminal for the vendor that has one", () => {
    const store = createSessionStore(); seed(store, "dead", { vendor: "claude", mode: undefined });
    panel(store, noop());
    expect(screen.getByRole("button", { name: "Terminal" })).toBeDefined();
    expect(note()).toBeNull();
  });
});

/**
 * **Issue #251: an observer was offered every control that takes the session over.**
 *
 * Severity first, because the fix differs: the daemon **refuses** all three of them. `session.takeover`
 * runs `refuse_observer` as the first thing inside its `with_state`, above the routing that decides
 * between taking the lease, awakening a dead conversation and stopping the process holding an occupied
 * one - so all three routes are behind it - and `turn.acquire` has its own. This is therefore a
 * **UI-honesty** defect and not an authorization hole: nothing was ever seized. What the reader got was
 * a button that changed nothing, and then "observer role is read-only" in the transcript seconds later.
 * Learning your role from an error message is the defect being fixed.
 *
 * The gates are the daemon's and stay the daemon's - these tests assert only what the pane *says* and
 * *offers*, which is the half a client can be wrong about. They are paired with their collaborator
 * counterparts on purpose: an assertion that a control is absent passes just as well when the pane is
 * broken, so each one is next to the case that proves the control exists at all.
 */
describe("controls an observer's role forbids", () => {
  function panel(store: ReturnType<typeof createSessionStore>, controller: Controller) {
    render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" onOpenView={vi.fn()} />
      </AppProvider>,
    );
  }

  /** The role the daemon reports for this reader, which is where the pane's answer comes from. */
  function asRole(store: ReturnType<typeof createSessionStore>, role: "owner" | "collaborator" | "observer"): void {
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "presence", sessionId: "s-1", viewers: [{ userId: "u-me", name: "Me", role }],
    });
  }

  function occupiedSeed(store: ReturnType<typeof createSessionStore>): void {
    seed(store, "occupied", { mode: undefined, occupant: { kind: "process", pid: 4821, cwd: "/x" } });
  }

  it("offers an observer no take-over on an occupied session, and says the role is why", () => {
    const store = createSessionStore();
    occupiedSeed(store);
    asRole(store, "observer");
    panel(store, noop());

    // Nothing that sends `session.takeover` - no "Take over", and no "click to take over" region
    // over the composer. Queried by text rather than by role so a `disabled` button would fail
    // this too: the point is not to offer the seizure, not to offer it greyed out.
    expect(screen.queryByText(/take over/i)).toBeNull();
    // The composer is still drawn, locked - the observer gets the same pane, minus the control.
    expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(true);
    // ...and the reason is the role, named, with the way out of it. "Nothing here" is what a broken
    // render looks like; this is the difference.
    const said = screen.getByLabelText("takeover unavailable").textContent ?? "";
    expect(said).toMatch(/your role on this machine is observer/i);
    expect(said).toMatch(/an owner can make you a collaborator/i);
  });

  /**
   * **Which process holds the conversation survives the fix**, and that is deliberate rather than
   * incidental: it is the answer to "why is this read-only", it is true whatever role the reader
   * holds, and it is the one fact this pane knows that the reader cannot find out anywhere else. What
   * goes is the *caveat*, because the caveat describes what the button does to that process and there
   * is no longer a button.
   */
  it("still names the process to an observer, without promising to stop it", () => {
    const store = createSessionStore();
    occupiedSeed(store);
    asRole(store, "observer");
    panel(store, noop());

    expect(screen.getByText("This session is running in another program.")).toBeTruthy();
    // Said once. The bar used to repeat it, and no longer says anything about an occupied session.
    expect(screen.queryByLabelText("terminal unavailable")).toBeNull();
    // The promise the absent button would have made, made nowhere.
    expect(document.body.textContent).not.toMatch(/asks the program to finish/i);
  });

  /**
   * The other side of the pair, and the falsifier for the two above: a collaborator's pane is
   * unchanged, control and all. Without this, deleting the control outright would pass.
   */
  it("still offers a collaborator the take-over, once, and acknowledges the send", () => {
    const store = createSessionStore();
    occupiedSeed(store);
    asRole(store, "collaborator");
    const controller = noop();
    panel(store, controller);

    expect(screen.queryByLabelText("takeover unavailable")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Take over" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Take over" }));
    expect(controller.takeover).toHaveBeenCalledWith("s-1", false, false);
    // Acknowledged as sent rather than left looking clickable.
    expect(screen.getByText(/Stopping that process/)).toBeDefined();
  });

  /**
   * The keyboard row, which is the same defect through a different button.
   *
   * "Take the keyboard" is `turn.acquire` and "Take the keyboard from X" ends in
   * `session.takeover { force: true }` - literally the command the block under the transcript sends.
   * Gating one and not the other would have left the pane offering an observer a forced take-over
   * while its own composer told them they cannot send.
   */
  it("offers an observer neither the keyboard nor the keyboard somebody else holds", () => {
    const store = createSessionStore();
    seed(store, "alive");
    asRole(store, "observer");
    panel(store, noop());

    expect(screen.queryByText("Take the keyboard")).toBeNull();
    const row = screen.getByLabelText("keyboard");
    expect(row.textContent).toMatch(/only a collaborator can hold the keyboard/i);

    // ...and with a holder, where the control is the *forced* take-over rather than an acquire.
    act(() => {
      store.getState().applyEvent({
        type: "turn", sessionId: "s-1", holder: { userId: "user-bea", name: "Bea" },
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
    });
    expect(screen.queryByText("Take the keyboard from Bea")).toBeNull();
    // Who holds it is still said: information an observer wants and cannot act on wrongly.
    expect(screen.getByLabelText("keyboard").textContent).toMatch(/Bea holds the keyboard/);
  });

  /** The pair for that one: a collaborator's keyboard row is untouched. */
  it("still offers a collaborator the keyboard, and the keyboard Bea holds", () => {
    const store = createSessionStore();
    seed(store, "alive");
    asRole(store, "collaborator");
    panel(store, noop());
    expect(screen.getByText("Take the keyboard")).toBeDefined();

    act(() => {
      store.getState().applyEvent({
        type: "turn", sessionId: "s-1", holder: { userId: "user-bea", name: "Bea" },
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
    });
    expect(screen.getByText("Take the keyboard from Bea")).toBeDefined();
  });

  /**
   * **The confirmation must not outlive the role that opened it**, and nothing else here can reach
   * this state: every other test in this block is an observer *before* the first render, so
   * `takingLease` is never true and the `!isObserver` clause on that guard is inert to them. An
   * independent review pass caught exactly that - the clause could be deleted with the whole suite
   * still green - which is the shape of a test that names a behaviour without pinning it.
   *
   * The state is reachable: a collaborator opens "Take the keyboard from Bea", reads the sentence,
   * and an owner demotes them while it is on screen. `Take it` would otherwise still send
   * `session.takeover { force: true }`.
   *
   * Focus is asserted too, because unmounting a dialog under a reader is how the a11y defect this
   * strip was built to fix comes back: the strip's cleanup restores to `fallbackFocus`, the keyboard
   * row, since the button it came from has itself been replaced by the role sentence.
   */
  it("closes the take-the-keyboard confirmation if the reader is demoted while it is open", () => {
    const store = createSessionStore();
    seed(store, "alive");
    asRole(store, "collaborator");
    const controller = noop();
    panel(store, controller);
    act(() => {
      store.getState().applyEvent({
        type: "turn", sessionId: "s-1", holder: { userId: "user-bea", name: "Bea" },
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
    });
    // Focused before the click, as the confirmation's own focus tests do: `fireEvent.click` does not
    // move focus, where a real click focuses the control first - and this strip records *where focus
    // came from* on mount to decide where to hand it back.
    const opener = screen.getByText("Take the keyboard from Bea");
    act(() => { opener.focus(); });
    fireEvent.click(opener);
    expect(screen.getByRole("alertdialog")).toBeDefined();

    act(() => { asRole(store, "observer"); });

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByText("Take it")).toBeNull();
    expect(controller.takeover).not.toHaveBeenCalled();
    // Not stranded on `<body>`: the row is where the answer to "who holds the keyboard" now is.
    expect(document.activeElement).toBe(screen.getByLabelText("keyboard"));
  });

  /**
   * **A demotion must not strand a live lease.** `turn.release` is gated on *holding* the lease and
   * not on a role (`manager.rs`'s `TurnRelease` arm), so a collaborator who was holding the keyboard
   * when they were made an observer can still hand it back - and has to be able to, or the session
   * keeps a lease nobody can release until it expires. This is why the role branch sits *after*
   * `iHoldIt` rather than in front of the whole row.
   */
  it("lets an observer who still holds the keyboard release it", () => {
    const store = createSessionStore();
    seed(store, "alive");
    asRole(store, "observer");
    const controller = noop();
    panel(store, controller);
    act(() => {
      store.getState().applyEvent({
        type: "turn", sessionId: "s-1", holder: { userId: "u-me", name: "Me" },
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
    });

    fireEvent.click(screen.getByText("Release"));
    expect(controller.releaseTurn).toHaveBeenCalledWith("s-1");
  });
});

/**
 * **There is no "change the terminal's size" surface any more, and this note is what is left of it.**
 *
 * A whole describe block lived here: a "Terminal size…" button, a confirmation naming the restart,
 * a preset list marking the size the binding was on, and a refusal to restart for the size it was
 * already running at. All of it existed because §7.3 made the size a property of the binding, so
 * changing it was the same T1 rebind entering PTY mode is - the agent torn down and the CLI brought
 * back under a new pseudo-terminal. `pty.resize` removes the premise: the terminal follows the pane
 * of whoever may write to it, arbitrated by the turn lease, and costs a `SIGWINCH`.
 *
 * What replaced those tests is not nothing - it is `TerminalView.test.tsx`'s multi-viewer block,
 * which pins the rule that decides whose pane wins.
 */

describe("a transcript of a session running in a terminal", () => {
  it("says the terminal is ahead of it (§7.2 R1)", () => {
    // §3.2 calls PTY events turn-granular; measured, the unit is one content block per JSONL line (tail
    // polling at 250ms on top) - and a block is written only when finished, so the wait is however long
    // that block takes. Either way this view trails the TUI, and unsaid that reads as broken.
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    const note = screen.getByLabelText("transcript granularity");
    expect(note.textContent).toMatch(/only when a whole block finishes/);
    expect(note.getAttribute("role")).toBe("status");
  });

  it("says nothing of the kind for an sdk session, which is live already", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.queryByLabelText("transcript granularity")).toBeNull();
  });

  /**
   * The live half of §7.2 R1: is the terminal working *right now*?
   *
   * Driven by `pty.activity`, an edge-triggered daemon signal held as state in the store - not by a
   * second subscription to the byte stream, which would carry a TUI's every redraw to a view that
   * would discard all of it.
   *
   * **Three states, and the third is the one worth testing hardest.** A session that has never
   * reported gets no light at all: a daemon that does not send the signal, a terminal that has produced
   * no edge yet and a connection that has just come back are indistinguishable from here, and calling
   * any of them "working" would be the client asserting something it was never told.
   */
  describe("the live turn-in-progress indicator", () => {
    function chat(store: ReturnType<typeof createSessionStore>) {
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
      return screen.queryByLabelText("terminal activity");
    }

    it("says the terminal is working while bytes are flowing", () => {
      const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
      store.getState().setPtyIdle("s-1", false);
      const light = chat(store);
      expect(light?.getAttribute("data-pty-activity")).toBe("busy");
      expect(light?.textContent).toMatch(/Working now/);
      // Inside the status region, so a reader is told rather than having to look.
      expect(screen.getByLabelText("transcript granularity").contains(light)).toBe(true);
    });

    it("says it is idle once the terminal has gone quiet", () => {
      const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
      store.getState().setPtyIdle("s-1", true);
      const light = chat(store);
      expect(light?.getAttribute("data-pty-activity")).toBe("idle");
      expect(light?.textContent).toMatch(/Idle/);
    });

    it("shows no light at all for a terminal that has never reported", () => {
      // Tolerating the signal's absence is a requirement, not a fallback: a session that never reports
      // must not be busy forever, and must not be claimed to be idle either.
      const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
      expect(chat(store)).toBeNull();
      // ...while the standing fact about transcript granularity is still there, the other half.
      expect(screen.getByLabelText("transcript granularity").textContent).toMatch(/only when a whole block finishes/);
    });

    it("does not carry a busy light into a session that has ended", () => {
      // The last thing a working terminal does before its session ends is be busy, and no `idle: true`
      // follows a process that exited - so an ungated indicator would stay lit for as long as the tab
      // is open. This is that gate.
      const store = createSessionStore();
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive" as const, mode: "pty" },
      });
      store.getState().setPtyIdle("s-1", false);
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "ended",
        summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive" as const, mode: "pty" },
      });
      expect(chat(store)).toBeNull();
    });

    it("shows nothing for a session that is not in a terminal", () => {
      const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
      store.getState().setPtyIdle("s-1", false);
      expect(chat(store)).toBeNull();
    });

    it("follows the edges without the panel being remounted", () => {
      const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
      store.getState().setPtyIdle("s-1", false);
      chat(store);

      act(() => store.getState().setPtyIdle("s-1", true));
      expect(screen.getByLabelText("terminal activity").getAttribute("data-pty-activity")).toBe("idle");

      act(() => store.getState().setPtyIdle("s-1", false));
      expect(screen.getByLabelText("terminal activity").getAttribute("data-pty-activity")).toBe("busy");
    });

    it("reads its own session's terminal, not another's", () => {
      const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
      store.getState().setPtyIdle("s-2", false);
      expect(chat(store)).toBeNull();
    });
  });

  /**
   * §7.2 R2, as a characterization test.
   *
   * The daemon suppresses `user_message` in PTY mode - the PTY echoes the keystroke and the CLI later
   * writes the turn to the transcript, and `clientMsgId` cannot reconcile the two because the
   * transcript does not carry it. That only holds while the client does not render an echo of its
   * own, which it does not: the transcript is fed from the store by `useExternalStoreRuntime`. This
   * is what would fail if somebody added a local append.
   */
  it("shows nothing until the tail writes the turn", async () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);

    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    fireEvent.change(box, { target: { value: "run the tests" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    // `waitFor`: the composer awaits its (empty) attachment tasks before calling through.
    await waitFor(() => expect(controller.sendInput).toHaveBeenCalledWith("s-1", "run the tests", []));
    expect(screen.queryByText("run the tests")).toBeNull();
  });
});

describe("a terminal tab", () => {
  it("renders the terminal and no composer", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <SessionPanel sessionId="s-1" kind="terminal" onOpenView={vi.fn()} />
      </AppProvider>,
    );
    expect(screen.getByLabelText("terminal")).toBeDefined();
    // In PTY mode the terminal *is* the input channel; a second text box would be a second writer to
    // one process, with no echo of its own to show what it did.
    expect(screen.queryByLabelText("Message")).toBeNull();
    expect(screen.queryByText("hello world")).toBeNull();
  });

  it("attaches to the byte stream rather than only to the transcript", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    const controller = noop();
    render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" kind="terminal" onOpenView={vi.fn()} />
      </AppProvider>,
    );
    expect(controller.ptyAttach).toHaveBeenCalled();
    // Both: the tab still needs the session's own events (status, `binding_changed`) to know what it
    // is looking at, and the two subscriptions are independent on the wire.
    expect(controller.attach).toHaveBeenCalledWith("s-1");
  });
});

describe("a session the daemon no longer lists", () => {
  // Mirrored sessions leave the listing once they fall outside the freshness window or off the LRU,
  // while a panel for one stays open. Attaching anyway returned `unknown session <id>`, which landed
  // in the transcript as a red line that never cleared and explained nothing.
  it("does not attach, and says the session is gone", () => {
    const store = createSessionStore();
    store.getState().setConnection("connected");
    const controller = noop();

    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-missing" /></AppProvider>);

    expect(controller.attach).not.toHaveBeenCalled();
    expect(screen.getByLabelText("session unavailable")).toBeDefined();
    expect(screen.getByText(/no longer available/)).toBeDefined();
  });

  it("can close the unavailable chat when the workbench tab is hidden", () => {
    const store = createSessionStore();
    store.getState().setConnection("connected");
    const onClose = vi.fn();
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-missing" onClose={onClose} /></AppProvider>);

    fireEvent.click(screen.getByRole("button", { name: "Close chat" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  // Before the list arrives there is nothing to conclude, so it must not claim the session is gone.
  it("waits rather than declaring a session missing while still connecting", () => {
    const store = createSessionStore();
    store.getState().setConnection("connecting");
    const controller = noop();

    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-pending" /></AppProvider>);

    expect(controller.attach).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("session unavailable")).toBeNull();
  });

  /**
   * The focus defect, asserted where the DOM order that caused it is visible.
   *
   * `panes.tsx` focused `querySelector("textarea, input, [tabindex]")`, and a selector list matches
   * in **document order** - so it returned the header's rename box, never the composer. Typing into
   * an activated tab therefore renamed the session and committed the message as its name on blur.
   */
  describe("what a session pane focuses", () => {
    function panel() {
      const store = createSessionStore(); seed(store, "alive");
      const { container } = render(
        <AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>,
      );
      return container;
    }

    it("marks the composer, and only the composer, as the pane's focus target", () => {
      const container = panel();
      const targets = container.querySelectorAll("[data-cadre-composer]");
      expect(targets).toHaveLength(1);
      expect(targets[0]).toBe(screen.getByPlaceholderText("Type a message..."));
    });

    it("still has the rename box first in document order - which is why the marker exists", () => {
      // Characterization, not a preference: if this ever stops being true the old selector would
      // have started working by accident, and this test says why the marker is still needed.
      const container = panel();
      expect(container.querySelector("textarea, input, [tabindex]")).toBe(screen.getByLabelText("session name"));
    });
  });

  describe("a command that never left the client", () => {
    it("shows what was not sent, with the text the composer threw away", () => {
      const store = createSessionStore(); seed(store, "alive");
      store.getState().setSendFailure("s-1", { sessionId: "s-1", what: "Your message was not sent", draft: "deploy the thing" });

      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

      const alert = screen.getByRole("alert", { name: "not sent" });
      expect(alert.textContent).toContain("Your message was not sent");
      expect(alert.textContent).toContain("deploy the thing");
    });

    it("belongs to its own session and nobody else's", () => {
      const store = createSessionStore(); seed(store, "alive");
      store.getState().setSendFailure("s-other", { sessionId: "s-other", what: "Your message was not sent" });

      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

      expect(screen.queryByRole("alert", { name: "not sent" })).toBeNull();
    });

    it("can be dismissed", () => {
      const store = createSessionStore(); seed(store, "alive");
      store.getState().setSendFailure("s-1", { sessionId: "s-1", what: "Your message was not sent" });
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

      fireEvent.click(screen.getByText("Dismiss"));

      expect(screen.queryByRole("alert", { name: "not sent" })).toBeNull();
      expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
    });
  });
});

/**
 * **What happens to focus after a forced take-over is answered**, which no browser-level test in
 * this repo can see: the answer arrives asynchronously, and the scenario harness's transport never
 * sends one.
 *
 * This exists because a review claimed the fix only *looks* right - that the confirmation hands
 * focus back to the "Take the keyboard from X" button, and then the daemon's reply replaces that
 * button with "Release" and strands focus on `<body>` a second later. Measured here instead of
 * argued about: React reconciles the three branches of that ternary as one `button` in one
 * position with no key, so it **reuses the same DOM node** and focus survives the relabel.
 *
 * If that ever stops being true - somebody adds a `key`, or splits the branches into different
 * elements - this fails, which is the point of pinning it.
 */
describe("focus around the take-the-keyboard confirmation", () => {
  function withHolder(store: ReturnType<typeof createSessionStore>, userId: string, name: string): void {
    store.getState().applyEvent({
      type: "turn",
      sessionId: "s-1",
      holder: { userId, name },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
  }

  it("moves focus to the safe answer and hands it back to the opener", () => {
    const store = createSessionStore(); seed(store, "alive");
    withHolder(store, "user-bea", "Bea");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

    const opener = screen.getByText("Take the keyboard from Bea");
    act(() => { opener.focus(); });
    fireEvent.click(opener);

    // The safe answer, not the destructive one: an interruption must be a deliberate act.
    expect(document.activeElement?.textContent).toBe("Leave it");
    fireEvent.click(screen.getByText("Leave it"));
    expect(document.activeElement).toBe(opener);
  });

  it("keeps focus on the control when the daemon's answer relabels it", () => {
    const store = createSessionStore(); seed(store, "alive");
    withHolder(store, "user-bea", "Bea");
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);

    const opener = screen.getByText("Take the keyboard from Bea");
    act(() => { opener.focus(); });
    fireEvent.click(opener);
    fireEvent.click(screen.getByText("Take it"));
    expect(controller.takeover).toHaveBeenCalledWith("s-1", true);
    expect(document.activeElement).toBe(opener);

    // The daemon answers: the keyboard is now this reader's. The row re-renders, and the element
    // that had focus becomes the Release button rather than being replaced by it.
    act(() => { withHolder(store, store.getState().userId, "You"); });
    expect(document.activeElement).toBe(opener);
    expect(document.activeElement?.textContent).toBe("Release");
  });
});

/**
 * The product default, which every keyboard test above overrides: the row is **off**.
 *
 * Shared-queue is the alpha's default and the turn lock an opt-in experiment (#752). The tests above
 * run with it switched on; this is the one that runs with a fresh install's settings, so a default
 * that drifted on would be noticed by something other than a user.
 */
describe("the turn lock is an experiment, off by default", () => {
  it("draws no keyboard row, and no take-the-keyboard control, unless the experiment is switched on", () => {
    // The real default, not the helper's: an empty settings document is what a fresh install has.
    // Passed explicitly rather than by clearing storage, because a store otherwise reads the
    // document the previous test's store wrote - and later tests in this file rely on that one.
    const store = createStore({ settings: settingsFromDocument(undefined) }); seed(store, "alive");
    expect(store.getState().turnLockExperiment).toBe(false);
    store.getState().applyEvent({
      type: "turn", sessionId: "s-1", holder: { userId: "user-bea", name: "Bea" },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

    expect(screen.queryByLabelText("keyboard")).toBeNull();
    expect(screen.queryByText(/holds the keyboard/)).toBeNull();
    expect(screen.queryByText(/Take the keyboard/)).toBeNull();
    // The lock still runs underneath: the composer is live, because the lease is advisory and was
    // never what gated typing.
    expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(false);
  });
});

/**
 * A pasted file, all the way to the machine.
 *
 * This is the join the adapter's own suite cannot make: that the panel builds the adapter from
 * *this* session's machine and working directory, that the bytes travel over the controller's fs
 * methods, and that the path handed back is the one the daemon is told about. `seed` puts the
 * session in `/x`, so everything below is relative to that.
 */
describe("attaching a file to a session", () => {
  function pasteOf(files: File[]): Event {
    // jsdom builds no `ClipboardEvent` carrying a file list, so the field the library reads is
    // defined onto a plain event. The library's own dropzone suite does the same.
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files }, configurable: true });
    return event;
  }

  function livePanel(controller: Controller, extra: Partial<SessionSummary> = {}): HTMLElement {
    const store = createSessionStore(); seed(store, "alive", extra);
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    return screen.getByPlaceholderText("Type a message...");
  }

  it("writes the bytes under the session's own working directory and sends the path", async () => {
    const controller = noop();
    const box = livePanel(controller);
    fireEvent(box, pasteOf([new File(["png bytes"], "shot.png", { type: "image/png" })]));
    await waitFor(() => expect(screen.getByText("shot.png")).toBeDefined());

    fireEvent.change(box, { target: { value: "why is this red" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(controller.sendInput).toHaveBeenCalled());

    const sent = String(vi.mocked(controller.sendInput).mock.calls[0]?.[1]);
    const [typed, path] = sent.split("\n\n");
    expect(typed).toBe("why is this red");
    expect(path).toMatch(/^\/x\/\.cadre\/attachments\/\d{8}-\d{6}-\d+[a-z0-9]{5}-shot\.png$/);

    // The directory first, then its `.gitignore`, then the file the message names - all on the
    // machine the session runs on. Asserted as a whole list, because the claim worth making is
    // that nothing else was written anywhere else.
    expect(controller.makeDir).toHaveBeenCalledWith("local", "/x/.cadre/attachments");
    const writes = vi.mocked(controller.writeFile).mock.calls;
    expect(writes.map((call) => [call[0], call[1]])).toEqual([
      ["local", "/x/.cadre/attachments/.gitignore"],
      ["local", path],
    ]);
    // Decoded rather than matched by type: `expect.any(Uint8Array)` compares constructors across
    // realms and jsdom's is not Node's, and "a typed array arrived" is a weaker claim than "the
    // file's contents did".
    expect(new TextDecoder().decode(writes[1]?.[2])).toBe("png bytes");
  });

  /**
   * A file the composer refused has to say so, and must not quietly become a message.
   *
   * The refusal is thrown out of the adapter's `add`, and the library catches and discards it -
   * paste, drop and the paperclip all do - so the alert this asserts on is the only thing left
   * that knows. The size is faked rather than allocated: the check reads `File.size` and nothing
   * else, and a real 33 MB buffer would cost the suite time to prove the same point.
   */
  it("says why a file was refused, and sends nothing", async () => {
    const controller = noop();
    const box = livePanel(controller);
    const huge = new File(["x"], "core.dmp", { type: "application/octet-stream" });
    Object.defineProperty(huge, "size", { value: 40 * 1024 * 1024 });
    fireEvent(box, pasteOf([huge]));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/core\.dmp/));
    expect(screen.getByRole("alert").textContent).toMatch(/limited to 32 MB/);
    // Reachable from the field, not merely printed near it.
    const ids = (box.getAttribute("aria-describedby") ?? "").split(" ");
    expect(ids).toContain(screen.getByRole("alert").id);
    expect(controller.writeFile).not.toHaveBeenCalled();
    expect(controller.sendInput).not.toHaveBeenCalled();
  });

  /**
   * A working directory whose name contains a line break gets no attachments at all.
   *
   * The staged path travels as its own line of the message text, so a `cwd` carrying a newline
   * would reach the agent as two lines and a path that stops halfway - and the failure would look
   * exactly like a file that was never written, because everything up to the send succeeded.
   * POSIX permits the name, so here is the only place it can be noticed. The pane degrades to the
   * text-only composer it had before this feature, which is what it already does for a session
   * whose working directory the daemon has not reported.
   */
  it("will not place a file under a working directory with a line break in its name", () => {
    const controller = noop();
    livePanel(controller, { cwd: "/x/two\nlines" });

    expect(screen.queryByRole("button", { name: "Attach a file" })).toBeNull();
  });
});

/**
 * The strip above the composer: what the agent is doing, and the way out of it.
 *
 * Between "send" and the answer, a pane used to look exactly like an idle one, and there was no
 * way at all to stop a turn that had gone wrong. Every case here is one half of that: the reading
 * is honest about what is happening, or the stop is offered only where it would be honoured.
 */
describe("SessionPanel - agent activity", () => {
  /** A turn in flight: the state edge the daemon publishes once, then the call it is making. */
  function working(store: ReturnType<typeof createSessionStore>) {
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
      event: { kind: "state_update", data: { state: "running" } },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 2, ts: "2026-06-09T10:00:02Z",
      event: { kind: "tool_call", data: { toolCallId: "t-1", name: "Read", input: { file_path: "/x/convert.ts" } } },
    });
  }

  function observer(store: ReturnType<typeof createSessionStore>) {
    store.getState().applyEvent({
      type: "presence", sessionId: "s-1", viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
    });
  }

  it("says what the agent is doing, and stops the turn when Stop is pressed", async () => {
    const store = createSessionStore(); seed(store, "alive"); working(store);
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByText("Reading convert.ts…")).toBeDefined();
    fireEvent.click(await screen.findByRole("button", { name: /stop the agent/i }));
    expect(controller.interrupt).toHaveBeenCalledWith("s-1");
  });

  it("shows nothing at all while the session is idle", () => {
    const store = createSessionStore(); seed(store, "alive");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.queryByRole("button", { name: /stop the agent/i })).toBeNull();
  });

  /** The accelerator, and the reason the button exists beside it rather than instead of it. */
  it("stops the turn on Escape while the agent is working", () => {
    const store = createSessionStore(); seed(store, "alive"); working(store);
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    fireEvent.keyDown(screen.getByText("hello world"), { key: "Escape" });
    expect(controller.interrupt).toHaveBeenCalledWith("s-1");
  });

  /**
   * The tripwire for the risk this binding carries: an Escape swallowed here is a Select that will
   * not close. With no turn to stop, the key must pass straight through.
   */
  it("leaves Escape alone when there is no turn to stop", () => {
    const store = createSessionStore(); seed(store, "alive");
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    fireEvent(screen.getByText("hello world"), event);
    expect(controller.interrupt).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  /**
   * The other half of that tripwire, and the one the guard is actually written for: Radix's
   * `useEscapeKeydown` listens on `document` with `{capture: true}` and `DismissableLayer` calls
   * `preventDefault()` before it dismisses, so an Escape that closed a select reaches this handler
   * already spent. Honouring it would stop a turn the user was not trying to stop.
   */
  it("leaves Escape alone when something above it has already handled the key", () => {
    const store = createSessionStore(); seed(store, "alive"); working(store);
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    const radix = (event: Event): void => { event.preventDefault(); };
    document.addEventListener("keydown", radix, { capture: true });
    try {
      fireEvent(
        screen.getByText("hello world"),
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    } finally {
      document.removeEventListener("keydown", radix, { capture: true });
    }
    expect(controller.interrupt).not.toHaveBeenCalled();
  });

  /** #251's rule, again: never offer a control the daemon exists to refuse. */
  it("offers an observer no stop, by button or by key", () => {
    const store = createSessionStore(); seed(store, "alive"); working(store); observer(store);
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.queryByRole("button", { name: /stop the agent/i })).toBeNull();
    fireEvent.keyDown(screen.getByText("hello world"), { key: "Escape" });
    expect(controller.interrupt).not.toHaveBeenCalled();
  });

  /**
   * The plan lives in the Summary card now (#1031), not in a board above the composer. jsdom lays
   * nothing out, so the panel measures as narrow and the card waits behind the header's toggle.
   */
  it("keeps the plan in the Summary card, behind the header's toggle in a narrow panel", () => {
    const store = createSessionStore(); seed(store, "alive");
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
      event: { kind: "plan", data: { entries: [
        { content: "port the selector", status: "completed", priority: "high" },
        { content: "mount the strip", status: "in_progress", priority: "high" },
      ] } },
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.queryByText("mount the strip")).toBeNull();
    const toggle = screen.getByRole("button", { name: "Show the chat summary" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(screen.getByTestId("summary-card").textContent).toContain("mount the strip");
    expect(screen.getByRole("button", { name: "Hide the chat summary" }).getAttribute("aria-expanded")).toBe("true");
  });

  /*
    One Git section, the plugin's. The card used to carry a built-in copy as well (#1063) and the two
    drew side by side; git is the `cadre.git-panel` plugin's section now, so the panel neither draws
    a built-in one nor asks the daemon for the session's git on the card's behalf - the plugin's
    frame reads that itself, through the bridge.
  */
  it("draws no built-in git section in the Summary card, and reads no git for one", async () => {
    const store = createSessionStore(); seed(store, "alive");
    // Something for the card to show, so its toggle is offered (as in the plan case above).
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
      event: { kind: "plan", data: { entries: [{ content: "mount the strip", status: "in_progress", priority: "high" }] } },
    });
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    // Opened if it is not already: whether the card is shown is remembered, so an earlier case can
    // leave it open.
    const show = screen.queryByRole("button", { name: "Show the chat summary" });
    if (show !== null) fireEvent.click(show);
    await act(async () => { await Promise.resolve(); });

    expect(screen.getByTestId("summary-card")).toBeDefined();
    expect(document.querySelector("[data-testid^='summary-git']")).toBeNull();
    expect(controller.readVcsSummary).not.toHaveBeenCalled();
  });

  it("draws no plan or agent frame above the composer", () => {
    const store = createSessionStore(); seed(store, "alive"); working(store);
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.queryByLabelText("plan and sub-agents")).toBeNull();
    expect(document.querySelector("[data-testid='agent-board'], [data-testid='subagent-strip']")).toBeNull();
  });

  it("shows the running plan inline while a turn is active, and hides it once idle", () => {
    const store = createSessionStore(); seed(store, "alive"); working(store);
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 10, ts: "2026-06-09T10:00:10Z",
      event: {
        kind: "plan",
        data: {
          entries: [
            { content: "Inspect events", status: "completed", priority: "medium" },
            { content: "Render live plan", status: "in_progress", priority: "medium" },
          ],
        },
      },
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByTestId("running-plan").textContent).toContain("Render live plan");

    act(() => {
      store.getState().applyEvent({
        type: "session.event", sessionId: "s-1", seq: 11, ts: "2026-06-09T10:00:15Z",
        event: { kind: "state_update", data: { state: "idle", stopReason: "end_turn" } },
      });
    });
    expect(screen.queryByTestId("running-plan")).toBeNull();
  });

  it("shows the running plan for an active unprobed Antigravity mirror and hides it once ended", () => {
    const store = createSessionStore();
    seed(store, "dead", { vendor: "gemini", status: "running", tracked: false });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
      event: {
        kind: "plan",
        data: { entries: [{ content: "Live mirror step", status: "in_progress", priority: "medium" }] },
      },
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByTestId("running-plan").textContent).toContain("Live mirror step");

    act(() => {
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "ended",
        summary: { sessionId: "s-1", machineId: "local", vendor: "gemini", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 1, state: "dead", tracked: false },
      });
    });
    expect(screen.queryByTestId("running-plan")).toBeNull();
  });

  it("shows the running plan for an occupied mirrored session while its round is unsettled, and hides it once settled", () => {
    const store = createSessionStore();
    seed(store, "occupied", { vendor: "claude", status: "running" });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
      event: { kind: "user_message", data: { text: "implement the change" } },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 2, ts: "2026-06-09T10:00:02Z",
      event: {
        kind: "plan",
        data: { entries: [{ content: "Occupied mirror step", status: "in_progress", priority: "medium" }] },
      },
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByTestId("running-plan").textContent).toContain("Occupied mirror step");

    act(() => {
      store.getState().applyEvent({
        type: "session.event", sessionId: "s-1", seq: 3, ts: "2026-06-09T10:00:10Z",
        event: { kind: "status", data: { phase: "turn_duration", durationMs: 9000 } },
      });
    });
    expect(screen.queryByTestId("running-plan")).toBeNull();
  });
});

/**
 * Sending a line that begins with a CADRE command.
 *
 * The dispatch lives at the composer's one send seam rather than in the `/` menu, because a reader
 * can type the whole line by hand and never open a menu. So these drive the field directly — no
 * menu involved — which is exactly the path that has to work.
 */
describe("SessionPanel: the / commands", () => {
  /**
   * Advertised as an ordinary claude session does: everything CADRE implements, unrefused.
   *
   * Written through `setCommands` rather than `applyEvent`, because that is the path the real
   * ingest takes — `session.commands` is read in `controller.ts` and written here, exactly as
   * `queue.state` is. `controller.test.ts` covers the event reaching this mutator.
   */
  function advertise(
    store: ReturnType<typeof createSessionStore>,
    commands: readonly SlashCommand[] = CADRE_COMMANDS.map((name) => ({ name, source: "cadre" })),
  ) {
    store.getState().setCommands("s-1", commands);
  }

  function type(text: string) {
    // `Message`, not `getByRole("textbox")`: `SessionHeader`'s rename box is one too.
    fireEvent.change(screen.getByLabelText<HTMLTextAreaElement>("Message"), {
      target: { value: text },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  }

  function mount(commands?: readonly SlashCommand[]) {
    const store = createSessionStore();
    seed(store, "alive");
    advertise(store, commands);
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    return controller;
  }

  it("keeps a newer composer error when compaction acknowledges late", async () => {
    const controller = mount();
    let resolve: (value: import("@cadre/protocol").SessionContextResultMsg) => void = () => {};
    vi.mocked(controller.contextControl).mockReturnValue(new Promise((done) => { resolve = done; }));
    type("/compact");
    await waitFor(() => expect(controller.contextControl).toHaveBeenCalledWith("s-1", "compact"));
    type("/goal");
    await waitFor(() => expect(screen.getByText("/goal needs something after it.")).toBeDefined());
    await act(async () => { resolve({ type: "session.context.result", sessionId: "s-1", requestId: "r-compact", ok: true, canCompact: true, canReadQuota: true }); });
    expect(screen.getByText("/goal needs something after it.")).toBeDefined();
    expect(screen.queryByText(/Compaction requested/)).toBeNull();
    expect(controller.sendInput).not.toHaveBeenCalled();
  });

  it("sets a goal instead of sending it to the agent", async () => {
    const controller = mount();
    type("/goal the suite is green");
    await waitFor(() =>
      expect(controller.setGoal).toHaveBeenCalledWith("s-1", "the suite is green"));
    expect(controller.sendInput).not.toHaveBeenCalled();
  });

  it("pauses and clears the goal", async () => {
    const controller = mount();
    type("/goal pause");
    await waitFor(() => expect(controller.setGoalStatus).toHaveBeenCalledWith("s-1", "paused"));
    expect(controller.sendInput).not.toHaveBeenCalled();
  });

  it("sets a loop with the interval it was given", async () => {
    const controller = mount();
    type("/loop 5m check the deploy");
    await waitFor(() => expect(controller.setLoop).toHaveBeenCalledWith(
      "s-1",
      "check the deploy",
      { mode: "interval", everySeconds: 300 },
    ));
    expect(controller.sendInput).not.toHaveBeenCalled();
  });

  /** Any id, verbatim — nothing in the stack validates one, so neither does this. */
  it("switches to a model no list names", async () => {
    const controller = mount();
    type("/model glm-5.3");
    await waitFor(() => expect(controller.setModel).toHaveBeenCalledWith("s-1", "glm-5.3"));
    expect(controller.sendInput).not.toHaveBeenCalled();
  });

  it("opens the review for the session's worktree", async () => {
    const store = createSessionStore();
    seed(store, "alive", { worktreeId: "w-1" });
    advertise(store);
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    type("/review");
    await waitFor(() => expect(controller.openReview).toHaveBeenCalledWith("w-1"));
    expect(controller.sendInput).not.toHaveBeenCalled();
  });

  /** No worktree, nothing to review. Refusing beats an error the daemon has to invent. */
  it("says so when there is no worktree to review", async () => {
    const controller = mount();
    type("/review");
    await waitFor(() => expect(screen.getByText("/review is not available here.")).toBeDefined());
    expect(controller.openReview).not.toHaveBeenCalled();
    expect(controller.sendInput).not.toHaveBeenCalled();
  });

  /**
   * **The menu says what the send seam will do.**
   *
   * The daemon advertises `/review` for every session — it knows `can_set_model` and nothing about
   * worktrees — so a pane with no worktree has to grey the row itself, using the very function it
   * refuses with. An independent review found these disagreeing: the row read as available and the
   * send then refused it, which is a completion that does not do what it offered, arriving from the
   * other end.
   */
  it("greys in the menu exactly what it will refuse on send", async () => {
    const store = createSessionStore();
    seed(store, "alive");
    advertise(store);
    render(
      <AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>,
    );

    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    fireEvent.change(box, { target: { value: "/review" } });
    box.setSelectionRange(7, 7);
    fireEvent.select(box);

    const row = await screen.findByRole("option", { name: /\/review/ });
    expect(row.textContent).toContain("/review is not available here.");
    expect(row.getAttribute("aria-disabled")).toBe("true");
  });

  it("passes a vendor command to the agent unchanged", async () => {
    const controller = mount([
      ...CADRE_COMMANDS.map((name) => ({ name, source: "cadre" as const })),
      { name: "cost", source: "vendor" },
    ]);
    type("/cost");
    await waitFor(() => expect(controller.sendInput).toHaveBeenCalledWith("s-1", "/cost", []));
  });

  it("passes a command nobody advertised to the agent unchanged", async () => {
    const controller = mount();
    type("/doctor");
    await waitFor(() => expect(controller.sendInput).toHaveBeenCalledWith("s-1", "/doctor", []));
  });

  /**
   * The refusal the daemon stamped, said again where the reader insisted. The menu greyed the row
   * and gave the reason; this is the same answer for somebody who typed the line by hand.
   */
  it("reports a refused command rather than acting on it", async () => {
    const controller = mount([{ name: "model", source: "cadre", refusal: "vendorLacksCapability" }]);
    type("/model glm-5.3");
    await waitFor(() => expect(screen.getByText("/model is not available here.")).toBeDefined());
    expect(controller.setModel).not.toHaveBeenCalled();
    expect(controller.sendInput).not.toHaveBeenCalled();
  });

  /**
   * A newer daemon advertising a CADRE command this build cannot run. Sending it as text would leak
   * it to the agent, which is the shadowing failure arriving by version skew.
   */
  it("refuses a cadre command it does not know, rather than forwarding it", async () => {
    const controller = mount([{ name: "teleport", source: "cadre" }]);
    type("/teleport now");
    await waitFor(() => expect(screen.getByText(/does not know \/teleport/)).toBeDefined());
    expect(controller.sendInput).not.toHaveBeenCalled();
  });

  it("asks for the argument a command needs", async () => {
    const controller = mount();
    type("/goal");
    await waitFor(() =>
      expect(screen.getByText("/goal needs something after it.")).toBeDefined());
    expect(controller.setGoal).not.toHaveBeenCalled();
    expect(controller.sendInput).not.toHaveBeenCalled();
  });

  /** A session that has heard no advertisement dispatches nothing: every line is text. */
  it("sends everything as text when nothing is advertised", async () => {
    const controller = mount([]);
    type("/goal the suite is green");
    await waitFor(() => expect(controller.sendInput)
      .toHaveBeenCalledWith("s-1", "/goal the suite is green", []));
    expect(controller.setGoal).not.toHaveBeenCalled();
  });
});

describe("older history that cannot be loaded (#750)", () => {
  function scrollToTop(container: HTMLElement): void {
    const viewport = container.querySelector<HTMLElement>("[data-transcript-viewport]");
    if (!viewport) throw new Error("the transcript rendered no viewport");
    Object.defineProperty(viewport, "scrollHeight", { value: 4000, configurable: true });
    Object.defineProperty(viewport, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(viewport, "scrollTop", { value: 0, configurable: true, writable: true });
    // The reader's gesture, as a real scroll-up has one: a move away from the end with none behind it
    // is a layout clamp, and the transcript puts it back (`readerIsScrolling` in `Transcript.tsx`).
    fireEvent.wheel(viewport);
    fireEvent.scroll(viewport);
  }

  it("says so, names the session, stops asking on every scroll, and retries only when told", async () => {
    const { olderHistoryFailed } = await import("./SessionPanel.js");
    const problems = await import("../workbench/problems.js");
    problems.resetWorkbenchProblems();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = createSessionStore();
    seed(store, "alive");
    const controller = noop();
    let fail = true;
    const load = vi.fn(async () => {
      if (fail) throw new Error("was not sent: no connection to this machine");
      return { fetched: 0, hasMore: false };
    });
    controller.loadOlderHistory = load;
    const { container } = render(
      <AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>,
    );
    const id = olderHistoryFailed("x");

    scrollToTop(container);
    await waitFor(() => {
      const problem = problems.workbenchProblems().find((held) => held.id === id);
      expect(problem?.detail).toContain("no connection");
    });
    // An offline failure is immediate; scrolling on must not re-ask and re-raise many times a second.
    scrollToTop(container);
    scrollToTop(container);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(load).toHaveBeenCalledTimes(1);

    // The card's Retry asks again, and a page that lands takes the card down.
    fail = false;
    act(() => { problems.workbenchProblems().find((held) => held.id === id)?.retry?.(); });
    await waitFor(() => expect(problems.workbenchProblems().find((held) => held.id === id)).toBeUndefined());
    expect(load).toHaveBeenCalledTimes(2);
    problems.resetWorkbenchProblems();
    quiet.mockRestore();
  });
});

describe("history read in the background", () => {
  it("shows the history already held when the panel opens", () => {
    const store = createSessionStore();
    seed(store, "alive");
    store.getState().applyHistoryPage("s-1", {
      events: [{ type: "session.event", sessionId: "s-1", seq: 40, ts: "2026-06-09T09:00:00Z", event: { kind: "assistant_text", data: { text: "read before it opened" } } }],
      hasMore: false,
    });
    const { container } = render(
      <AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>,
    );
    expect(container.textContent).toContain("read before it opened");
  });
});

/** #999: a subagent tab's "Ask the parent" leaves a draft for this pane's composer. */
describe("a drafted message left for the composer", () => {
  it("is put in the field, focused, cleared from the store - and sent only by Send", async () => {
    const store = createSessionStore();
    seed(store, "alive");
    store.getState().seedComposer("s-1", "Please use SendMessage to send your subagent X this message:\n\n");
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);

    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    await waitFor(() => expect(box.value).toBe("Please use SendMessage to send your subagent X this message:\n\n"));
    expect(document.activeElement).toBe(box);
    expect(store.getState().composerSeeds.has("s-1")).toBe(false);
    expect(controller.sendInput).not.toHaveBeenCalled();

    fireEvent.change(box, { target: { value: `${box.value}stop and report` } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(controller.sendInput).toHaveBeenCalledWith(
      "s-1", "Please use SendMessage to send your subagent X this message:\n\nstop and report", [],
    ));
  });

  it("keeps what was already typed, and waits while the reader cannot write", async () => {
    const store = createSessionStore();
    seed(store, "alive");
    store.getState().setUserId("u-me");
    store.getState().applyEvent({ type: "presence", sessionId: "s-1", viewers: [{ userId: "u-me", name: "Me", role: "observer" }] });
    store.getState().seedComposer("s-1", "drafted");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    expect(box.value).toBe("");
    expect(store.getState().composerSeeds.get("s-1")).toBe("drafted");

    act(() => {
      store.getState().applyEvent({ type: "presence", sessionId: "s-1", viewers: [{ userId: "u-me", name: "Me", role: "collaborator" }] });
    });
    await waitFor(() => expect(box.disabled).toBe(false));
    fireEvent.change(box, { target: { value: "mine " } });
    act(() => store.getState().seedComposer("s-1", "drafted"));
    // What was typed is kept as typed, trailing space and all.
    await waitFor(() => expect(box.value).toBe("mine \n\ndrafted"));
  });
});

describe("Blender save evidence scoping", () => {
  it("does not poll Blender save evidence on a remote relay session", async () => {
    const store = relaySessionStore();
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [{
        sessionId: "s-remote",
        machineId: "m-remote",
        vendor: "claude",
        name: "Remote chat",
        status: "running",
        state: "alive",
        cwd: "/game",
        startedAt: "2026-06-09T09:00:00Z",
        lastSeq: 0,
      }],
    });
    setMachinePlugins("m-remote", [{
      enabled: true,
      manifest: { id: "cadre.3d-previewer", name: "3D Asset Studio", version: "0.8.0", engines: { cadre: "*" }, permissions: [], contributions: [] },
    }]);
    const call = vi.fn(async () => ({ ok: false, error: { code: "LOCAL_MAC_REQUIRED", message: "Fixed Blender tools currently require a local Mac connection" } }));
    const dispose = setPluginHostRuntime({
      call,
      canWrite: () => true,
      currentContextId: () => "relay-1",
      sendInput: () => false,
      upload: vi.fn(),
      download: vi.fn(),
    });
    try {
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-remote" /></AppProvider>);
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(call).not.toHaveBeenCalled();
      expect(screen.queryByRole("region", { name: "Blender save evidence" })).toBeNull();
    } finally {
      dispose();
      resetPluginRegistry();
    }
  });
});
