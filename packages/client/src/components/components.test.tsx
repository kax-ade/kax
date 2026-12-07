import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import type { SessionSummary } from "@cadre/protocol";

vi.mock("../editor/MonacoEditor.js", () => ({
  MonacoEditor: ({ value }: { value: string }) => <textarea aria-label="editor" defaultValue={value} />,
}));
vi.mock("./DockArea.js", () => ({ DockArea: () => <div data-testid="dock" /> }));
import { PermissionPrompt } from "./PermissionPrompt.js";
import { SessionPanel } from "./SessionPanel.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import type { NodeRuntimeResolutionMsg } from "@cadre/protocol";

/** A daemon that found no Node anywhere: what a fake controller answers `machine.node.*` with. */
const NO_NODE: NodeRuntimeResolutionMsg = {
  node: null, configured: null, system: null, systemError: "no `node` on PATH", managed: null,
  managedVersion: "22.12.0", minimumMajor: 22,
};

describe("PermissionPrompt", () => {
  /**
   * Two renders, not two clicks on one prompt. **A request can now be answered once**: the first
   * decision disables both buttons, because clicking Allow used to change nothing on screen and a
   * user on a slow link clicking again was measured answering a *different* request that had taken
   * the bar over in the meantime. Asserting allow-then-deny on a single prompt would be asserting
   * the bug.
   *
   * Allow is awaited because it arms on a short delay; Deny is live immediately, by design — the
   * safe direction must never be harder to reach than the dangerous one.
   */
  it("fires onDecide with allow", async () => {
    const onDecide = vi.fn();
    render(<PermissionPrompt requestId="r-1" tool="Bash" onDecide={onDecide} />);
    const allow = screen.getByRole("button", { name: "Allow" }) as HTMLButtonElement;
    await waitFor(() => expect(allow.disabled).toBe(false));
    fireEvent.click(allow);
    expect(onDecide).toHaveBeenCalledWith("r-1", "allow");
  });

  it("fires onDecide with deny, without waiting", () => {
    const onDecide = vi.fn();
    render(<PermissionPrompt requestId="r-2" tool="Bash" onDecide={onDecide} />);
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(onDecide).toHaveBeenCalledWith("r-2", "deny");
  });
});

function summary(sessionId: string, cls: SessionSummary["state"]): SessionSummary {
  return {
    sessionId,
    machineId: "m",
    vendor: "claude",
    cwd: "/x",
    name: "x",
    status: "running",
    startedAt: "2026-06-08T10:00:00Z",
    lastSeq: 0,
    state: cls,
  };
}

function noopController(): Controller {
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
    recheckSession: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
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

describe("SessionPanel permission prompt for occupied sessions", () => {
  it("does not render the interactive prompt for a read-only session with a pending permission_request", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "created",
      summary: summary("s-1", "occupied"),
    });
    store.getState().applyEvent({
      type: "session.event",
      sessionId: "s-1",
      seq: 0,
      ts: "2026-06-08T10:00:00Z",
      event: { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
    });

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <SessionPanel sessionId="s-1" />
      </AppProvider>,
    );

    expect(screen.queryByText("Allow")).toBeNull();
    expect(screen.queryByText("Deny")).toBeNull();
    // Says what is true - something else is running it, so it answers its own prompts - rather
    // than naming a category ("read-only mirror") the session was supposedly born into.
    expect(screen.getByText(/answers its own prompts/i)).toBeDefined();
  });
});

describe("SessionPanel take-over overlay for occupied running sessions", () => {
  it("locks the composer under a clickable line, and calls controller.takeover once confirmed", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "created",
      // A **named** occupant, so the button can promise to stop a specific process. Without one
      // the copy says CADRE found something it cannot identify, and offers no such promise.
      summary: { ...summary("s-1", "occupied"), occupant: { kind: "process" as const, pid: 4821, cwd: "/x" } },
    });
    const controller = noopController();

    render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" />
      </AppProvider>,
    );

    // The locked composer opens the existing confirmation from its icon action.
    expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Take over" }));
    // Nothing is sent until the dialog's confirm.
    expect(controller.takeover).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Take over" }));
    expect(controller.takeover).toHaveBeenCalledWith("s-1", false, false);
  });

  it("does not render a take-over button for a session CADRE is running", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-app",
      change: "created",
      summary: summary("s-app", "alive"),
    });

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <SessionPanel sessionId="s-app" />
      </AppProvider>,
    );

    expect(screen.queryByRole("button", { name: /take over/i })).toBeNull();
  });
});
